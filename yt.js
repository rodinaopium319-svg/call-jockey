import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from './logger.js';

/** Raised when a link or a search cannot be turned into audio. The message is written for the chat. */
export class StreamError extends Error {}

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const START_TIMEOUT_MS = Number(process.env.YT_START_TIMEOUT_MS || 25_000);

/** YouTube's own failure wording, turned into something a person can act on. */
const REASONS = [
	[/sign in to confirm|confirm you.re not a bot|use --cookies|cookies for the authentication/i,
		'YouTube wants a sign-in for this video (it thinks the server is a bot). No cookies are set up on the bot yet.'],
	[/not available in your country|geo.?restrict|blocked it in your country|not made this video available/i,
		'YouTube blocks this video in the server\'s country.'],
	[/private video|video is unavailable|this video is not available|has been removed|no longer available|account associated with this video has been terminated/i,
		'That video is private, removed, or unavailable.'],
	[/unsupported url|is not a valid url|no video formats found/i,
		'That link is not a video yt-dlp can open.'],
	[/live event will begin|premieres in|is live/i,
		'That link is a live stream or a premiere, which this bot cannot play yet.'],
	[/no results|did not match any|nothing found/i,
		'Nothing matched that search.'],
];

/** A plain-words reason for a yt-dlp stderr dump, or null when nothing matches. */
export function plainReason(text) {
	const blob = String(text ?? '');
	for (const [pattern, message] of REASONS) if (pattern.test(blob)) return message;
	return null;
}

/** yt-dlp's own ERROR line when it printed one, so a trailing hint is not mistaken for the reason. */
export function errorLine(text) {
	const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
	const errors = lines.filter((line) => /^(ERROR|error):/.test(line));
	if (errors.length > 0) return errors[errors.length - 1];
	return '';
}

/** The last non-empty line of yt-dlp's own error output. */
export function lastLine(text) {
	const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
	return lines.length > 0 ? lines[lines.length - 1] : '';
}

/** True for a link yt-dlp can be asked about: an http(s) YouTube address. */
export function isYoutubeUrl(value) {
	let url;
	try {
		url = new URL(String(value ?? '').trim());
	} catch {
		return false;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
	return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(url.hostname);
}

const BASE_ARGS = [
	'--no-playlist',
	'--no-warnings',
	'--quiet',
	'--no-progress',
	'--format',
	'bestaudio/best',
];

/**
 * Starts yt-dlp on a link or a search and resolves with its audio stream once the first bytes arrive.
 *
 * Nothing is written to disk except a one-line title file: the encoded audio goes straight into the
 * caller, which pipes it through FFmpeg. A source that never produces audio is killed and reported
 * instead of leaving the call hanging.
 */
export function openYtAudio(target, { timeoutMs = START_TIMEOUT_MS, source = 'YouTube' } = {}) {
	const titleFile = path.join(tmpdir(), `yt-title-${randomUUID()}.txt`);
	const request = typeof target === 'string' ? target : String(target?.search ?? '');
	const args = [
		...BASE_ARGS,
		'--print-to-file',
		'%(title)s',
		titleFile,
		'--output',
		'-',
		request,
	];

	return new Promise((resolve, reject) => {
		let child;
		try {
			child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (error) {
			log.error('[yt] could not run yt-dlp:', error?.message ?? error);
			reject(new StreamError('The bot cannot run yt-dlp on this server.'));
			return;
		}

		const stream = child.stdout;
		let stderr = '';
		let settled = false;

		const readTitle = async () => {
			try {
				const text = await readFile(titleFile, 'utf8');
				return text.split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? '';
			} catch {
				return '';
			} finally {
				unlink(titleFile).catch(() => {});
			}
		};

		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn(value);
		};

		const timer = setTimeout(() => {
			log.warn(`[yt] no audio after ${timeoutMs} ms from ${request}; killing yt-dlp${stderr ? `: ${lastLine(stderr)}` : ''}`);
			child.kill('SIGKILL');
			unlink(titleFile).catch(() => {});
			finish(reject, new StreamError(`${source} sent no audio within ${Math.round(timeoutMs / 1000)} seconds.`));
		}, timeoutMs);

		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-4000);
		});

		child.once('error', (error) => {
			log.error('[yt] yt-dlp could not start:', error?.message ?? error);
			unlink(titleFile).catch(() => {});
			finish(reject, new StreamError('The bot cannot run yt-dlp on this server.'));
		});

		child.once('close', (code, signal) => {
			const line = errorLine(stderr) || lastLine(stderr);
			if (!settled) {
				if (line) log.warn(`[yt] yt-dlp failed (${code ?? signal}) for ${request}: ${line}`);
				unlink(titleFile).catch(() => {});
				let reason = plainReason(stderr) ?? plainReason(line);
				if (!reason) reason = line ? `it said: ${line}` : 'Nothing matched that search.';
				finish(reject, new StreamError(reason));
				return;
			}
			if (code !== 0 && code !== null) log.warn(`[yt] yt-dlp exited with ${code}${line ? `: ${line}` : ''}`);
		});

		// Stop yt-dlp as soon as nothing reads the audio any more (skip, stop, hang up).
		stream.once('close', () => {
			if (child.exitCode === null) child.kill('SIGKILL');
		});

		stream.once('data', (chunk) => {
			if (settled) return;
			stream.pause();
			stream.unshift(chunk);
			log.info(`[yt] audio is flowing from ${source} (pid ${child.pid})`);
			void readTitle().then((title) => {
				if (title) log.info(`[yt] found "${title}" on ${source}`);
				finish(resolve, { stream, title: title || request, source });
			});
		});
	});
}

/** Where to look for a song by name, in the order we try them. */
export const SEARCH_SOURCES = [
	{ label: 'YouTube', prefix: 'ytsearch1' },
	{ label: 'SoundCloud', prefix: 'scsearch1' },
];

/**
 * Turns words into audio, trying each search source in turn.
 *
 * Resolves with `{ stream, title, source }`, or throws a StreamError that says what each source said.
 */
export async function openSearchAudio(query, { timeoutMs = 20_000, sources = SEARCH_SOURCES } = {}) {
	const problems = [];
	for (const source of sources) {
		try {
			return await openYtAudio({ search: `${source.prefix}:${query}` }, { timeoutMs, source: source.label });
		} catch (error) {
			problems.push(`${source.label}: ${error?.message ?? error}`);
			log.warn(`[yt] ${source.label} search failed for "${query}": ${error?.message ?? error}`);
		}
	}
	throw new StreamError(problems.join(' · '));
}


/** WhatsApp rejects audio files over about 16 MB. */
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

/** Runs yt-dlp once, downloading to `base` and converting to mono mp3. */
function downloadOnce(target, base, timeoutMs) {
	return new Promise((resolve, reject) => {
		const args = [
			...BASE_ARGS,
			'--extract-audio',
			'--audio-format',
			'mp3',
			'--audio-quality',
			'64K',
			'--postprocessor-args',
			'-ac 1',
			'--output',
			base,
			target,
		];
		const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill('SIGKILL');
			reject(new StreamError(`التحميل خد وقت طويل (${Math.round(timeoutMs / 1000)} ثانية).`));
		}, timeoutMs);
		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-4000);
		});
		child.once('error', (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(new StreamError('مش قادر أشغّل برنامج التحميل على السيرفر.'));
			log.error('[yt] yt-dlp could not start for a download:', error?.message ?? error);
		});
		child.once('close', (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve();
				return;
			}
			const line = errorLine(stderr) || lastLine(stderr);
			if (line) log.warn(`[yt] download failed (${code ?? signal}) for ${target}: ${line}`);
			reject(new StreamError(plainReason(stderr) ?? (line ? `it said: ${line}` : 'Nothing matched that search.')));
		});
	});
}

/**
 * Downloads a song by name (or a link) as a mono mp3, trying YouTube and then SoundCloud.
 *
 * Resolves with `{ path, size, source }`; the caller owns the file and must delete it.
 */
export async function downloadAudio(query, { dir = tmpdir(), timeoutMs = 120_000 } = {}) {
	const id = randomUUID();
	const base = path.join(dir, `yt-${id}.%(ext)s`);
	const out = path.join(dir, `yt-${id}.mp3`);
	let lastError = null;
	for (const source of SEARCH_SOURCES) {
		const target = typeof query === 'object' ? query.url : `${source.prefix}:${query}`;
		try {
			await downloadOnce(target, base, timeoutMs);
			const info = await stat(out);
			log.info(`[yt] downloaded "${query}" from ${source.label}: ${Math.round(info.size / 1024)} KB`);
			return { path: out, size: info.size, source: source.label };
		} catch (error) {
			lastError = error;
			log.warn(`[yt] ${source.label} download failed for "${query}": ${error?.message ?? error}`);
			await unlink(out).catch(() => {});
			if (typeof query === 'object') break;
		}
	}
	throw lastError ?? new StreamError('Nothing matched that search.');
}
