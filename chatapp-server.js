/**
 * The chat app on its own: one small service that serves /app and nothing else.
 *
 * It is deliberately separate from the WhatsApp bot. It never imports the bot, never touches the
 * WhatsApp connection, and cannot restart or deploy it. What it does have is the page, the long-poll,
 * the command queue and its own files on its own volume.
 *
 * Commands leave this service through one optional hook: BOT_BRIDGE_URL. When that is set, a command
 * is POSTed there (with BOT_BRIDGE_TOKEN as a bearer token) and the bridge answers; when it is not
 * set, the app answers in the chat itself so the screen is never silently dead.
 */
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createChatApp } from './chatapp.js';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = String(process.env.CHAT_TOKEN || '');
const STATE_DIR = process.env.CHAT_STATE_DIR || '/data/chat';
const BRIDGE_URL = String(process.env.BOT_BRIDGE_URL || '');
const BRIDGE_TOKEN = String(process.env.BOT_BRIDGE_TOKEN || '');

const log = {
	info: (...args) => console.log(new Date().toISOString(), 'INFO ', ...args),
	warn: (...args) => console.warn(new Date().toISOString(), 'WARN ', ...args),
	error: (...args) => console.error(new Date().toISOString(), 'ERROR', ...args),
};

function readBody(req, limit = 1024) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error('body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

const app = createChatApp({
	log,
	token: TOKEN,
	pageFile: path.resolve('chatapp.html'),
	filesDir: path.join(STATE_DIR, 'files'),
	readBody,
	ownerChatJid: () => 'app',
	isOwnerChat: () => true,
	recognizes: () => true,
	deliver: async (text) => {
		if (!BRIDGE_URL) {
			app.push({ role: 'sys', text: 'التطبيق شغال لوحده ومش متوصل ببوت واتساب لسه. الأمر وصل هنا: ' + text });
			log.info(`[app] no bridge configured, command kept locally: ${text.slice(0, 60)}`);
			return;
		}
		const response = await fetch(BRIDGE_URL, {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...(BRIDGE_TOKEN ? { authorization: `Bearer ${BRIDGE_TOKEN}` } : {}) },
			body: JSON.stringify({ text }),
		});
		const body = await response.text();
		log.info(`[app] bridge answered ${response.status}: ${body.slice(0, 120)}`);
	},
});

await mkdir(path.join(STATE_DIR, 'files'), { recursive: true });

const server = createServer(async (req, res) => {
	try {
		if (app.owns(req)) {
			await app.handle(req, res);
			return;
		}
		if ((req.url || '') === '/' || (req.url || '') === '/health') {
			res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
			res.end(`call-jockey chat app\nbridge: ${BRIDGE_URL ? 'configured' : 'not configured'}\ntoken: ${TOKEN ? 'set' : 'missing'}\n`);
			return;
		}
		res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
		res.end('not found');
	} catch (error) {
		log.error('[app] request failed:', error?.message ?? error);
		if (!res.headersSent) {
			res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ error: 'server' }));
		}
	}
});

server.listen(PORT, () => {
	log.info(`[app] chat app on port ${PORT}`);
	log.info(`[app] token ${TOKEN ? 'set' : 'missing'}; bridge ${BRIDGE_URL ? `to ${BRIDGE_URL}` : 'not configured'}; state ${STATE_DIR}`);
	if (!TOKEN) log.warn('[app] CHAT_TOKEN is empty, so every api call is refused: set it before using the app');
});
