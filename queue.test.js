import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TrackQueue, listTracks, matchTracks } from './queue.js';
import { arabicProblems, arabicReason, parseCommand, parseSpokenCommand } from './commands.js';

test('the queue hands tracks out in order', () => {
	const queue = new TrackQueue();
	assert.equal(queue.add(['a.mp3', 'b.mp3']), 2);
	assert.equal(queue.add('c.mp3'), 3);
	assert.equal(queue.next(), 'a.mp3');
	assert.equal(queue.next(), 'b.mp3');
	assert.deepEqual(queue.toArray(), ['c.mp3']);
	assert.equal(queue.clear(), 1);
	assert.equal(queue.length, 0);
	assert.equal(queue.next(), undefined);
});

test('the queue ignores empty values', () => {
	const queue = new TrackQueue([null, 'x.mp3', undefined]);
	assert.equal(queue.length, 1);
});

test('media listing keeps audio files and ignores the rest', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'call-jockey-'));
	try {
		await writeFile(path.join(dir, 'song b.mp3'), '');
		await writeFile(path.join(dir, 'song a.MP3'), '');
		await writeFile(path.join(dir, 'notes.txt'), '');
		await writeFile(path.join(dir, 'clip.mp4'), '');
		assert.deepEqual(await listTracks(dir), ['song a.MP3', 'song b.mp3']);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a missing media folder lists nothing', async () => {
	assert.deepEqual(await listTracks(path.join(tmpdir(), 'call-jockey-not-here')), []);
});

test('matching needs every word, ignoring case', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'call-jockey-'));
	try {
		await writeFile(path.join(dir, 'Om Kalthoum - Enta Omri.mp3'), '');
		await writeFile(path.join(dir, 'Abdel Halim - Ahwak.mp3'), '');
		assert.deepEqual(await matchTracks(dir, 'omri'), [path.join(dir, 'Om Kalthoum - Enta Omri.mp3')]);
		assert.deepEqual(await matchTracks(dir, 'HALIM ahwak'), [path.join(dir, 'Abdel Halim - Ahwak.mp3')]);
		assert.equal((await matchTracks(dir, '')).length, 2);
		assert.deepEqual(await matchTracks(dir, 'nothing here'), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('commands are read from the prefix', () => {
	assert.deepEqual(parseCommand('!play omri', '!'), { name: 'play', args: ['omri'], query: 'omri' });
	assert.deepEqual(parseCommand('  !skip  ', '!'), { name: 'skip', args: [], query: '' });
	assert.equal(parseCommand('hello', '!'), null);
	assert.equal(parseCommand('!', '!'), null);
	assert.equal(parseCommand('', '!'), null);
	assert.equal(parseCommand('!stop', '?'), null);
	assert.deepEqual(parseCommand('?stop', '?'), { name: 'stop', args: [], query: '' });
});

test('Arabic names match however they are typed', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'media-'));
	try {
		await writeFile(path.join(dir, 'مصطفى الجن - الغابة.mp3'), 'x');
		await writeFile(path.join(dir, 'other.mp3'), 'x');
		assert.deepEqual((await matchTracks(dir, 'مصطفي الجن')).map((p) => path.basename(p)), ['مصطفى الجن - الغابة.mp3']);
		assert.deepEqual((await matchTracks(dir, 'الغابة')).map((p) => path.basename(p)), ['مصطفى الجن - الغابة.mp3']);
		assert.equal((await matchTracks(dir, 'nothing here')).length, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('spoken Arabic commands are understood with or without the bang', () => {
	assert.deepEqual(parseSpokenCommand('شغل مرجان مصطفى الجن'), { name: 'play', args: ['مرجان', 'مصطفى', 'الجن'], query: 'مرجان مصطفى الجن', raw: 'مرجان مصطفى الجن' });
	assert.equal(parseSpokenCommand('!شغل')?.name, 'play');
	assert.equal(parseSpokenCommand('سكب')?.name, 'skip');
	assert.equal(parseSpokenCommand('وقف')?.name, 'stop');
	assert.equal(parseSpokenCommand('حالة')?.name, 'status');
	assert.equal(parseSpokenCommand('play something')?.name, 'play');
	assert.equal(parseSpokenCommand('ازيك'), null);
	assert.equal(parseSpokenCommand(''), null);
});

test('failures are explained in one short Arabic line', () => {
	assert.equal(arabicReason('YouTube wants a sign-in for this video (it thinks the server is a bot).'), 'عايز تسجيل دخول');
	assert.equal(arabicReason('YouTube blocks this video in the server\'s country.'), 'محجوب في بلد السيرفر');
	assert.match(arabicProblems('YouTube: wants a sign-in · YouTube: no audio within 20 seconds'), /^يوتيوب: عايز تسجيل دخول · يوتيوب: مفيش صوت$/);
});
