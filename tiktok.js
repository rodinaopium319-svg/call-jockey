import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from './logger.js';

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

/** True for a TikTok link, including the short vm./vt. ones the app shares. */
export function isTiktokUrl(value) {
	const match = /https?:\/\/[^\s]+/i.exec(String(value ?? ''));
	if (!match) return false;
	try {
		const url = new URL(match[0]);
		return /(^|\.)(tiktok\.com|tiktokv\.com)$/i.test(url.hostname);
	} catch {
		return false;
	}
}

/** The first TikTok link in a message, or null. */
export function tiktokUrlIn(text) {
	const matches = String(text ?? '').match(/https?:\/\/[^\s]+/gi) ?? [];
	return matches.find((link) => isTiktokUrl(link)) ?? null;
}

/**
 * Downloads a TikTok video as an mp4 with its own sound.
 *
 * TikTok is stricter than YouTube about who asks: a server IP often gets "Unexpected response from
 * webpage request" instead of the video. The failure is reported in plain words rather than as a
 * yt-dlp dump, because that message is what reaches the chat.
 */
export function downloadTiktok(url, { timeoutMs = 90_000 } = {}) {
	const id = randomUUID();
	const dir = path.join(tmpdir(), `tiktok-${id}`);
	const base = path.join(dir, 'video.%(ext)s');
	return new Promise((resolve, reject) => {
		const args = [
			'--no-warnings', '--quiet', '--no-progress', '--no-playlist',
			'-f', 'bv*+ba/b',
			'--merge-output-format', 'mp4',
			'--print-to-file', '%(title)s', path.join(dir, 'title.txt'),
			'-o', base,
			url,
		];
		const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stderr = '';
		let settled = false;
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn(value);
		};
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish(reject, new Error('التنزيل خد وقت طويل.'));
		}, timeoutMs);
		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-4000);
		});
		child.once('error', (error) => {
			log.error('[tiktok] yt-dlp could not start:', error?.message ?? error);
			finish(reject, new Error('مش قادر أشغّل برنامج التحميل على السيرفر.'));
		});
		child.once('close', async (code) => {
			if (settled) return;
			try {
				if (code !== 0) {
					const line = stderr.split('\n').map((value) => value.trim()).filter((value) => /^ERROR/i.test(value)).pop() ?? '';
					log.warn(`[tiktok] download failed (${code}) for ${url}: ${line || 'no error line'}`);
					throw new Error(plainTiktokError(stderr, line));
				}
				const files = (await readdir(dir).catch(() => [])).filter((name) => /\.(mp4|mkv|webm)$/i.test(name));
				if (files.length === 0) throw new Error('مانزلش فيديو من اللينك ده.');
				const file = path.join(dir, files[0]);
				const info = await stat(file);
				const title = await readFile(path.join(dir, 'title.txt'), 'utf8').then((text) => text.split('\n')[0].trim()).catch(() => '');
				log.info(`[tiktok] downloaded ${Math.round(info.size / 1024)} KB from ${url}`);
				finish(resolve, { path: file, size: info.size, title, cleanup: () => unlink(file).catch(() => {}) });
			} catch (error) {
				finish(reject, error);
			}
		});
	});
}

/** TikTok's own refusals, in words a person can act on. */
export function plainTiktokError(stderr, line = '') {
	const blob = `${stderr ?? ''} ${line ?? ''}`;
	if (/unexpected response from webpage|captcha|verify you are human|blocked/i.test(blob)) {
		return 'تيك توك بيرفض السيرفر ده (بيحسبه بوت). ده حجب من عندهم مش عيب في اللينك.';
	}
	if (/private|not available|removed|deleted/i.test(blob)) return 'الفيديو ده مش متاح أو اتحذف.';
	if (/unsupported url|is not a valid url/i.test(blob)) return 'ده مش لينك فيديو تيك توك.';
	return line ? `تيك توك قال: ${line}` : 'مقدرتش أنزّل الفيديو ده.';
}
