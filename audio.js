import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { log } from './logger.js';

/**
 * The audio chain every track goes through, in one FFmpeg pass.
 *
 * `dynaudnorm` evens out loudness between tracks at a fraction of `loudnorm`'s cost: loudnorm
 * resamples to 192 kHz internally, which is a lot of CPU on a box that gets a fraction of a vCPU
 * while it is also feeding a live call. Peaks are normalised to half scale so the player's own gain
 * can still double the signal at 200% without clipping, and `alimiter` catches what survives.
 */
export const DEFAULT_FILTER = 'dynaudnorm=f=200:g=9:p=0.5:m=20,alimiter=limit=0.95:attack=5:release=50:level=0';

export const filterChain = () => process.env.AUDIO_FILTER || DEFAULT_FILTER;

const ffmpegPath = () => process.env.FFMPEG_PATH ?? 'ffmpeg';

/**
 * Decodes `input` (a file path or a readable of encoded audio) to the call's PCM format:
 * signed 16-bit little-endian, mono, 16 kHz.
 *
 * The returned stream ends when FFmpeg exits cleanly, and is destroyed with an error when it does
 * not, so the player sees a failed track instead of silence.
 */
export function transcode(input, { filter = filterChain() } = {}) {
	const args = [
		'-hide_banner',
		'-loglevel',
		'error',
		'-i',
		typeof input === 'string' ? input : 'pipe:0',
		'-af',
		filter,
		'-f',
		's16le',
		'-ar',
		'16000',
		'-ac',
		'1',
		'pipe:1',
	];

	const ffmpeg = spawn(ffmpegPath(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
	const output = new PassThrough();
	let stderr = '';

	// How much PCM actually reaches the call, every 5 seconds. 16 kHz mono s16le is 32 KB a second,
	// so anything well under that means the source is starving and the call will stutter.
	let fed = 0;
	const rate = setInterval(() => {
		const kb = Math.round(fed / 1024);
		if (kb < 120) log.warn(`[audio] only ${kb} KB of PCM in the last 5s (need about 160 KB): the source is starving`);
		else log.info(`[audio] fed ${kb} KB of PCM in the last 5s`);
		fed = 0;
	}, 5000);
	rate.unref();
	ffmpeg.stdout.on('data', (chunk) => {
		fed += chunk.length;
	});

	ffmpeg.stderr.on('data', (chunk) => {
		stderr = (stderr + chunk.toString()).slice(-2000);
	});
	ffmpeg.stdout.pipe(output, { end: false });
	ffmpeg.once('close', (code, signal) => {
		const tail = stderr.split('\n').map((line) => line.trim()).filter(Boolean).pop();
		if (code === 0) {
			output.end();
			return;
		}
		if (tail) log.warn(`[audio] ffmpeg exited with ${code ?? signal}: ${tail}`);
		output.destroy(new Error(`FFmpeg exited with ${code ?? signal}`));
	});
	ffmpeg.once('error', (error) => {
		log.error('[audio] ffmpeg could not start:', error?.message ?? error);
		output.destroy(error);
	});
	ffmpeg.stdin.on('error', () => {});

	if (typeof input !== 'string') {
		input.on('error', (error) => output.destroy(error));
		input.pipe(ffmpeg.stdin);
	} else {
		ffmpeg.stdin.end();
	}

	output.once('close', () => {
		clearInterval(rate);
		if (typeof input !== 'string') {
			input.unpipe(ffmpeg.stdin);
			input.destroy();
		}
		if (ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');
	});

	return output;
}
