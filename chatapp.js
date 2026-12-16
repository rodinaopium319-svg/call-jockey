/**
 * The private chat app: one page, one long-poll, served by this same service.
 *
 * He types in the app instead of WhatsApp, and the command engine is the same one, so every command
 * behaves exactly as it does in the chat. Nothing here runs on its own: no timers, no polling, and
 * no traffic while the screen is closed. The replies are the bot's own outgoing messages to his
 * private chat, mirrored into the app as they are sent.
 */
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, stat, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_TEXT = 600;
const KEEP_FILES = 8;
const WAIT_MS = 20_000;
const BASE = '/app';

/**
 * @param {object} options
 * @param {object} options.log          the bot's logger
 * @param {string} options.token        the one secret that unlocks the app; empty turns it off
 * @param {string} options.pageFile     the html page on disk
 * @param {string} options.filesDir     where song files wait for the app to download them
 * @param {(req:any,limit?:number)=>Promise<string>} options.readBody
 * @param {()=>string} options.ownerChatJid          the private chat with the owner
 * @param {(jid:string)=>boolean} options.isOwnerChat
 * @param {(text:string)=>Promise<void>} options.deliver  hands a command to the bot's own engine
 * @param {(text:string)=>boolean} options.recognizes     whether the engine knows that text
 */
export function createChatApp({ log, token, pageFile, filesDir, readBody, ownerChatJid, isOwnerChat, deliver, recognizes }) {
	const events = [];
	const waiters = new Set();
	const files = [];
	let seq = 0;
	let wrapped = false;

	const push = (event) => {
		const item = { id: ++seq, at: Date.now(), ...event };
		events.push(item);
		while (events.length > 400) events.shift();
		for (const wake of [...waiters]) {
			try {
				wake();
			} catch {
				// a dead waiter must not stop the others
			}
		}
		return item;
	};

	/** Keeps the song file the bot just sent, so the app can fetch it before the bot deletes it. */
	const keepFile = async (source, fileName, mime) => {
		const name = String(fileName || 'song.mp3').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 90) || 'song.mp3';
		const id = randomUUID().slice(0, 8);
		await mkdir(filesDir, { recursive: true });
		const dest = path.join(filesDir, `${id}-${name}`);
		await copyFile(source, dest);
		const info = await stat(dest);
		const entry = { id, name, path: dest, size: info.size, mime: mime || 'audio/mpeg' };
		files.push(entry);
		while (files.length > KEEP_FILES) {
			const old = files.shift();
			await unlink(old.path).catch(() => {});
		}
		return entry;
	};

	/** A message the bot sends to the owner's private chat becomes a bubble in the app. */
	const absorb = async (jid, content) => {
		try {
			if (!content || typeof content !== 'object') return;
			if (content.react || content.delete) return;
			if (!isOwnerChat(jid)) return;
			const caption = typeof content.caption === 'string' ? content.caption : '';
			const media = content.audio || content.document;
			if (media && typeof media.url === 'string' && media.url.startsWith('/')) {
				const kept = await keepFile(media.url, content.fileName || media.fileName || caption, content.mimetype);
				push({ role: 'bot', text: '', file: { url: `${BASE}/api/file/${kept.id}/${encodeURIComponent(kept.name)}`, name: kept.name, size: kept.size } });
				if (caption) push({ role: 'bot', text: caption });
				return;
			}
			const text = typeof content.text === 'string' ? content.text : caption;
			if (text) push({ role: 'bot', text: String(text).slice(0, MAX_TEXT) });
			else if (content.image || content.video || content.sticker) push({ role: 'sys', text: 'ملف وسائط اتبعت على واتساب.' });
		} catch (error) {
			log.warn(`[app] could not mirror a message: ${error?.message ?? error}`);
		}
	};

	/**
	 * Watches the bot's own sends without changing them: the message still goes to WhatsApp exactly
	 * as before, and the app gets a copy. The file is copied before the bot deletes it.
	 */
	const watch = (sock) => {
		if (!sock || wrapped || typeof sock.sendMessage !== 'function') return;
		wrapped = true;
		const original = sock.sendMessage.bind(sock);
		sock.sendMessage = async (jid, content, options) => {
			const sent = await original(jid, content, options);
			void absorb(jid, content);
			return sent;
		};
	};

	const json = (res, code, body) => {
		const text = JSON.stringify(body);
		res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
		res.end(text);
	};

	const allowed = (req, url) => {
		if (!token) return false;
		const header = String(req.headers['x-token'] || '');
		const query = url.searchParams.get('k') || '';
		const given = header || query;
		if (given.length !== token.length) return false;
		let same = 0;
		for (let i = 0; i < token.length; i += 1) same |= given.charCodeAt(i) ^ token.charCodeAt(i);
		return same === 0;
	};

	const handle = async (req, res) => {
		const url = new URL(req.url, 'http://x');
		const route = url.pathname;

		if (route === BASE || route === `${BASE}/` || route === `${BASE}/index.html`) {
			let page = '';
			try {
				page = readFileSync(pageFile, 'utf8');
			} catch (error) {
				json(res, 500, { error: `page missing: ${error?.message ?? error}` });
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
			res.end(page);
			return;
		}

		if (route === `${BASE}/api/events` && req.method === 'GET') {
			if (!allowed(req, url)) {
				json(res, 401, { error: 'token' });
				return;
			}
			const since = Number(url.searchParams.get('since') || 0) || 0;
			const ready = () => events.filter((event) => event.id > since);
			let fresh = ready();
			if (fresh.length === 0) {
				await new Promise((resolve) => {
					const wake = () => {
						clearTimeout(timer);
						waiters.delete(wake);
						resolve();
					};
					const timer = setTimeout(wake, WAIT_MS);
					timer.unref?.();
					waiters.add(wake);
					req.on('close', wake);
				});
				fresh = ready();
			}
			json(res, 200, { events: fresh, last: seq });
			return;
		}

		if (route === `${BASE}/api/send` && req.method === 'POST') {
			if (!allowed(req, url)) {
				json(res, 401, { error: 'token' });
				return;
			}
			let text = '';
			try {
				const raw = await readBody(req, 8 * 1024);
				text = String(JSON.parse(raw).text ?? '').trim();
			} catch {
				json(res, 400, { error: 'body' });
				return;
			}
			if (!text) {
				json(res, 400, { error: 'empty' });
				return;
			}
			const first = text.split(/\s+/)[0];
			const known = recognizes(text);
			push({ role: 'me', text: text.slice(0, MAX_TEXT) });
			const before = seq;
			void deliver(text.slice(0, MAX_TEXT)).catch((error) => log.warn(`[app] command failed: ${error?.message ?? error}`));
			if (!known) {
				setTimeout(() => {
					if (seq === before) push({ role: 'sys', text: `مش عارف «${first}». اكتب «منيو» تشوف الأوامر.` });
				}, 4000).unref?.();
			}
			json(res, 200, { ok: true, jid: ownerChatJid() });
			return;
		}

		if (route.startsWith(`${BASE}/api/file/`) && req.method === 'GET') {
			if (!allowed(req, url)) {
				json(res, 401, { error: 'token' });
				return;
			}
			const id = route.slice(`${BASE}/api/file/`.length).split('/')[0];
			const found = files.find((entry) => entry.id === id);
			if (!found) {
				json(res, 404, { error: 'gone' });
				return;
			}
			const encoded = encodeURIComponent(found.name);
			res.writeHead(200, {
				'content-type': found.mime,
				'content-length': found.size,
				'content-disposition': `attachment; filename="${found.name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encoded}`,
				'cache-control': 'no-store',
			});
			createReadStream(found.path).pipe(res);
			return;
		}

		json(res, 404, { error: 'not found' });
	};

	/** True when the request belongs to the app, so the rest of the service never sees it. */
	const owns = (req) => String(req.url || '').startsWith(`${BASE}/`) || req.url === BASE;

	return { handle, watch, owns, push };
}
