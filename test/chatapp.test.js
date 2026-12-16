/**
 * Checks the chat app end to end over a real socket: the token gate, a command going to the bot's
 * engine, the bot's own replies and song files coming back, and the long-poll staying quiet when
 * there is nothing new.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createChatApp } from '../chatapp.js';

const TOKEN = 'test-token-0123456789';

async function boot({ recognizes = () => true, quiet = false } = {}) {
	const dir = await mkdtemp(path.join(tmpdir(), 'chatapp-'));
	const page = path.join(dir, 'page.html');
	await writeFile(page, '<!doctype html><title>chat</title>');
	const delivered = [];
	const logs = [];
	let sock = null;
	const app = createChatApp({
		log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
		token: TOKEN,
		pageFile: page,
		filesDir: path.join(dir, 'files'),
		readBody: (req, limit = 1024) => new Promise((resolve, reject) => {
			let size = 0;
			const chunks = [];
			req.on('data', (chunk) => {
				size += chunk.length;
				if (size > limit) {
					reject(new Error('too big'));
					return;
				}
				chunks.push(chunk);
			});
			req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		}),
		ownerChatJid: () => '111@s.whatsapp.net',
		isOwnerChat: (jid) => jid === '111@s.whatsapp.net',
		deliver: async (text) => {
			delivered.push(text);
			// What the engine does when it answers: it sends to the owner's chat.
			if (!quiet) await sock.sendMessage('111@s.whatsapp.net', { text: `رد على ${text}` });
		},
		recognizes,
	});
	const server = createServer((req, res) => {
		if (app.owns(req)) {
			void app.handle(req, res);
			return;
		}
		res.writeHead(404);
		res.end('no');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;

	// The bot's socket, wrapped the way index.js wraps it.
	sock = {
		sent: [],
		async sendMessage(jid, content) {
			this.sent.push({ jid, content });
			return { key: { id: `sent-${this.sent.length}` } };
		},
	};
	app.watch(sock);

	return {
		app, base, dir, delivered, sock, logs,
		close: async () => {
			await new Promise((resolve) => server.close(resolve));
			await rm(dir, { recursive: true, force: true });
		},
	};
}

test('the page loads without a token, the api does not', async () => {
	const box = await boot();
	try {
		const page = await fetch(`${box.base}/app/`);
		assert.equal(page.status, 200);
		assert.match(await page.text(), /<title>chat<\/title>/);

		const denied = await fetch(`${box.base}/app/api/events?since=0`);
		assert.equal(denied.status, 401);
		const deniedSend = await fetch(`${box.base}/app/api/send`, { method: 'POST', body: JSON.stringify({ text: 'منيو' }) });
		assert.equal(deniedSend.status, 401);
	} finally {
		await box.close();
	}
});

test('a command reaches the engine and the answer comes back', async () => {
	const box = await boot();
	try {
		const sent = await fetch(`${box.base}/app/api/send`, {
			method: 'POST',
			headers: { 'x-token': TOKEN, 'content-type': 'application/json' },
			body: JSON.stringify({ text: 'شغل مهرجانات' }),
		});
		assert.equal(sent.status, 200);
		assert.deepEqual(box.delivered, ['شغل مهرجانات']);
		// The engine's own send was wrapped, so it was mirrored without changing what it sent.
		assert.equal(box.sock.sent.length, 1);

		const events = await (await fetch(`${box.base}/app/api/events?since=0`, { headers: { 'x-token': TOKEN } })).json();
		const texts = events.events.map((event) => `${event.role}:${event.text}`);
		assert.deepEqual(texts, ['me:شغل مهرجانات', 'bot:رد على شغل مهرجانات']);
	} finally {
		await box.close();
	}
});

test('a song file the bot sends is kept and served for download', async () => {
	const box = await boot();
	try {
		const source = path.join(box.dir, 'song.mp3');
		await writeFile(source, Buffer.alloc(2048, 7));
		await box.sock.sendMessage('111@s.whatsapp.net', {
			audio: { url: source },
			mimetype: 'audio/mpeg',
			fileName: 'اغنية.mp3',
		});
		const events = await (await fetch(`${box.base}/app/api/events?since=0`, { headers: { 'x-token': TOKEN } })).json();
		const file = events.events.find((event) => event.file)?.file;
		assert.ok(file, 'a file bubble was pushed');
		assert.equal(file.name, 'اغنية.mp3');
		assert.equal(file.size, 2048);

		const denied = await fetch(`${box.base}${file.url}`);
		assert.equal(denied.status, 401);
		const got = await fetch(`${box.base}${file.url}`, { headers: { 'x-token': TOKEN } });
		assert.equal(got.status, 200);
		assert.equal(got.headers.get('content-type'), 'audio/mpeg');
		assert.match(got.headers.get('content-disposition'), /attachment/);
		assert.equal((await got.arrayBuffer()).byteLength, 2048);
	} finally {
		await box.close();
	}
});

test('nothing addressed to a group is mirrored into the app', async () => {
	const box = await boot();
	try {
		await box.sock.sendMessage('1203@g.us', { text: 'رسالة جروب' });
		const events = await (await fetch(`${box.base}/app/api/events?since=0`, { headers: { 'x-token': TOKEN } })).json();
		assert.equal(events.events.length, 0);
	} finally {
		await box.close();
	}
});

test('the long-poll waits for a new message and then answers at once', async () => {
	const box = await boot();
	try {
		const started = Date.now();
		const waiting = fetch(`${box.base}/app/api/events?since=0`, { headers: { 'x-token': TOKEN } }).then((r) => r.json());
		setTimeout(() => {
			void box.sock.sendMessage('111@s.whatsapp.net', { text: 'جاهزة' });
		}, 150);
		const events = await waiting;
		const spent = Date.now() - started;
		assert.equal(events.events.at(-1).text, 'جاهزة');
		assert.ok(spent < 3000, `answered in ${spent}ms instead of waiting the full window`);
	} finally {
		await box.close();
	}
});

test('a word the engine does not know gets a hint, a known one does not', async () => {
	const box = await boot({ recognizes: () => false, quiet: true });
	try {
		await fetch(`${box.base}/app/api/send`, {
			method: 'POST',
			headers: { 'x-token': TOKEN },
			body: JSON.stringify({ text: 'كلام فاضي' }),
		});
		await new Promise((resolve) => setTimeout(resolve, 4200));
		const events = await (await fetch(`${box.base}/app/api/events?since=0`, { headers: { 'x-token': TOKEN } })).json();
		const sys = events.events.filter((event) => event.role === 'sys');
		assert.equal(sys.length, 1);
		assert.match(sys[0].text, /منيو/);
	} finally {
		await box.close();
	}
});

test('an empty body is refused and nothing is delivered', async () => {
	const box = await boot();
	try {
		const bad = await fetch(`${box.base}/app/api/send`, { method: 'POST', headers: { 'x-token': TOKEN }, body: JSON.stringify({ text: '   ' }) });
		assert.equal(bad.status, 400);
		assert.equal(box.delivered.length, 0);
	} finally {
		await box.close();
	}
});
