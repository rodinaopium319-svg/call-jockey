import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.OWNER_NUMBER = '201141706613';
process.env.OWNER_LID = '9501222674466';

const { parseSongList, parseSpokenCommand, runCommand } = await import('./commands.js');
const { Playlists } = await import('./playlists.js');

test('a numbered list is read line by line, whatever the numbering looks like', () => {
	const parsed = parseSongList('1. تامر عاشور\n2- شيرين\n3) عمرو دياب\n٤. رامي صبري\n5 كاظم الساهر');
	assert.deepEqual(parsed.songs, ['تامر عاشور', 'شيرين', 'عمرو دياب', 'رامي صبري', 'كاظم الساهر']);
	assert.equal(parsed.name, '');
});

test('a line above the list is the name he gave it', () => {
	const parsed = parseSongList('ريمكسات حزينة\n1. تامر عاشور\n2. شيرين');
	assert.deepEqual(parsed.songs, ['تامر عاشور', 'شيرين']);
	assert.equal(parsed.name, 'ريمكسات حزينة');
});

test('one line is one song, not a list', () => {
	assert.equal(parseSongList('1. أغنية واحدة بس'), null);
	assert.equal(parseSongList('تامر عاشور x شيرين'), null);
	assert.equal(parseSongList(''), null);
});

test('«شغل» followed by a list becomes a list, and a single song does not', () => {
	const listed = parseSpokenCommand('شغل\n1. تامر عاشور\n2. شيرين');
	assert.equal(listed.name, 'play');
	assert.deepEqual(listed.list, ['تامر عاشور', 'شيرين']);
	assert.equal(listed.listName, '');
	const single = parseSpokenCommand('شغل تامر عاشور');
	assert.equal(single.list, undefined);
	assert.equal(single.query, 'تامر عاشور');
});

test('the three words «شغل بلاي ليست» reach the playlist command', () => {
	const parsed = parseSpokenCommand('شغل بلاي ليست ريمكسات حزينة');
	assert.equal(parsed.name, 'playPlaylist');
	assert.equal(parsed.query, 'ريمكسات حزينة');
	assert.equal(parseSpokenCommand('البلاي ليست')?.name, 'playlists');
	assert.equal(parseSpokenCommand('امسح بلاي ليست حزين')?.name, 'deletePlaylist');
	assert.equal(parseSpokenCommand('التالي')?.name, 'skip');
});

test('a saved list keeps the titles he wrote, not a video id', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'playlists-'));
	try {
		const file = path.join(dir, 'playlists.json');
		const playlists = new Playlists(file);
		await playlists.ready;
		const entry = await playlists.add('حزين', ['تامر عاشور x شيرين', 'عمرو دياب']);
		assert.equal(entry.name, 'حزين');
		assert.deepEqual(entry.songs, ['تامر عاشور x شيرين', 'عمرو دياب']);
		const onDisk = JSON.parse(await readFile(file, 'utf8'));
		assert.deepEqual(onDisk.lists[0].songs, ['تامر عاشور x شيرين', 'عمرو دياب']);
		// A restart reads them back.
		const again = new Playlists(file);
		await again.ready;
		assert.deepEqual(again.find('حزين').songs, ['تامر عاشور x شيرين', 'عمرو دياب']);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a list is found by the name he types and renamed to what he answers', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'playlists-'));
	try {
		const playlists = new Playlists(path.join(dir, 'playlists.json'));
		await playlists.ready;
		const auto = await playlists.add(playlists.nextName(), ['أغنية ١', 'أغنية ٢']);
		assert.match(auto.name, /^قائمة /);
		assert.equal(playlists.find('قائمة')?.name, auto.name);
		const renamed = await playlists.rename(auto.name, 'ريمكساتي');
		assert.equal(renamed.name, 'ريمكساتي');
		assert.equal(playlists.find('ريمكساتي')?.name, 'ريمكساتي');
		assert.equal(await playlists.remove('ريمكساتي') !== null, true);
		assert.equal(playlists.find('ريمكساتي'), null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('the playlist commands belong to the owner, and play the list in order', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'playlists-'));
	try {
		const playlists = new Playlists(path.join(dir, 'playlists.json'));
		await playlists.ready;
		await playlists.add('حزين', ['تامر عاشور', 'شيرين']);
		const played = [];
		const dj = { playList: async (songs, options) => played.push({ songs, options }) };
		const notOwner = await runCommand({ command: { name: 'playlists', query: '' }, dj, playlists, context: { isOwner: false } });
		assert.equal(notOwner, 'الأمر ده لصاحب البوت بس.');
		const listed = await runCommand({ command: { name: 'playlists', query: '' }, dj, playlists, context: { isOwner: true } });
		assert.match(listed, /حزين — 2 أغنية/);
		const reply = await runCommand({ command: { name: 'playPlaylist', query: 'حزين' }, dj, playlists, context: { isOwner: true } });
		assert.match(reply, /بشغّل بلاي ليست «حزين» — 2 أغنية/);
		assert.deepEqual(played[0].songs, ['تامر عاشور', 'شيرين']);
		assert.equal(played[0].options.name, 'حزين');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('«شغل» with a saved playlist name plays the list and says so', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'playlists-'));
	try {
		const playlists = new Playlists(path.join(dir, 'playlists.json'));
		await playlists.ready;
		await playlists.add('حزين', ['تامر عاشور', 'شيرين']);
		const played = [];
		const dj = { playList: async (songs) => played.push(songs) };
		const reply = await runCommand({ command: { name: 'play', query: 'حزين' }, dj, playlists, context: { isOwner: true } });
		assert.match(reply, /بشغّل بلاي ليست «حزين»/);
		assert.match(reply, /مش أغنية/);
		assert.deepEqual(played[0], ['تامر عاشور', 'شيرين']);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
