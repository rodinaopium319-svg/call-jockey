import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { imageToSticker, stickerFilter, videoSound, videoToSticker } = await import('./stickers.js');

/** FFmpeg is in the image but not on every machine that runs the tests. */
const hasFfmpeg = spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-version']).status === 0;

/** Reads the size and the animation flag out of a WebP's VP8X chunk. */
function webpInfo(buffer) {
	assert.equal(buffer.slice(0, 4).toString('ascii'), 'RIFF');
	assert.equal(buffer.slice(8, 12).toString('ascii'), 'WEBP');
	// A simple still WebP carries only VP8 (lossy) or VP8L (lossless); VP8X appears when the file
	// needs the extended format, which an animation always does.
	const extended = buffer.indexOf('VP8X');
	if (extended > 0) {
		const flags = buffer[extended + 8];
		return {
			animated: Boolean(flags & 0x02),
			width: 1 + (buffer[extended + 12] | (buffer[extended + 13] << 8) | (buffer[extended + 14] << 16)),
			height: 1 + (buffer[extended + 15] | (buffer[extended + 16] << 8) | (buffer[extended + 17] << 16)),
		};
	}
	const lossless = buffer.indexOf('VP8L');
	if (lossless > 0) {
		const bits = buffer.readUInt32LE(lossless + 9);
		return { animated: false, width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
	}
	const lossy = buffer.indexOf('VP8 ');
	assert.ok(lossy > 0, 'no VP8, VP8L or VP8X chunk');
	assert.equal(buffer[lossy + 11], 0x9d, 'bad VP8 start code');
	return {
		animated: false,
		width: buffer.readUInt16LE(lossy + 14) & 0x3fff,
		height: buffer.readUInt16LE(lossy + 16) & 0x3fff,
	};
}

test('a photo becomes a 512x512 still sticker', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-test-'));
	try {
		const png = path.join(dir, 'in.png');
		spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=200x300:rate=1', '-frames:v', '1', png]);
		const sticker = await imageToSticker(await readFile(png));
		const info = webpInfo(sticker);
		assert.equal(info.width, 512);
		assert.equal(info.height, 512);
		assert.equal(info.animated, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a video becomes a square animated sticker', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-test-'));
	try {
		const mp4 = path.join(dir, 'in.mp4');
		spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=200x300:rate=10:duration=2', '-pix_fmt', 'yuv420p', mp4]);
		const sticker = await videoToSticker(await readFile(mp4));
		const info = webpInfo(sticker);
		assert.equal(info.width, 512);
		assert.equal(info.height, 512);
		assert.equal(info.animated, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('empty media is refused instead of producing a broken sticker', async () => {
	assert.equal(await imageToSticker(Buffer.alloc(0)), null);
	assert.equal(await videoToSticker(Buffer.alloc(0)), null);
});

test('a video with sound gives a sound sticker its audio, as Ogg Opus', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-test-'));
	try {
		const mp4 = path.join(dir, 'in.mp4');
		spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', [
			'-hide_banner', '-loglevel', 'error', '-y',
			'-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
			'-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=10:duration=2',
			'-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4,
		]);
		const sound = await videoSound(await readFile(mp4));
		assert.ok(sound && sound.length > 0);
		// Ogg, and the Opus header inside it: the only two shapes WhatsApp plays on a sticker.
		assert.equal(sound.toString('latin1', 0, 4), 'OggS');
		assert.ok(sound.subarray(0, 512).includes('OpusHead'));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a silent video gives no sound instead of a broken one', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-test-'));
	try {
		const mp4 = path.join(dir, 'silent.mp4');
		spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=10:duration=1', '-pix_fmt', 'yuv420p', mp4]);
		assert.equal(await videoSound(await readFile(mp4)), null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('the square is always filled by cropping, never by padding', () => {
	for (const size of [
		{ width: 900, height: 300 },
		{ width: 300, height: 900 },
		{ width: 400, height: 400 },
		{ width: 1920, height: 1080 },
		{ width: 1080, height: 1920 },
	]) {
		const filter = stickerFilter(size);
		assert.ok(filter.includes('crop=512:512'), `no square crop for ${size.width}x${size.height}`);
		assert.ok(filter.includes('force_original_aspect_ratio=increase'), 'the picture must fill the square');
		assert.ok(!filter.includes('pad'), 'no padding, so no bars around the sticker');
	}
	assert.ok(stickerFilter({ width: 300, height: 900 }).includes('(ih-oh)*0.3'));
	assert.ok(stickerFilter({ width: 900, height: 300 }).includes('(ih-oh)/2'));
});

test('a tall and a wide video both come out as a full square sticker', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-test-'));
	try {
		for (const [name, size] of [['tall', '200x600'], ['wide', '600x200']]) {
			const mp4 = path.join(dir, `${name}.mp4`);
			spawnSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=10:duration=1`, '-pix_fmt', 'yuv420p', mp4]);
			const info = webpInfo(await videoToSticker(await readFile(mp4)));
			assert.equal(info.width, 512, name);
			assert.equal(info.height, 512, name);
			assert.equal(info.animated, true, name);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
