import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from './logger.js';

const ffmpegPath = () => process.env.FFMPEG_PATH ?? 'ffmpeg';

/** WhatsApp's sticker box: 512 by 512, and an animated sticker is a few seconds at most. */
export const STICKER_SIZE = 512;
const MAX_SECONDS = 6;
const MAX_BYTES = 900 * 1024;

/** Square, centre-cropped, which is the shape WhatsApp draws a sticker in. */
const CROP = `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase,crop=${STICKER_SIZE}:${STICKER_SIZE}`;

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

/** Writes the media to a temp file, converts it, and reads the WebP back. */
async function convert(buffer, argsFor) {
	if (!buffer?.length) return null;
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-'));
	try {
		const input = path.join(dir, 'in');
		const output = path.join(dir, 'out.webp');
		await writeFile(input, buffer);
		await run(argsFor(input, output));
		const sticker = await readFile(output);
		return sticker.length > 0 ? sticker : null;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** One photo becomes a still 512x512 WebP sticker. */
export async function imageToSticker(buffer) {
	return convert(buffer, (input, output) => [
		'-i', input,
		'-vf', CROP,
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
export async function videoToSticker(buffer) {
	const build = (quality) => (input, output) => [
		'-i', input,
		'-t', String(MAX_SECONDS),
		'-vf', `${CROP},fps=15`,
		'-c:v', 'libwebp_anim',
		'-lossless', '0',
		'-q:v', String(quality),
		'-loop', '0',
		'-an',
		output,
	];
	for (const quality of [55, 35, 20]) {
		const sticker = await convert(buffer, build(quality));
		if (!sticker) return null;
		if (sticker.length <= MAX_BYTES) return sticker;
		log.info(`[sticker] ${Math.round(sticker.length / 1024)} KB at quality ${quality} is too big, trying smaller`);
	}
	return null;
}
