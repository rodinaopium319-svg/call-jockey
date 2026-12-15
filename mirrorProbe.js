import { log } from './logger.js';

/**
 * Asks the public YouTube mirrors for the same five songs, so the choice is made on numbers.
 *
 * Each provider is tried on its own instances with a short timeout, and a song counts only when a
 * real audio address comes back. Nothing here is assumed to work: a dead instance is a recorded
 * failure, not an error that stops the round.
 */
const PIPED = [
	'https://pipedapi.kavin.rocks',
	'https://pipedapi.adminforge.de',
	'https://api.piped.private.coffee',
	'https://pipedapi.reallyaweso.me',
	'https://pipedapi.ducks.party',
];

const INVIDIOUS = [
	'https://yewtu.be',
	'https://inv.nadeko.net',
	'https://invidious.nerdvpn.de',
	'https://iv.melmac.space',
	'https://invidious.f5.si',
];

const COBALT = ['https://api.cobalt.tools', 'https://cobalt-api.kwiatekmiki.com'];

const SONGS = [
	'مهرجان بدأت الحرب علي الاخصام',
	'عمرو دياب تملي معاك',
	'تامر حسني صح صح',
	'محمد رمضان بام بام',
	'شيرين عبد الوهاب كده',
];

async function getJson(url, { timeoutMs = 12_000, method = 'GET', body, headers } = {}) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(url, {
			method,
			body,
			headers: { 'user-agent': 'call-jockey/1.0', ...(headers ?? {}) },
			signal: controller.signal,
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return JSON.parse(text);
	} finally {
		clearTimeout(timer);
	}
}

async function pipedSong(song) {
	for (const base of PIPED) {
		try {
			const search = await getJson(`${base}/search?q=${encodeURIComponent(song)}&filter=videos`);
			const item = (search?.items ?? []).find((row) => row?.url?.includes('watch?v='));
			if (!item) continue;
			const id = item.url.split('watch?v=')[1]?.split('&')[0];
			if (!id) continue;
			const streams = await getJson(`${base}/streams/${id}`);
			const audio = (streams?.audioStreams ?? []).filter((stream) => stream?.url).sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
			if (!audio) continue;
			return { ok: true, instance: base, id, title: item.title, url: audio.url, mime: audio.mimeType, kb: Math.round((audio.contentLength ?? 0) / 1024) };
		} catch (error) {
			// A dead instance is the next one's turn.
		}
	}
	return { ok: false, error: 'every Piped instance refused or timed out' };
}

async function invidiousSong(song) {
	for (const base of INVIDIOUS) {
		try {
			const search = await getJson(`${base}/api/v1/search?q=${encodeURIComponent(song)}&type=video`);
			const item = (search ?? []).find((row) => row?.videoId);
			if (!item) continue;
			const video = await getJson(`${base}/api/v1/videos/${item.videoId}`);
			const audio = (video?.adaptiveFormats ?? []).filter((format) => String(format?.type ?? '').startsWith('audio') && format?.url).sort((a, b) => (Number(b.bitrate) ?? 0) - (Number(a.bitrate) ?? 0))[0];
			if (!audio) continue;
			return { ok: true, instance: base, id: item.videoId, title: item.title, url: audio.url, mime: audio.type, kb: Math.round((Number(audio.clen) ?? 0) / 1024) };
		} catch (error) {
			// Same: next instance.
		}
	}
	return { ok: false, error: 'every Invidious instance refused or timed out' };
}

async function cobaltSong(song) {
	for (const base of COBALT) {
		try {
			const search = await getJson(`${base.replace('api.', 'api.')}/api/json`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', accept: 'application/json' },
				body: JSON.stringify({ url: `ytsearch1:${song}`, downloadMode: 'audio' }),
				timeoutMs: 15_000,
			});
			if (search?.status === 'tunnel' || search?.status === 'redirect') return { ok: true, instance: base, url: search.url, via: search.status };
			return { ok: false, instance: base, error: `status ${search?.status ?? 'unknown'}: ${search?.error?.code ?? ''}` };
		} catch (error) {
			// Next instance.
		}
	}
	return { ok: false, error: 'cobalt refused or timed out' };
}

export async function mirrorProbe() {
	const rows = [];
	for (const song of SONGS) {
		const row = { song, piped: await pipedSong(song), invidious: await invidiousSong(song), cobalt: await cobaltSong(song) };
		rows.push(row);
		const line = ['piped', 'invidious', 'cobalt']
			.map((name) => `${name}:${row[name].ok ? `ok ${row[name].kb ?? ''}KB` : 'no'}`)
			.join(' ');
		log.info(`[mirror] "${song}" -> ${line}`);
	}
	const count = (name) => rows.filter((row) => row[name].ok).length;
	const summary = { at: new Date().toISOString(), piped: count('piped'), invidious: count('invidious'), cobalt: count('cobalt'), total: rows.length };
	log.info(`[mirror] result: piped ${summary.piped}/${summary.total}, invidious ${summary.invidious}/${summary.total}, cobalt ${summary.cobalt}/${summary.total}`);
	return { summary, rows };
}

let running = null;
let lastResult = null;
let finished = false;

export function mirrorProbeState() {
	if (finished) return { done: true, result: lastResult };
	if (!running) {
		running = mirrorProbe()
			.then((result) => {
				lastResult = result;
				return result;
			})
			.catch((error) => {
				lastResult = { error: String(error?.message ?? error) };
				return lastResult;
			})
			.finally(() => {
				running = null;
				finished = true;
			});
	}
	return { done: false };
}
