import { createReadStream } from 'node:fs';
import { copyFile, mkdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_FILES = 8;

/**
 * The bridge between the private chat app and this bot.
 *
 * Direction: the app calls the bot (`POST /bridge/command`), and the bot calls the app back
 * (`POST <APP_URL>/app/api/ingest`) with what it sent. Both sides carry the same shared secret in
 * `x-bridge-token`, so neither side needs to trust an anonymous request.
 *
 * Files are not copied over the wire: the bot keeps the last few it sent and serves them on
 * `/bridge/file/<id>?k=<token>`, and the app proxies that link to the phone.
 *
 * Everything here is off unless BRIDGE_TOKEN is set.
 */
export function createBridge({ log, token, appUrl, filesDir }) {
	const files = [];
	const ready = mkdir(filesDir, { recursive: true }).catch(() => {});

	/** Constant-time compare, so a wrong token cannot be found out one character at a time. */
	const same = (given) => {
		if (!token || given.length !== token.length) return false;
		let diff = 0;
		for (let i = 0; i < token.length; i += 1) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
		return diff === 0;
	};

	const post = async (body) => {
		if (!appUrl) return;
		try {
			const response = await fetch(`${appUrl.replace(/\/+$/, '')}/app/api/ingest`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-bridge-token': token },
				body: JSON.stringify(body),
			});
			if (!response.ok) log.warn(`[bridge] the app answered ${response.status}`);
		} catch (error) {
			log.warn(`[bridge] could not reach the app: ${error?.message ?? error}`);
		}
	};

	/** Keeps a file the bot just sent, so the app can fetch it before the bot deletes it. */
	const keepFile = async (source, name, mime) => {
		await ready;
		const id = randomUUID().slice(0, 8);
		const clean = String(name || 'file').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'file';
		const dest = path.join(filesDir, `${id}-${clean}`);
		await copyFile(source, dest);
		const info = await stat(dest);
		files.push({ id, name: clean, mime: mime || 'application/octet-stream', size: info.size, path: dest });
		while (files.length > MAX_FILES) {
			const old = files.shift();
			unlink(old.path).catch(() => {});
		}
		return { id, name: clean, mime: mime || 'application/octet-stream', size: info.size };
	};

	const mirror = async (jid, content, isOwnerChat) => {
		try {
			if (!appUrl || !isOwnerChat?.(jid)) return;
			const text = content?.text ?? content?.caption ?? '';
			if (text) {
				await post({ role: 'bot', text: String(text) });
				return;
			}
			const media = content?.audio ?? content?.document ?? content?.video;
			const source = media?.url;
			if (typeof source === 'string' && source.startsWith('/')) {
				const kept = await keepFile(source, content?.fileName || path.basename(source), content?.mimetype);
				await post({ role: 'bot', text: content?.fileName || kept.name, file: kept });
			}
		} catch (error) {
			log.warn(`[bridge] could not mirror a message: ${error?.message ?? error}`);
		}
	};

	/** Copies everything the bot sends to the owner's own chat into the app. */
	const watch = (sock, isOwnerChat) => {
		if (!appUrl || !sock?.sendMessage) return;
		const original = sock.sendMessage.bind(sock);
		sock.sendMessage = async (jid, content, options) => {
			const sent = await original(jid, content, options);
			void mirror(jid, content, isOwnerChat);
			return sent;
		};
		log.info(`[bridge] watching outgoing messages to ${appUrl}`);
	};

	const serveFile = (req, res, url, id) => {
		if (!same(String(req.headers['x-bridge-token'] || url.searchParams.get('k') || ''))) {
			res.writeHead(401, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'token' }));
			return;
		}
		const found = files.find((entry) => entry.id === id);
		if (!found) {
			res.writeHead(404, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'gone' }));
			return;
		}
		res.writeHead(200, {
			'content-type': found.mime,
			'content-length': found.size,
			'content-disposition': `attachment; filename="${found.name.replace(/[^\x20-\x7e]/g, '_')}"`,
			'cache-control': 'no-store',
		});
		createReadStream(found.path).pipe(res);
	};

	/** `POST /bridge/command` and `GET /bridge/file/<id>`. */
	const handle = async (req, res, { readBody, deliver }) => {
		const url = new URL(req.url, 'http://x');
		if (url.pathname === '/bridge/command' && req.method === 'POST') {
			if (!same(String(req.headers['x-bridge-token'] || ''))) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'token' }));
				return;
			}
			let text = '';
			try {
				text = String(JSON.parse(await readBody(req, 8 * 1024)).text ?? '').trim();
			} catch {
				res.writeHead(400, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'body' }));
				return;
			}
			if (!text) {
				res.writeHead(400, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'empty' }));
				return;
			}
			log.info(`[bridge] command from the app: ${text.slice(0, 80)}`);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true }));
			void deliver(text.slice(0, 600)).catch((error) => log.warn(`[bridge] command failed: ${error?.message ?? error}`));
			return;
		}
		if (url.pathname.startsWith('/bridge/file/') && req.method === 'GET') {
			serveFile(req, res, url, url.pathname.slice('/bridge/file/'.length).split('/')[0]);
			return;
		}
		res.writeHead(404, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ error: 'not found' }));
	};

	return { handle, watch, post };
}
