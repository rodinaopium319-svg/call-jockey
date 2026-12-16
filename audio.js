import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { log } from './logger.js';

/**
 * The audio chain every track goes through, in one FFmpeg pass.
 *
 * It used to be `dynaudnorm=...:m=20`, and that was the muffler: dynaudnorm chases the level frame by
 * frame and allows up to 20x make-up gain, so on quiet passages it lifted the noise floor by up to
 * +26 dB (measured: a -43.7 LUFS passage came out at -17.8 LUFS) and the level moved 4.8 dB between
 * one second and the next. That reads as a washy, pumping, old-radio sound.
 *
 * What replaces it is a slow compressor (10 ms attack, 250 ms release: it evens out the difference
 * between tracks without moving inside a bar) and a peak limiter. Measured on the same quiet
 * passage: -28.1 LUFS and 0.4 dB per second, and on a normal track -12 LUFS in, about -11 out, so
 * the phone volume does not have to sit at maximum.
 *
 * The 8 kHz ceiling above that is the call itself: baileys-voip's SAMPLE_RATE is 16 000 (60 ms
 * frames of 960 samples), so everything above 8 kHz is gone before it is encoded, whatever we feed.
 */
export const DEFAULT_FILTER = 'acompressor=threshold=-20dB:ratio=2:attack=10:release=250:makeup=3,alimiter=limit=0.89:attack=5:release=50:level=0';

export const filterChain = () => process.env.AUDIO_FILTER || DEFAULT_FILTER;

const ffmpegPath = () => process.env.FFMPEG_PATH ?? 'ffmpeg';

/** The chain is worth seeing once in the log, so a future change is obvious. */
let chainLogged = false;
function logChainOnce() {
	if (chainLogged) return;
	chainLogged = true;
	log.info(`[audio] chain: ${filterChain()} -> 16000 Hz mono s16le (the call's own format)`);
}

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

	logChainOnce();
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
