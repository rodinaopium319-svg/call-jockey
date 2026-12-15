import assert from 'node:assert/strict';
import test from 'node:test';
import { DJ } from './dj.js';
import { TrackQueue } from './queue.js';
import { runCommand } from './commands.js';

const makeDj = () => new DJ({ calls: {}, targetJid: '9501222674466@lid', queue: new TrackQueue() });
const run = (dj, name, args = []) => runCommand({
	command: { name, args, query: args.join(' ') },
	dj,
	mediaDir: '/nonexistent',
	context: {},
});

test('volume starts at 100 and is clamped to 0..200', () => {
	const dj = makeDj();
	assert.equal(dj.getVolumePercent(), 100);
	assert.equal(dj.setVolumePercent(150), 150);
	assert.equal(dj.setVolumePercent(999), 200);
	assert.equal(dj.setVolumePercent(-40), 0);
	assert.equal(dj.setVolumePercent('120'), 120);
});

test('the volume commands reply with the new percentage', async () => {
	const dj = makeDj();
	assert.equal(await run(dj, 'louder'), 'الصوت: 120%');
	assert.equal(await run(dj, 'louder'), 'الصوت: 140%');
	assert.equal(await run(dj, 'quieter'), 'الصوت: 120%');
	assert.equal(await run(dj, 'volume', ['175']), 'الصوت: 175%');
	assert.equal(await run(dj, 'volume'), 'الصوت الحالي: 175%');
	assert.match(await run(dj, 'mute'), /كتمت/);
	assert.equal(dj.getVolumePercent(), 0);
	assert.equal(await run(dj, 'louder', ['130']), 'الصوت: 130%');
	assert.equal(await run(dj, 'louder'), 'الصوت: 150%');
});

test('a skip does not hang the call up while the next track starts', async () => {
	const dj = makeDj();
	let hungUp = false;
	dj.call = { status: 'active', hangup: async () => { hungUp = true; } };
	dj.currentTrack = 'next-track';
	dj.scheduleIdleHangup();
	await new Promise((resolve) => setTimeout(resolve, 1700));
	assert.equal(hungUp, false, 'the call must stay up while a track is playing');
	dj.currentTrack = null;
	dj.cancelIdleHangup();
});

test('an empty queue does hang up, after a pause', async () => {
	const dj = makeDj();
	let hungUp = false;
	dj.call = { status: 'active', hangup: async () => { hungUp = true; } };
	dj.scheduleIdleHangup();
	assert.equal(hungUp, false, 'not immediately');
	await new Promise((resolve) => setTimeout(resolve, 1800));
	assert.equal(hungUp, true);
});
