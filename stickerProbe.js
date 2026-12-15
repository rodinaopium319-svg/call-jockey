import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { log } from './logger.js';

/**
 * Builds a long sticker and tries to send it, so WhatsApp's real limit is measured rather than guessed.
 *
 * A 30-second 512x512 animation with a 29.5-second sound is generated with ffmpeg, turned into a
 * sticker by the same code the bot uses, and sent to the owner. Whatever WhatsApp answers is the
 * answer; nothing here is assumed.
 */
export async function stickerProbe({ send, seconds = 30 }) {
	const dir = await mkdtemp(path.join(tmpdir(), 'sticker-probe-'));
	const results = [];
	try {
		const mp4 = path.join(dir, 'test.mp4');
		await new Promise((resolve, reject) => {
			const child = spawn(process.env.FFMPEG_PATH ?? 'ffmpeg', [
				'-hide_banner', '-loglevel', 'error', '-y',
				'-f', 'lavfi', '-i', `testsrc=size=480x480:rate=15:duration=${seconds}`,
				'-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds - 0.5}`,
				'-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4,
			]);
			child.once('error', reject);
			child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
		});

		const { videoToSticker, videoSound } = await import('./stickers.js');
		const buffer = await readFile(mp4);
		const sticker = await videoToSticker(buffer);
		const sound = await videoSound(buffer);
		results.push({ step: 'built', stickerKb: Math.round((sticker?.length ?? 0) / 1024), soundKb: Math.round((sound?.length ?? 0) / 1024), seconds });
		log.info(`[probe] built a ${Math.round((sticker?.length ?? 0) / 1024)} KB sticker with ${Math.round((sound?.length ?? 0) / 1024)} KB of sound`);

		for (const [label, content] of [
			['with sound', sound ? { sticker, sound } : { sticker }],
			['silent', { sticker }],
		]) {
			try {
				const sent = await send(content);
				results.push({ step: `sent ${label}`, ok: true, id: sent?.key?.id ?? null });
				log.info(`[probe] WhatsApp accepted the ${seconds}s sticker ${label}`);
			} catch (error) {
				results.push({ step: `sent ${label}`, ok: false, error: String(error?.message ?? error) });
				log.warn(`[probe] WhatsApp refused the ${seconds}s sticker ${label}: ${error?.message ?? error}`);
			}
		}
		return results;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
