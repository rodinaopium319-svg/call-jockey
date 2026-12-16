import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from './logger.js';
import { normalizeArabic } from './queue.js';

/** Raised when a link or a search cannot be turned into audio. The message is written for the chat. */
export class StreamError extends Error {}

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

/**
 * The cookies his own account gave, once the file is on the volume.
 *
 * Without them YouTube treats this server as a bot and refuses every music video; with them it
 * answers as it would to him. Read on every call, so the file can arrive without a restart.
 */
const COOKIES_FILE = process.env.YTDLP_COOKIES || '/data/cookies.txt';
const cookieArgs = () => (existsSync(COOKIES_FILE) ? ['--cookies', COOKIES_FILE] : []);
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

/**
 * The words the bot compares titles by: no diacritics, no punctuation, no "ال" and friends, and none
 * of the words that appear in every Arabic title.
 */
const TITLE_NOISE = new Set([
	'في', 'من', 'على', 'علي', 'عن', 'مع', 'يا', 'اللي', 'الي', 'و', 'او', 'الى', 'عشان', 'علشان',
	'بقى', 'دي', 'ده', 'كده', 'اغنيه', 'اغنية', 'أغنية', 'official', 'video',
	'lyrics', 'audio', 'clip', 'music', 'hd', 'feat', 'ft', 'the', 'and',
]);

export function matchWords(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, ' ')
		.split(/\s+/)
		.map((word) => normalizeArabic(word))
		.map((word) => word.replace(/^(وال|بال|كال|فال|لل|ال)/, ''))
		.filter((word) => word.length > 1 && !TITLE_NOISE.has(word));
}

/**
 * How much a returned title looks like what he asked for, from 0 to 1.
 *
 * Every word of the search that appears in the title counts, a word that only half-matches counts
 * less, and the whole search appearing in order is worth a bonus. This is what stops
 * handing back an unrelated track for the first result it happens to return.
 */
export function scoreTitle(query, title) {
	const wanted = matchWords(query);
	if (wanted.length === 0) return 0;
	const have = [...new Set(matchWords(title))];
	let hits = 0;
	for (const word of wanted) {
		if (have.includes(word)) {
			hits += 1;
			continue;
		}
		if (have.some((candidate) => candidate.includes(word) || word.includes(candidate))) hits += 0.6;
	}
	let score = hits / wanted.length;
	const flatQuery = wanted.join(' ');
	const flatTitle = matchWords(title).join(' ');
	if (flatQuery && flatTitle.includes(flatQuery)) score += 0.2;
	return Math.min(1, Number(score.toFixed(3)));
}

/** How sure the match has to be before anything is played. */
export const matchThreshold = () => Number(process.env.MATCH_THRESHOLD || 0.55);

/** Reads a search's results without extracting any media, so a blocked extraction still lists titles. */
function searchOnce(source, query, limit) {
	return new Promise((resolve, reject) => {
		const args = [
			...cookieArgs(),
			'--js-runtimes', 'node',
			'--no-warnings',
			'--quiet',
			'--no-progress',
			'--flat-playlist',
			'--print',
			'%(title)s\t%(url)s\t%(webpage_url)s\t%(channel)s',
			`${source.prefix}${limit}:${query}`,
		];
		const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		let stderr = '';
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			reject(new StreamError(`${source.label} took too long to search.`));
		}, Number(process.env.YT_SEARCH_TIMEOUT_MS || 20_000));
		child.stdout.on('data', (chunk) => {
			out = (out + chunk.toString()).slice(-200_000);
		});
		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-4000);
		});
		child.once('error', (error) => {
			clearTimeout(timer);
			reject(new StreamError(`${source.label} search could not run: ${error?.message ?? error}`));
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			const rows = out.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
				const [title, url, page, channel] = line.split('\t');
				const link = [url, page].map((value) => String(value ?? '').trim()).find((value) => /^https?:\/\//.test(value));
				return { title: String(title ?? '').trim(), url: link ?? '', channel: String(channel ?? '').trim() };
			}).filter((row) => row.title && row.url);
			if (rows.length === 0) {
				const why = errorLine(stderr) || lastLine(stderr);
				reject(new StreamError(plainReason(stderr) ?? (why ? `it said: ${why}` : `${source.label} returned nothing.`)));
				return;
			}
			if (code !== 0) log.warn(`[yt] ${source.label} search exited with ${code} but listed ${rows.length} result(s)`);
			resolve(rows);
		});
	});
}

/**
 * The searches to try for one request, most specific first: everything he typed, then the opening
 * words (the artist and the song usually come first), then the words that carry the meaning.
 */
export function searchQueries(query) {
	const clean = normalizeArabic(String(query ?? '')).replace(/\s+/g, ' ').trim();
	if (!clean) return [];
	const words = clean.split(' ');
	const stop = new Set(['علي', 'على', 'عليه', 'من', 'في', 'عشان', 'بتاع', 'بتاعة', 'الجديد', 'جدا', 'اوي', 'قوي', 'يا']);
	// A one-letter word is almost always a prefix he typed apart: «ابصل ل روحي» is «ابصل لروحي».
	const merged = words.reduce((list, word) => {
		if (word.length === 1 && list.length > 0) list[list.length - 1] += word;
		else list.push(word);
		return list;
	}, []);
	const queries = [clean];
	if (merged.join(' ') !== clean) queries.push(merged.join(' '));
	if (words.length > 4) queries.push(words.slice(0, 4).join(' '));
	if (words.length > 3) queries.push(words.slice(0, 3).join(' '));
	const keywords = words.filter((word) => word.length > 2 && !stop.has(word));
	if (keywords.length >= 2 && keywords.join(' ') !== clean) queries.push(keywords.join(' '));
	return [...new Set(queries)];
}

/** The best-scoring result for this search, or null when nothing is close enough. */
async function bestMatch(source, query, { limit = 5, threshold = matchThreshold() } = {}) {
	const rows = await searchOnce(source, query, limit);
	const ranked = rows
		.map((row) => ({ ...row, score: scoreTitle(query, row.title) }))
		.sort((a, b) => b.score - a.score);
	for (const row of ranked.slice(0, 3)) log.info(`[yt] ${source.label} "${query}" -> ${row.score} "${row.title}"`);
	return ranked[0] && ranked[0].score >= threshold ? ranked[0] : null;
}

/**
 * The best result across every query shape. A non-empty answer is always used: the score only
 * decides which of the results wins, not whether anything plays at all.
 */
async function findBest(source, query, { limit = 5 } = {}) {
	let best = null;
	let anyRows = false;
	for (const attempt of searchQueries(query)) {
		let rows = [];
		try {
			rows = await searchOnce(source, attempt, limit);
		} catch (error) {
			log.warn(`[yt] ${source.label} search "${attempt}" failed: ${error?.message ?? error}`);
			continue;
		}
		if (rows.length === 0) continue;
		anyRows = true;
		const ranked = rows.map((row) => ({ ...row, score: scoreTitle(attempt, row.title) })).sort((a, b) => b.score - a.score);
		for (const row of ranked.slice(0, 2)) log.info(`[yt] ${source.label} "${attempt}" -> ${row.score} "${row.title}"`);
		if (!best || ranked[0].score > best.score) best = { ...ranked[0], searchedAs: attempt };
		if (best && best.score >= 0.8) break;
	}
	// Nothing looked like the request: the words are probably the lyrics, not the title, so ask for
	// it as a song once before giving up.
	if (!best || best.score < 0.25) {
		for (const attempt of [`اغنية ${query}`, `${query} كلمات`]) {
			let rows = [];
			try {
				rows = await searchOnce(source, attempt, limit);
			} catch (error) {
				continue;
			}
			if (rows.length === 0) continue;
			const ranked = rows.map((row) => ({ ...row, score: scoreTitle(query, row.title) })).sort((a, b) => b.score - a.score);
			log.info(`[yt] ${source.label} "${attempt}" -> ${ranked[0].score} "${ranked[0].title}"`);
			if (!best || ranked[0].score > best.score) best = { ...ranked[0], searchedAs: attempt };
		}
	}
	if (!best && !anyRows) log.info(`[yt] ${source.label} returned no result at all for "${query}"`);
	return best;
}

const BASE_ARGS = [
	// YouTube now needs a JavaScript runtime to solve its challenge; Node is already in the image,
	// and measured from this container it is the difference between no extraction and some.
	'--js-runtimes', 'node',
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
	const formatFile = path.join(tmpdir(), `yt-format-${randomUUID()}.txt`);
	const request = typeof target === 'string' ? target : String(target?.search ?? '');
	const args = [
		...cookieArgs(),
		...BASE_ARGS,
		'--print-to-file',
		'%(title)s',
		titleFile,
		// The real quality of what YouTube handed us: without it, "it sounds muffled" has no number.
		'--print-to-file',
		'%(format_id)s / %(acodec)s / %(abr)s kbps / %(asr)s Hz / %(audio_channels)s ch',
		formatFile,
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

		const readFormat = async () => {
			try {
				const text = await readFile(formatFile, 'utf8');
				return text.split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? '';
			} catch {
				return '';
			} finally {
				unlink(formatFile).catch(() => {});
			}
		};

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
			unlink(formatFile).catch(() => {});
			finish(reject, new StreamError(`${source} sent no audio within ${Math.round(timeoutMs / 1000)} seconds.`));
		}, timeoutMs);

		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-4000);
		});

		child.once('error', (error) => {
			log.error('[yt] yt-dlp could not start:', error?.message ?? error);
			unlink(titleFile).catch(() => {});
			unlink(formatFile).catch(() => {});
			finish(reject, new StreamError('The bot cannot run yt-dlp on this server.'));
		});

		child.once('close', (code, signal) => {
			const line = errorLine(stderr) || lastLine(stderr);
			if (!settled) {
				if (line) log.warn(`[yt] yt-dlp failed (${code ?? signal}) for ${request}: ${line}`);
				unlink(titleFile).catch(() => {});
				unlink(formatFile).catch(() => {});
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
			void readFormat().then((format) => {
				if (format) log.info(`[yt] source format: ${format}`);
			});
			void readTitle().then((title) => {
				if (title) log.info(`[yt] found "${title}" on ${source}`);
				finish(resolve, { stream, title: title || request, source });
			});
		});
	});
}

/** Where to look for a song by name. YouTube only, now that his cookies made it work. */
export const SEARCH_SOURCES = [{ label: 'YouTube', prefix: 'ytsearch' }];

/**
 * Turns words into audio: search each source, score what came back, play the best match.
 *
 * A result is only played when it looks like what he asked for: the words of the search have to
 * appear in the title. When nothing clears the bar the bot says so instead of playing something else.
 */
export async function openSearchAudio(query, { timeoutMs = 20_000, sources = SEARCH_SOURCES, threshold = matchThreshold() } = {}) {
	const problems = [];
	let closest = null;
	for (const source of sources) {
		let pick = null;
		try {
			pick = await findBest(source, query);
		} catch (error) {
			problems.push(`${source.label}: ${error?.message ?? error}`);
			log.warn(`[yt] ${source.label} search failed for "${query}": ${error?.message ?? error}`);
			continue;
		}
		if (!pick) {
			log.info(`[yt] ${source.label} returned nothing for "${query}"`);
			continue;
		}
		closest = closest ?? { ...pick, source: source.label };
		try {
			const audio = await openYtAudio(pick.url, { timeoutMs, source: source.label });
			log.info(`[yt] playing "${audio.title}" from ${source.label} (match ${pick.score}) for "${query}"`);
			return { ...audio, score: pick.score };
		} catch (error) {
			problems.push(`${source.label}: ${error?.message ?? error}`);
			log.warn(`[yt] ${source.label} could not play "${pick.title}" (match ${pick.score}): ${error?.message ?? error}`);
		}
	}
	if (problems.length > 0) throw new StreamError(problems.join(' · '));
	throw new StreamError('يوتيوب مارجّعش أي نتيجة');
}


/** WhatsApp rejects audio files over about 16 MB. */
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

/** Runs yt-dlp once, downloading to `base` and converting to mono mp3. */
function downloadOnce(target, base, timeoutMs) {
	return new Promise((resolve, reject) => {
		const args = [
			...cookieArgs(),
			...BASE_ARGS,
			'--extract-audio',
			'--audio-format',
			'mp3',
			// 64K mono was a hard quality ceiling on the file he gets in chat; 192K stereo is
			// still well inside WhatsApp's 16 MB limit for a normal song.
			'--audio-quality',
			'192K',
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
 * Downloads a song by name (or a link) as a mono mp3, using the same match rule as playback.
 *
 * Resolves with `{ path, size, source, title }`; the caller owns the file and must delete it.
 */
export async function downloadAudio(query, { dir = tmpdir(), timeoutMs = 120_000, threshold = matchThreshold() } = {}) {
	const id = randomUUID();
	const base = path.join(dir, `yt-${id}.%(ext)s`);
	const out = path.join(dir, `yt-${id}.mp3`);
	if (typeof query === 'object' && query?.url) {
		await downloadOnce(query.url, base, timeoutMs);
		const info = await stat(out);
		return { path: out, size: info.size, source: 'YouTube', title: query.title ?? '' };
	}

	const problems = [];
	let closest = null;
	for (const source of SEARCH_SOURCES) {
		let pick = null;
		try {
			pick = await findBest(source, query);
		} catch (error) {
			problems.push(`${source.label}: ${error?.message ?? error}`);
			log.warn(`[yt] ${source.label} search failed for "${query}": ${error?.message ?? error}`);
			continue;
		}
		if (!pick) continue;
		closest = closest ?? { ...pick, source: source.label };
		try {
			await downloadOnce(pick.url, base, timeoutMs);
			const info = await stat(out);
			log.info(`[yt] downloaded "${pick.title}" from ${source.label} (match ${pick.score}): ${Math.round(info.size / 1024)} KB`);
			return { path: out, size: info.size, source: source.label, title: pick.title, channel: pick.channel };
		} catch (error) {
			problems.push(`${source.label}: ${error?.message ?? error}`);
			log.warn(`[yt] ${source.label} download failed for "${pick.title}" (match ${pick.score}): ${error?.message ?? error}`);
			await unlink(out).catch(() => {});
		}
	}
	if (problems.length > 0) throw new StreamError(problems.join(' · '));
	throw new StreamError('يوتيوب مارجّعش أي نتيجة');
}

/** A read-only look at what the search would pick for a request, for checking a real box. */
export async function searchCheck(query) {
	const queries = searchQueries(query);
	const rows = [];
	for (const attempt of queries) {
		try {
			const found = await searchOnce(SEARCH_SOURCES[0], attempt, 5);
			rows.push({
				searchedAs: attempt,
				results: found.map((row) => ({ title: row.title, channel: row.channel, score: scoreTitle(attempt, row.title) }))
					.sort((a, b) => b.score - a.score)
					.slice(0, 3),
			});
		} catch (error) {
			rows.push({ searchedAs: attempt, error: String(error?.message ?? error) });
		}
	}
	const best = await findBest(SEARCH_SOURCES[0], query).catch((error) => ({ error: String(error?.message ?? error) }));
	return { query, queries, rows, best: best ? { title: best.title, channel: best.channel, score: best.score, searchedAs: best.searchedAs } : null };
}
