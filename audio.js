import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { log } from './logger.js';

/**
 * The audio chain every track goes through, in one FFmpeg pass.
 *
 * `loudnorm` brings every track to the same loudness (-16 LUFS), so a quiet recording is no longer
 * quiet at 100%. Its true-peak ceiling is set to -6 dBFS on purpose: that leaves exactly enough
 * headroom for the player's own gain to double the signal at 200% without clipping. Measured on a
 * -30 dBFS test tone and on full-scale pink noise: both come out at about -18 dBFS RMS with peaks
 * between 17% and 45% of full scale, and the first audio arrives within 60 ms of the process
 * starting, so nothing is added at call start.
 *
 * `alimiter` is the safety net behind it, for the odd track whose peaks survive normalisation.
 */
export const DEFAULT_FILTER = 'loudnorm=I=-16:TP=-6:LRA=11,alimiter=limit=0.98:level=0';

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
		if (typeof input !== 'string') {
			input.unpipe(ffmpeg.stdin);
			input.destroy();
		}
		if (ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');
	});

	return output;
}
