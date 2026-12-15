import { readFile, stat, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { log } from './logger.js';
import { downloadAudio } from './yt.js';

/**
 * Five real songs through the same path the «يوت» command uses, so a cookie change is measured on
 * the thing that actually runs and not on a test harness that happens to behave differently.
 */
const SONGS = [
	'مهرجان بدأت الحرب علي الاخصام',
	'عمرو دياب تملي معاك',
	'تامر حسني صح صح',
	'محمد رمضان بام بام',
	'شيرين عبد الوهاب كده',
];

/** Whether the cookies file is on the volume, without ever returning its content. */
export async function cookiesInfo() {
	const file = process.env.YTDLP_COOKIES || '/data/cookies.txt';
	if (!existsSync(file)) return { exists: false, file };
	try {
		const info = await stat(file);
		const text = await readFile(file, 'utf8');
		const lines = text.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'));
		const shaped = lines.filter((line) => line.split('\t').length >= 7);
		return { exists: true, file, bytes: info.size, lines: lines.length, shaped: shaped.length, modified: info.mtime.toISOString(), youtube: /youtube\.com|google\.com/.test(text) };
	} catch (error) {
		return { exists: true, file, error: String(error?.message ?? error) };
	}
}

export async function ytCheck() {
	const rows = [];
	for (const song of SONGS) {
		const startedAt = Date.now();
		try {
			const file = await downloadAudio(song);
			const kb = Math.round((file?.size ?? 0) / 1024);
			rows.push({ song, ok: true, kb, source: file?.source, seconds: Math.round((Date.now() - startedAt) / 1000) });
			log.info(`[ytcheck] "${song}" -> ok ${kb} KB from ${file?.source} in ${Math.round((Date.now() - startedAt) / 1000)}s`);
			if (file?.path) await unlink(file.path).catch(() => {});
		} catch (error) {
			rows.push({ song, ok: false, seconds: Math.round((Date.now() - startedAt) / 1000), error: String(error?.message ?? error).slice(0, 200) });
			log.info(`[ytcheck] "${song}" -> failed: ${String(error?.message ?? error).slice(0, 160)}`);
		}
	}
	const ok = rows.filter((row) => row.ok).length;
	log.info(`[ytcheck] result: ${ok}/${rows.length} downloaded`);
	return { ok, total: rows.length, rows };
}

let running = null;
let lastResult = null;
let finished = false;

export async function ytCheckState() {
	const cookies = await cookiesInfo();
	if (finished) return { done: true, cookies, result: lastResult };
	if (!running) {
		running = ytCheck()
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
	return { done: false, cookies };
}
