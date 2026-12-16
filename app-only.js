/**
 * The app-only copy: the same bot, with no WhatsApp and no calls.
 *
 * It answers the same commands the WhatsApp bot answers (شغل / يوت / البلاي ليست / سكب / وقف / صوت),
 * searches YouTube and downloads the track, and hands the phone one Opus stream to play. There is no
 * pairing, no phone number and no call code on this service at all.
 *
 * Commands go through the same parser and the same runCommand as the WhatsApp bot, with a small DJ
 * stand-in that keeps the queue and the current track instead of feeding a call.
 */
import { createServer } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseSpokenCommand, runCommand, helpText } from './commands.js';
import { Playlists } from './playlists.js';
import { downloadAudio, openSearchAudio } from './yt.js';
import { createChatApp } from './chatapp.js';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = String(process.env.CHAT_TOKEN || '');
/** One place for the stream quality: 96 kbps Opus stereo at 48 kHz (~43 MB/hour). */
const OPUS_BITRATE = String(process.env.OPUS_BITRATE || '96k');
const STATE_DIR = process.env.CHAT_STATE_DIR || '/data/app';
const AUDIO_DIR = path.join(STATE_DIR, 'audio');
const COOKIES = process.env.YTDLP_COOKIES || path.join(STATE_DIR, 'cookies.txt');

const log = {
	info: (...a) => console.log(new Date().toISOString(), 'INFO ', ...a),
	warn: (...a) => console.warn(new Date().toISOString(), 'WARN ', ...a),
	error: (...a) => console.error(new Date().toISOString(), 'ERROR', ...a),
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

/**
 * One continuous Ogg/Opus stream (64 kbps stereo) that every listener shares.
 *
 * The encoder runs once and never restarts: a track change only swaps what is being decoded into
 * its stdin, so the phone keeps a single connection and the audio simply changes under it.
 */
function createRadio(log) {
	const clients = new Set();
	let decoder = null;
	let started = false;
	const stats = { encoded: 0, source: 0, errors: [] };
	// The Ogg header pages (OpusHead/OpusTags) that a listener joining mid-stream needs.
	let prelude = Buffer.alloc(0);
	const encoder = spawn('ffmpeg', [
		'-hide_banner', '-loglevel', 'error',
		'-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
		'-c:a', 'libopus', '-b:a', OPUS_BITRATE, '-application', 'audio',
		'-f', 'ogg', 'pipe:1',
	], { stdio: ['pipe', 'pipe', 'pipe'] });
	encoder.stdout.on('data', (chunk) => {
		stats.encoded += chunk.length;
		if (prelude.length < 8192) {
			prelude = Buffer.concat([prelude, chunk]);
			if (prelude.length > 8192) prelude = prelude.subarray(0, 8192);
		}
		for (const res of clients) {
			try { res.write(chunk); } catch { clients.delete(res); }
		}
	});
	encoder.stderr.on('data', (chunk) => { stats.errors.push(String(chunk).slice(0, 160)); stats.errors = stats.errors.slice(-3); });
	encoder.once('error', (error) => log.error('[radio] encoder failed:', error?.message ?? error));
	encoder.once('close', (code) => log.warn(`[radio] encoder exited ${code}`));
	encoder.stdin.on('error', () => {});

	const attach = (res) => {
		if (prelude.length) {
			try { res.write(prelude); } catch { /* listener already gone */ }
		}
		clients.add(res);
		started = true;
		res.on('close', () => clients.delete(res));
	};

	/** Swaps the source under the same encoder. */
	const play = (source) => {
		if (decoder) {
			decoder.stdout.unpipe(encoder.stdin);
			decoder.kill('SIGKILL');
			decoder = null;
		}
		decoder = spawn('ffmpeg', [
			'-hide_banner', '-loglevel', 'error', '-re',
			'-i', source,
			'-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
		], { stdio: ['ignore', 'pipe', 'pipe'] });
		decoder.stdout.pipe(encoder.stdin, { end: false });
		decoder.once('error', (error) => log.warn('[radio] decoder failed:', error?.message ?? error));
	};

	/** A live stream (yt-dlp) rather than a URL: decode it from stdin. */
	const playStream = (readable) => {
		if (decoder) {
			decoder.stdout.unpipe(encoder.stdin);
			decoder.kill('SIGKILL');
			decoder = null;
		}
		decoder = spawn('ffmpeg', [
			'-hide_banner', '-loglevel', 'error', '-re',
			'-i', 'pipe:0',
			'-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
		], { stdio: ['pipe', 'pipe', 'pipe'] });
		readable.on('error', (error) => { stats.errors.push(`source: ${error?.message ?? error}`); stats.errors = stats.errors.slice(-3); });
		readable.on('data', (chunk) => { stats.source += chunk.length; });
		readable.pipe(decoder.stdin);
		decoder.stderr.on('data', (chunk) => { stats.errors.push(`dec: ${String(chunk).slice(0, 160)}`); stats.errors = stats.errors.slice(-3); });
		decoder.stdout.pipe(encoder.stdin, { end: false });
	};

	const pause = () => {
		if (!decoder) return;
		decoder.stdout.unpipe(encoder.stdin);
		decoder.kill('SIGKILL');
		decoder = null;
	};

	return { attach, play, playStream, pause, started: () => started, clients, stats };
}

/** Encodes one track to a single Ogg/Opus file the phone can play, 64 kbps. */
function encodeToOpus(stream, out) {
	return new Promise((resolve, reject) => {
		const ffmpeg = spawn('ffmpeg', [
			'-hide_banner', '-loglevel', 'error',
			'-i', 'pipe:0',
			'-vn', '-ac', '2', '-ar', '48000',
			'-c:a', 'libopus', '-b:a', OPUS_BITRATE, '-application', 'audio',
			'-f', 'ogg', '-y', out,
		], { stdio: ['pipe', 'pipe', 'pipe'] });
		let stderr = '';
		ffmpeg.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-800); });
		ffmpeg.once('error', reject);
		ffmpeg.once('close', (code) => (code === 0 ? resolve(out) : reject(new Error(stderr.trim() || `ffmpeg ${code}`))));
		stream.on('error', reject);
		stream.pipe(ffmpeg.stdin);
	});
}

/**
 * The queue and the current track, with the same surface the WhatsApp DJ has, so `runCommand`
 * answers in the same words and the same commands work.
 */
class LocalPlayer {
	constructor(notify, radio) {
		this.queue = [];
		this.current = null;
		this.volume = 90;
		this.starting = false;
		this.paused = false;
		this.notify = notify;
		this.radio = radio;
	}

	get queueLength() { return this.queue.length; }

	async play(tracks, { target } = {}) {
		const list = (Array.isArray(tracks) ? tracks : [tracks]).map((track) => (typeof track === 'string'
			? { label: path.basename(track), file: track }
			: { label: track.label || track.title || 'stream', stream: track.stream, url: track.url }));
		this.queue.push(...list);
		if (!this.current) void this.advance();
		return this.queue.length;
	}

	async playList(songs, { name = '' } = {}) {
		const tracks = songs.map((text, index) => ({
			label: text,
			list: { index: index + 1, total: songs.length, name },
			resolve: () => openSearchAudio(text),
		}));
		this.queue.push(...tracks);
		this.notify({ role: 'sys', text: `القائمة: ${songs.length} أغنية${name ? ` — «${name}»` : ''}` });
		if (!this.current) void this.advance();
		return this.queue.length;
	}

	async advance() {
		if (this.starting) return;
		const track = this.queue.shift();
		if (!track) {
			this.current = null;
			this.notify({ role: 'player', state: { playing: false, label: '', queue: 0 } });
			return;
		}
		this.starting = true;
		try {
			let stream = track.stream;
			let label = track.label;
			if (!stream && track.resolve) {
				const found = await track.resolve();
				stream = found.stream;
				label = found.title || label;
			}
			if (!stream && track.file) stream = createReadStream(track.file);
			if (!stream) throw new Error('no audio');
			// The decoder needs a URL or a path; a live yt-dlp stream is piped through a temp fifo-free path:
			// ffmpeg reads the pipe directly, so the stream is handed over as-is.
			const id = randomUUID().slice(0, 8);
			if (typeof stream === 'string') this.radio.play(stream);
			else this.radio.playStream(stream);
			this.current = { id, label };
			this.paused = false;
			this.notify({
				role: 'bot',
				text: `${track.list ? `${track.list.index}/${track.list.total} — ` : ''}${label}`,
				track: { id, label, url: `/app/api/stream` },
			});
			this.notify({ role: 'player', state: { playing: true, label, queue: this.queue.length, id } });
		} catch (error) {
			log.warn(`[player] could not play ${track.label}: ${error?.message ?? error}`);
			this.notify({ role: 'sys', text: `مش لاقي: ${track.label}` });
			this.starting = false;
			return this.advance();
		} finally {
			this.starting = false;
		}
	}

	skip() {
		const skipped = this.current?.label ?? '';
		this.current = null;
		void this.advance();
		return skipped ? { label: skipped } : null;
	}

	/** «كمل»: resume what was paused. */
	resume() {
		if (!this.paused || !this.current) return false;
		this.paused = false;
		void this.advance();
		return true;
	}

	async stop() {
		const dropped = this.queue.length;
		this.queue.length = 0;
		this.current = null;
		this.paused = true;
		this.radio.pause();
		this.notify({ role: 'player', state: { playing: false, label: '', queue: 0 } });
		return dropped;
	}

	setVolumePercent(percent) {
		this.volume = Math.max(0, Math.min(200, Math.round(Number(percent) || 0)));
		return this.volume;
	}

	getVolumePercent() { return this.volume; }

	hasLiveCall() { return true; }

	describe() {
		return [
			`Playing: ${this.current?.label ?? 'nothing'}`,
			`Queue: ${this.queue.length}`,
		].join('\n');
	}
}

async function listOld(dir, keep) {
	try {
		const { readdir } = await import('node:fs/promises');
		const names = await readdir(dir);
		return names.filter((name) => name.endsWith('.ogg') && !name.startsWith(keep)).map((name) => path.join(dir, name));
	} catch {
		return [];
	}
}

/**
 * A one-time link he can open without a token: it exists so the service can get its own YouTube
 * cookies without the token ever travelling through a chat. It dies after one successful upload and
 * is kept on the volume, so a restart does not resurrect it or lose it.
 */
const UPLOAD_LINK_FILE = path.join(STATE_DIR, 'upload-link.json');
/** Set UPLOAD_SECRET to keep the same one-time link across restarts. */
const FIXED_SECRET = String(process.env.UPLOAD_SECRET || '').trim();
let uploadLink = { secret: '', used: false, at: 0 };
async function loadUploadLink() {
	try {
		const data = JSON.parse(await readFile(UPLOAD_LINK_FILE, 'utf8'));
		if (data?.secret && (!FIXED_SECRET || data.secret === FIXED_SECRET)) {
			uploadLink = { secret: String(data.secret), used: Boolean(data.used), at: Number(data.at) || Date.now() };
			return;
		}
	} catch {
		// first run: make one
	}
	uploadLink = { secret: FIXED_SECRET || randomUUID().replace(/-/g, '').slice(0, 32), used: false, at: Date.now() };
	await saveUploadLink();
}
async function saveUploadLink() {
	await mkdir(STATE_DIR, { recursive: true });
	await writeFile(UPLOAD_LINK_FILE, `${JSON.stringify(uploadLink, null, 2)}\n`, 'utf8');
}

/** Files the app can download, named after the song and never after an id. */
const keptFiles = new Map();
const safeName = (title, fallback) => {
	const base = String(title || fallback || 'song')
		.replace(/[\\/:*?"<>|]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 90);
	return base || 'song';
};

/** Filled in once the chat app exists: its queue is the one the page polls. */
let pushEvent = () => {};
const radio = createRadio(log);
const player = new LocalPlayer((event) => pushEvent(event), radio);
const playlists = new Playlists(path.join(STATE_DIR, 'playlists.json'));
await playlists.ready;
await mkdir(AUDIO_DIR, { recursive: true });
await loadUploadLink();
log.info(`[cookies] one-time upload link: /app/cookies/${uploadLink.secret}${uploadLink.used ? ' (already used)' : ''}`);

const chatApp = createChatApp({
	log,
	token: TOKEN,
	pageFile: path.resolve('chatapp.html'),
	filesDir: path.join(STATE_DIR, 'files'),
	readBody,
	ownerChatJid: () => 'app',
	isOwnerChat: () => true,
	recognizes: (text) => Boolean(parseSpokenCommand(text) ?? (String(text).includes('منيو') ? { name: 'menu' } : null)),
	deliver: async (text) => {
		if (/^(كمل|رجع|شغل تاني)/.test(String(text).trim())) {
			const resumed = player.resume();
			chatApp.push({ role: 'bot', text: resumed ? 'بكمل من الأول.' : 'مفيش حاجة موقوفة.' });
			return;
		}
		const command = parseSpokenCommand(text) ?? (/منيو/.test(text) ? { name: 'menu', args: [], query: '' } : null);
		if (!command) {
			chatApp.push({ role: 'sys', text: 'مش عارف الأمر ده. اكتب «منيو».' });
			return;
		}
		const context = { isOwner: true, groupJid: null, mentions: [], target: { jid: 'app', kind: 'direct' }, ownerDirect: true };
		if (command.name === 'menu' || command.name === 'help') {
			chatApp.push({ role: 'bot', text: helpText() });
			return;
		}
		if (command.name === 'send') {
			// «يوت <أغنية>»: the file goes to the chat, named after the song.
			const query = String(command.query || '').trim();
			if (!query) {
				chatApp.push({ role: 'bot', text: 'اكتب اسم الأغنية: يوت <الاسم>' });
				return;
			}
			chatApp.push({ role: 'sys', text: `بجيبها... «${query}»` });
			try {
				const file = await downloadAudio(query);
				const name = `${safeName(file.title || query)}.mp3`;
				const id = randomUUID().slice(0, 8);
				const dest = path.join(STATE_DIR, 'files', `${id}-${name}`);
				await mkdir(path.dirname(dest), { recursive: true });
				await copyFile(file.path, dest);
				await unlink(file.path).catch(() => {});
				const info = await stat(dest);
				keptFiles.set(id, { path: dest, name, size: info.size, mime: 'audio/mpeg' });
				while (keptFiles.size > 8) keptFiles.delete(keptFiles.keys().next().value);
				chatApp.push({ role: 'bot', text: name, file: { id, name, size: info.size, mime: 'audio/mpeg', url: `/app/api/file/${id}` } });
			} catch (error) {
				chatApp.push({ role: 'bot', text: `مش لاقي «${query}». ${error?.message ?? error}` });
			}
			return;
		}
		const reply = await runCommand({ command, dj: player, mediaDir: path.join(STATE_DIR, 'media'), playlists, context });
		if (reply) chatApp.push({ role: 'bot', text: reply });
	},
});
pushEvent = (event) => chatApp.push(event);

const same = (given) => {
	if (!TOKEN || given.length !== TOKEN.length) return false;
	let diff = 0;
	for (let i = 0; i < TOKEN.length; i += 1) diff |= given.charCodeAt(i) ^ TOKEN.charCodeAt(i);
	return diff === 0;
};

const server = createServer(async (req, res) => {
	try {
		const url = new URL(req.url || '/', 'http://x');

		if (url.pathname === '/app/api/stream' && req.method === 'GET') {
			const given = String(req.headers['x-token'] || url.searchParams.get('k') || '');
			if (!same(given)) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'token' }));
				return;
			}
			res.writeHead(200, {
				'content-type': 'audio/ogg',
				'cache-control': 'no-store',
				connection: 'keep-alive',
				'x-accel-buffering': 'no',
			});
			res.flushHeaders?.();
			radio.attach(res);
			req.on('close', () => { try { res.end(); } catch { /* already gone */ } });
			return;
		}

		if (url.pathname === '/app/api/audio' && req.method === 'GET') {
			const given = String(req.headers['x-token'] || url.searchParams.get('k') || '');
			if (!same(given)) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'token' }));
				return;
			}
			const current = player.current;
			if (!current) {
				res.writeHead(404, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'nothing playing' }));
				return;
			}
			const info = await stat(current.path).catch(() => null);
			if (!info) {
				res.writeHead(404, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'gone' }));
				return;
			}
			res.writeHead(200, { 'content-type': 'audio/ogg', 'content-length': info.size, 'cache-control': 'no-store' });
			createReadStream(current.path).pipe(res);
			return;
		}

		if (url.pathname.startsWith('/app/api/file/') && req.method === 'GET') {
			if (!same(String(req.headers['x-token'] || url.searchParams.get('k') || ''))) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'token' }));
				return;
			}
			const id = url.pathname.slice('/app/api/file/'.length).split('/')[0];
			const found = keptFiles.get(id);
			const info = found ? await stat(found.path).catch(() => null) : null;
			if (!found || !info) {
				res.writeHead(404, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'gone' }));
				return;
			}
			const encoded = encodeURIComponent(found.name);
			res.writeHead(200, {
				'content-type': found.mime,
				'content-length': info.size,
				'content-disposition': `attachment; filename="${found.name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encoded}`,
				'cache-control': 'no-store',
			});
			createReadStream(found.path).pipe(res);
			return;
		}

		// The one-time link: no token, one upload, then it is dead.
		if (url.pathname === `/app/cookies/${uploadLink.secret}`) {
			if (req.method === 'GET') {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
				res.end(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>كوكيز يوتيوب</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;line-height:1.8">
<h2>كوكيز يوتيوب لتطبيق كول جوكي</h2>
${uploadLink.used ? '<p style="color:#b00">اللينك ده اتستخدم خلاص.</p>' : ''}
<h3 style="font-size:1rem;margin-bottom:.2rem">الطريقة الأولى: الصق النص</h3>
<p style="margin:.2rem 0 .6rem">لو الإضافة نسخت الكوكيز كنص، الصقه هنا كله.</p>
<textarea id="t" placeholder="# Netscape HTTP Cookie File" style="width:100%;height:9rem;font-family:monospace;font-size:12px"></textarea>
<button id="savet" ${uploadLink.used ? 'disabled' : ''}>احفظ النص</button>
<h3 style="font-size:1rem;margin:1.2rem 0 .2rem">الطريقة التانية: ملف</h3>
<input type="file" id="f" accept=".txt,text/plain"><button id="go" ${uploadLink.used ? 'disabled' : ''}>ارفع الملف</button>
<pre id="o" style="white-space:pre-wrap"></pre>
<script>
async function send(text){
  const o=document.getElementById('o');
  if(!text || text.trim().length<20){ o.textContent='مفيش نص كفاية'; return; }
  o.textContent='بحفظ وبجرب يوتيوب... (ممكن ياخد نص دقيقة)';
  const r=await fetch(location.pathname,{method:'POST',body:text,headers:{'content-type':'text/plain'}});
  o.textContent=JSON.stringify(await r.json(),null,2);
}
document.getElementById('savet').onclick=()=>send(document.getElementById('t').value);
document.getElementById('go').onclick=async()=>{
  const f=document.getElementById('f').files[0];
  if(!f){document.getElementById('o').textContent='اختار ملف الأول';return;}
  send(await f.text());
};
</script></body></html>`);
				return;
			}
			if (req.method === 'POST') {
				if (uploadLink.used) {
					res.writeHead(410, { 'content-type': 'application/json; charset=utf-8' });
					res.end(JSON.stringify({ ok: false, error: 'اللينك ده اتستخدم خلاص' }));
					return;
				}
				const text = await readBody(req, 512 * 1024);
				const shaped = text.split('\n').filter((line) => line.includes('\t') && line.split('\t').length >= 7);
				if (shaped.length < 3 || !/youtube|google/i.test(text)) {
					res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
					res.end(JSON.stringify({ ok: false, error: 'الملف مش بصيغة cookies.txt بتاعة يوتيوب' }));
					return;
				}
				await writeFile(COOKIES, text, 'utf8');
				uploadLink.used = true;
				await saveUploadLink();
				log.info(`[cookies] saved ${shaped.length} cookie line(s) from the one-time link`);
				let check = { ok: false, error: 'لم يتم التحقق' };
				try {
					const found = await openSearchAudio('تامر عاشور مكرهتوش');
					found.stream?.destroy?.();
					check = { ok: true, title: found.title };
					log.info(`[cookies] the jar works: resolved "${found.title}"`);
				} catch (error) {
					check = { ok: false, error: String(error?.message ?? error) };
					log.warn(`[cookies] the jar did not resolve anything: ${check.error}`);
				}
				res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ ok: true, lines: shaped.length, youtube: check }, null, 2));
				return;
			}
		}

		// The page he opens once to hand this copy its own YouTube cookies.
		if (url.pathname === '/app/cookies' && req.method === 'GET') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>كوكيز يوتيوب</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;line-height:1.8">
<h2>كوكيز يوتيوب لتطبيق كول جوكي</h2>
<p>اختار ملف cookies.txt اللي طلعته من إضافة المتصفح.</p>
<input type="file" id="f" accept=".txt,text/plain"><button id="go">ارفع</button><pre id="o"></pre>
<script>
document.getElementById('go').onclick=async()=>{
  const f=document.getElementById('f').files[0]; const o=document.getElementById('o');
  if(!f){o.textContent='اختار ملف الأول';return;}
  o.textContent='برفع...';
  const text=await f.text();
  const k=new URLSearchParams(location.search).get('k')||localStorage.getItem('cj.k')||'';
  const r=await fetch('/app/api/cookies?k='+encodeURIComponent(k),{method:'POST',body:text,headers:{'content-type':'text/plain'}});
  o.textContent=await r.text();
};
</script></body></html>`);
			return;
		}

		if (url.pathname === '/app/api/player' && req.method === 'GET') {
			if (!same(String(req.headers['x-token'] || url.searchParams.get('k') || ''))) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'token' }));
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
			res.end(JSON.stringify({
				current: player.current ? { id: player.current.id, label: player.current.label } : null,
				queue: player.queue.length,
				volume: player.volume,
			}));
			return;
		}

		// A cookies file of his own, so this copy can reach YouTube without the WhatsApp bot's volume.
		if (url.pathname === '/app/api/cookies' && req.method === 'POST') {
			if (!same(String(req.headers['x-token'] || url.searchParams.get('k') || ''))) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'token' }));
				return;
			}
			const text = await readBody(req, 512 * 1024);
			const lines = text.split('\n').filter((line) => line.includes('\t')).length;
			if (lines < 3) {
				res.writeHead(400, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: false, error: 'not a cookies.txt' }));
				return;
			}
			await writeFile(COOKIES, text, 'utf8');
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true, lines }));
			return;
		}

		if (chatApp.owns(req)) {
			await chatApp.handle(req, res);
			return;
		}

		if (url.pathname === '/' || url.pathname === '/health') {
			const hasCookies = Boolean(statSyncSafe(COOKIES));
			res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
			res.end(`call-jockey app-only\nplaying: ${player.current?.label ?? '-'}\nqueue: ${player.queue.length}\ncookies: ${hasCookies ? 'yes' : 'no'}\nlisteners: ${radio.clients.size}\nencoded: ${radio.stats.encoded} bytes\nsource: ${radio.stats.source} bytes\nerrors: ${radio.stats.errors.join(' | ') || '-'}\n`);
			return;
		}
		res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
		res.end('not found');
	} catch (error) {
		log.error('[app] request failed:', error?.message ?? error);
		if (!res.headersSent) {
			res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'server' }));
		}
	}
});

function statSyncSafe(file) {
	try {
		readFileSync(file);
		return true;
	} catch {
		return false;
	}
}

server.listen(PORT, () => {
	log.info(`[app] app-only on ${PORT}; state ${STATE_DIR}; token ${TOKEN ? 'set' : 'missing'}`);
	if (!TOKEN) log.warn('[app] CHAT_TOKEN is empty, so every api call is refused');
});
