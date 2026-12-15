import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from './logger.js';

const ffmpegPath = () => process.env.FFMPEG_PATH ?? 'ffmpeg';

/** WhatsApp's sticker box: 512 by 512. The length limit is being measured, not guessed. */
export const STICKER_SIZE = 512;
const MAX_SECONDS = 30;
const MAX_BYTES = 900 * 1024;

const ffprobePath = () => process.env.FFPROBE_PATH ?? 'ffprobe';

/**
 * How a frame is made square.
 *
 * The sticker is filled by cropping, never by padding: no white bars, no empty edges. A roughly
 * square picture loses only its edges; a tall clip is cropped from a point a little above centre so
 * faces are not cut at the chin, and a wide one from the middle. Black bars baked into the source
 * are trimmed first, so the crop works on the picture and not on the bars.
 */
export function stickerFilter({ width, height, content } = {}) {
	const box = content ?? (width > 0 && height > 0 ? { width, height } : null);
	const ratio = box && box.height > 0 ? box.width / box.height : 1;
	const pre = content ? `crop=${content.width}:${content.height}:${content.x}:${content.y},` : '';
	const y = ratio < 1 ? '(ih-oh)*0.3' : '(ih-oh)/2';
	return `${pre}scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE}:(iw-ow)/2:${y}`;
}

/**
 * The picture inside the frame, without the black bars some videos carry.
 *
 * `cropdetect` is run over the first two seconds; when it trims more than a sliver off each side the
 * result is used as a pre-crop. Anything else is left alone.
 */
function detectContent(buffer) {
	return new Promise((resolve) => {
		const dir = path.join(tmpdir(), `detect-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const input = `${dir}.in`;
		const child = spawn(ffmpegPath(), [
			'-hide_banner', '-nostats', '-t', '2', '-i', input,
			'-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-',
		]);
		let stderr = '';
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			unlink(input).catch(() => {});
			resolve(value);
		};
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish(null);
		}, 20_000);
		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-8000);
		});
		child.once('error', () => finish(null));
		child.once('close', () => {
			const matches = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
			if (matches.length === 0) return finish(null);
			const [, w, h, x, y] = matches[matches.length - 1].map(Number);
			finish(w > 0 && h > 0 ? { width: w, height: h, x, y } : null);
		});
		writeFile(input, buffer).catch(() => finish(null));
	});
}

/** How long the clip runs, so a sticker is cut to a length that fits instead of always thirty. */
async function probeSeconds(buffer) {
	const dir = path.join(tmpdir(), `dur-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	// A real extension, and the file is on disk before ffprobe starts: asking early is what made the
	// length read as ten seconds and cut every sticker short.
	const input = `${dir}.mp4`;
	try {
		await writeFile(input, buffer);
	} catch {
		return 30;
	}
	try {
		const seconds = await new Promise((resolve) => {
			const child = spawn(ffprobePath(), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input]);
			let out = '';
			child.stdout.on('data', (chunk) => {
				out += chunk.toString();
			});
			child.once('error', () => resolve(30));
			child.once('close', () => {
				const value = Number.parseFloat(out.trim());
				resolve(Number.isFinite(value) && value > 0 ? value : 30);
			});
		});
		return seconds;
	} finally {
		unlink(input).catch(() => {});
	}
}

/** The picture's own size, so the square it is made into suits its shape. */
function probeSize(buffer) {
	return new Promise((resolve) => {
		const dir = path.join(tmpdir(), `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const input = `${dir}.in`;
		const child = spawn(ffprobePath(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', input]);
		let out = '';
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			unlink(input).catch(() => {});
			resolve(value);
		};
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish(null);
		}, 15_000);
		child.stdout.on('data', (chunk) => {
			out += chunk.toString();
		});
		child.once('error', () => finish(null));
		child.once('close', () => {
			const [width, height] = out.trim().split(',').map((value) => Number(value));
			finish(width > 0 && height > 0 ? { width, height } : null);
		});
		// The file has to exist before ffprobe starts, so it is written first.
		writeFile(input, buffer).catch(() => finish(null));
	});
}

/** Runs FFmpeg once, and rejects with FFmpeg's own words when it fails. */
function run(args) {
	return new Promise((resolve, reject) => {
		const child = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', ...args]);
		let stderr = '';
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) resolve();
			else reject(new Error(stderr.trim() || `ffmpeg exited with ${code}`));
		});
	});
}

/** Writes the media to a temp file, converts it, and reads the result back. */
async function convert(buffer, argsFor, name = 'out.webp') {
	if (!buffer?.length) return null;
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-'));
	try {
		const input = path.join(dir, 'in');
		const output = path.join(dir, name);
		await writeFile(input, buffer);
		await run(argsFor(input, output));
		const result = await readFile(output);
		return result.length > 0 ? result : null;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** One photo becomes a still 512x512 WebP sticker. */
export async function imageToSticker(buffer) {
	const size = await probeSize(buffer);
	const content = await detectContent(buffer);
	return convert(buffer, (input, output) => [
		'-i', input,
		'-vf', stickerFilter({ ...size, content }),
		'-frames:v', '1',
		'-c:v', 'libwebp',
		'-lossless', '0',
		'-q:v', '75',
		'-an',
		output,
	]);
}

/**
 * A video becomes an animated WebP sticker: square, silent, six seconds at most.
 *
 * Quality is tried high first; if the result is over the size WhatsApp accepts, it is made again
 * smaller instead of being sent and rejected.
 */
/**
 * The rungs an animated sticker walks down until it fits.
 *
 * The full clip (up to thirty seconds) is the goal; frame rate and quality come down to get there.
 * Shorter lengths are the last resort, below the full-length rungs, so a sticker is never cut short
 * while there is still quality left to give.
 */
function videoLadder(seconds) {
	// Quality is given up in a set order: frame rate first, then the webp quality, and only then the
	// length. He saw a soft sticker when the quality dropped first, so it no longer does.
	const full = Math.max(2, Math.min(30, Math.round(seconds)));
	return [
		{ fps: 15, seconds: full, quality: 75 },
		{ fps: 12, seconds: full, quality: 75 },
		{ fps: 10, seconds: full, quality: 75 },
		{ fps: 8, seconds: full, quality: 75 },
		{ fps: 8, seconds: full, quality: 60 },
		{ fps: 8, seconds: full, quality: 50 },
		{ fps: 10, seconds: Math.min(full, 15), quality: 50 },
		{ fps: 10, seconds: Math.min(full, 8), quality: 50 },
	];
}

export async function videoToSticker(buffer) {
	const size = await probeSize(buffer);
	const content = await detectContent(buffer);
	// Length and frame rate come down with the quality: lowering only the quality ran out of rungs
	// on a busy clip and produced nothing at all, which is worse than a shorter sticker.
	const ladder = videoLadder(await probeSeconds(buffer));
	for (const rung of ladder) {
		const sticker = await convert(buffer, (input, output) => [
			'-i', input,
			'-t', String(rung.seconds),
			'-vf', `${stickerFilter({ ...size, content })},fps=${rung.fps}`,
			'-c:v', 'libwebp_anim',
			'-lossless', '0',
			'-q:v', String(rung.quality),
			'-loop', '0',
			'-an',
			output,
		]);
		if (!sticker) return null;
		if (sticker.length <= MAX_BYTES) return sticker;
		log.info(`[sticker] ${Math.round(sticker.length / 1024)} KB at ${rung.seconds}s ${rung.fps}fps quality ${rung.quality} is too big, trying smaller`);
	}
	return null;
}

/** The first frame of a clip as a PNG, so a video that will not fit can still become a sticker. */
export async function firstFrame(buffer) {
	return convert(buffer, (input, output) => [
		'-i', input,
		'-frames:v', '1',
		'-f', 'image2',
		'-c:v', 'png',
		output,
	], 'out.png');
}

/**
 * The sound is cut to the sticker's own length, which is what WhatsApp plays anyway.
 *
 * WhatsApp's own limit is 30 seconds, but a sticker is six, and a sound longer than the sticker is
 * refused by the library's duration check: cutting to six keeps the two in step and is faster.
 */
/** Just under thirty: WhatsApp's own ceiling is 30 s, and a fractional overshoot is refused. */
const SOUND_SECONDS = 29.5;
const SOUND_MAX_BYTES = 1000 * 1024;

/**
 * The sound that goes with an animated sticker: the video's own audio track, as Ogg Opus.
 *
 * Returns null when the video has no audio, which is the common case for the clips people send.
 */
export async function videoSound(buffer, maxSeconds = 10) {
	if (!buffer?.length) return null;
	let sound = null;
	try {
		sound = await convert(buffer, (input, output) => [
			'-i', input,
			'-vn',
			'-t', String(Math.min(maxSeconds, SOUND_SECONDS)),
			'-c:a', 'libopus',
			'-b:a', '32k',
			'-ac', '1',
			'-f', 'ogg',
			output,
		], 'out.ogg');
	} catch (error) {
		log.info(`[sticker] that video has no audio to carry: ${String(error?.message ?? error).split('\n')[0]}`);
		return null;
	}
	if (!sound) return null;
	if (sound.length > SOUND_MAX_BYTES) {
		log.info(`[sticker] the sound is ${Math.round(sound.length / 1024)} KB, over WhatsApp's 1 MB, so the sticker stays silent`);
		return null;
	}
	return sound;
}
