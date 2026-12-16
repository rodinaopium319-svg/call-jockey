import { createServer } from 'node:http';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import makeWASocket, { Browsers, DisconnectReason, downloadMediaMessage, getInteractiveResponse, useMultiFileAuthState } from 'baileys';
import { createCallManager } from 'baileys-voip';
import { callJid, config, jidFor, numberFromJid } from './config.js';
import { log } from './logger.js';
import { TrackQueue, normalizeArabic } from './queue.js';
import { helpText, parseCommand, parseSpokenCommand, runCommand } from './commands.js';
import { DJ } from './dj.js';
import { logMemory, startMemoryLog } from './memory.js';
import { Permissions } from './perms.js';
import { Playlists } from './playlists.js';
import { createBridge } from './bridge.js';
import { GroupSettings } from './groupSettings.js';
import { imageToSticker, videoSound, videoToSticker, firstFrame } from './stickers.js';
import { menuTop, menuRows, menuButtons, sectionBody, sectionButtons, sectionFromReply, sectionRows, sectionText, commandFromAction } from './menu.js';
import { downloadTiktok, tiktokUrlIn } from './tiktok.js';
import { runHeavy } from './heavy.js';
import { MAX_AUDIO_BYTES, downloadAudio } from './yt.js';
import { ytCheckState } from './ytCheck.js';
import { searchCheck } from './yt.js';
import { PendingWhisper, buildWhisperProto, quotedFrom, whisperFailureReason, whisperMessageId, whisperText } from './whisper.js';
import { isAdminIn, isGroupJid, isOwnerId, isPromoted, mayAnswerCall, senderJids } from './access.js';


/**
 * Temporary: takes the cookies file his own account exported, once, then closes for good.
 *
 * The cookies are a long-lived secret, so they never travel through a chat: he opens this link on his
 * own device, picks the file, and it goes straight to the volume. Nothing of its content is logged.
 */
const COOKIES_UPLOAD_PATH = '/upload-cookies';
const COOKIES_UPLOAD_TOKEN = '0be3b92e1d6e7b6d47088408d613560e';
const COOKIES_UPLOAD_UNTIL = Date.now() + 6 * 60 * 60_000;
const COOKIES_FILE_PATH = process.env.YTDLP_COOKIES || '/data/cookies.txt';
/** Temporary: runs five real songs through the same path «يوت» uses. */
const YT_CHECK_PATH = '/__check_yt/f1d803c9b5715e9b9755f3a59b8abede';
const GROUP_CHECK_PATH = '/__check_group/9c1f4b7a2d8e6305b4f1c7a9e2d8b603';
const SEARCH_CHECK_PATH = '/__check_search/4f2b7c1d9a3e5068c7b2d41f8e9a3605';
const CLEAR_PERMS_PATH = '/__clear_perms/8d3a6f0b25c94e1783a5d6c2b40e97f1';
let cookiesUploaded = false;

const UPLOAD_PAGE = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>كوكيز يوتيوب للبوت</title>
<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;line-height:1.7}
button{padding:.7rem 1.4rem;font-size:1rem;margin-top:.6rem}
textarea{width:100%;height:10rem;font-family:monospace;font-size:12px}
pre{background:#f4f4f4;padding:.8rem;white-space:pre-wrap;word-break:break-all}
h2{font-size:1.05rem;margin-top:2rem}</style>
<h1>كوكيز يوتيوب للبوت</h1>
<h2>الطريقة الأولى: اختار الملف</h2>
<input type="file" id="f" accept=".txt,text/plain"><button id="go">ارفع الملف</button>
<h2>الطريقة الثانية: الصق النص</h2>
<p style="margin:.2rem 0 .6rem">لو الإضافة نسخت الكود كنص، الصقه هنا بالكامل.</p>
<textarea id="t" placeholder="# Netscape HTTP Cookie File"></textarea>
<button id="save">حفظ النص</button>
<pre id="out"></pre>
<script>
const out = document.getElementById('out');
async function send(text) {
  out.textContent = 'ببعت...';
  try {
    const response = await fetch(location.pathname, { method: 'POST', body: text, headers: { 'content-type': 'text/plain' } });
    out.textContent = JSON.stringify(await response.json(), null, 2);
  } catch (error) { out.textContent = 'فشل: ' + error; }
}
document.getElementById('go').onclick = async () => {
  const file = document.getElementById('f').files[0];
  if (!file) { out.textContent = 'اختار الملف الأول.'; return; }
  await send(await file.text());
};
document.getElementById('save').onclick = async () => {
  const text = document.getElementById('t').value;
  if (!text.trim()) { out.textContent = 'الصق النص الأول.'; return; }
  await send(text);
};
</script></html>`;

/** Reads a request body, capped so a stray upload cannot fill memory. */
function readBody(req, limit = 4 * 1024 * 1024) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error('too big'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

/** Ids of the replies we sent, so our own text is never read back as a command. */
const sentIds = new Set();
const rememberSent = (id) => {
	if (!id) return;
	sentIds.add(id);
	if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
};

let session = null;
/** The pairing QR currently offered by WhatsApp, for the small status page. */
let currentQr = null;
/** Kept outside start() so a reconnect never asks WhatsApp for a second pairing code. */
let pairingRequested = false;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractText(message) {
	if (!message) return '';
	return message.conversation
		|| message.extendedTextMessage?.text
		|| message.imageMessage?.caption
		|| message.videoMessage?.caption
		|| '';
}

/** The whisper that is waiting for its text, sent privately. */
const pendingWhisper = new PendingWhisper({
	onExpire: (entry) => {
		void sendDm('الهمسة اتلغت، عدّت خمس دقايق.', entry.dmJid);
	},
});

/** Promotions, per group, kept on the volume. */
const perms = new Permissions(config.permsFile);
const playlists = new Playlists(process.env.PLAYLISTS_FILE || path.join(path.dirname(config.permsFile), 'playlists.json'));
/** The chat app talks to the bot through this; off unless BRIDGE_TOKEN and APP_URL are set. */
const bridge = createBridge({
	log,
	token: String(process.env.BRIDGE_TOKEN || ''),
	appUrl: String(process.env.APP_URL || ''),
	filesDir: path.join(path.dirname(config.permsFile), 'bridge-files'),
});

/** Switches he turns on per group, also kept on the volume. */
const groupSettings = new GroupSettings(config.groupSettingsFile);

/** True while a call is up, so the memory samples know when a call's cost is being measured. */
let callMemoryOn = false;

/**
 * Samples memory every thirty seconds, and marks the samples that belong to a call.
 *
 * The question is how much one live call costs, so the same number is logged before a call starts,
 * while it runs, and once after it ends. Nothing is estimated: these are the process's own numbers.
 */
function startCallMemoryWatch(intervalMs = Number(process.env.CALL_MEMORY_MS || 30_000)) {
	const timer = setInterval(() => {
		const inCall = Boolean(session?.dj?.targetJid);
		if (inCall && !callMemoryOn) {
			callMemoryOn = true;
			logMemory(`call-start ${childrenSummary()}`);
		} else if (inCall) {
			logMemory(`call ${childrenSummary()}`);
		} else if (callMemoryOn) {
			callMemoryOn = false;
			logMemory(`call-end ${childrenSummary()}`);
		}
	}, intervalMs);
	timer.unref();
	return timer;
}

/**
 * What this process's children are holding, in one line.
 *
 * The audio is decoded by ffmpeg processes, so their memory is not in this process's own RSS: a call
 * costs a little here and a child's worth outside it. Reading /proc is the only way to see both.
 */
function childrenSummary() {
	try {
		let total = 0;
		let count = 0;
		for (const entry of readdirSync('/proc')) {
			if (!/^\d+$/.test(entry)) continue;
			let status = '';
			try {
				status = readFileSync(`/proc/${entry}/status`, 'utf8');
			} catch {
				continue;
			}
			const parent = /PPid:\s+(\d+)/.exec(status)?.[1];
			if (Number(parent) !== process.pid) continue;
			total += Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1] ?? 0);
			count += 1;
		}
		return `| children ${Math.round(total / 1024)} MB (${count})`;
	} catch (error) {
		return `| children unreadable: ${error?.message ?? error}`;
	}
}

/** The sweep running right now, so «إلغاء» can stop it from a separate message. */
let sweepRun = null;

/** The chat the last command came from, so a stream that fails mid-call can report there. */
let lastChatJid = null;
/** Waiting for him to name the playlist he just saved: { chatJid, name, at }. */
let pendingListName = null;

/** The jid the owner's own chat uses right now: the one form that is known to have his device. */
let ownerCallPeer = null;

/** The owner's LID (WhatsApp's privacy id for the same person), learned at connect time. */
let ownerLid = null;

/** Where the learned owner LID is kept, next to the session, so a restart does not forget it. */
const OWNER_LID_FILE = path.join(path.dirname(config.authDir), 'owner-lid.json');

/** Reads the owner LID saved by an earlier run. */
async function loadOwnerLid() {
	try {
		const data = JSON.parse(await readFile(OWNER_LID_FILE, 'utf8'));
		const lid = String(data?.lid ?? '').trim();
		if (!lid) return;
		ownerLid = lid;
		const digits = numberFromJid(lid);
		if (digits) {
			// The id he was actually seen on wins over anything left in the environment: OWNER_LIDS and
			// TARGET_LID go stale the moment he changes his number, and dialling a stale id fails with
			// "No callable devices for the peer".
			config.ownerLids = [digits, ...config.ownerLids.filter((id) => id !== digits)];
			config.targetLid = digits;
		}
		log.info(`[cmd] owner LID from the volume: ${lid}`);
	} catch (error) {
		if (error?.code !== 'ENOENT') log.warn(`[cmd] could not read ${OWNER_LID_FILE}: ${error?.message ?? error}`);
	}
}

/** Keeps the owner LID for the next restart. */
async function saveOwnerLid(lid) {
	if (!lid) return;
	try {
		await mkdir(path.dirname(OWNER_LID_FILE), { recursive: true });
		await writeFile(OWNER_LID_FILE, `${JSON.stringify({ lid, at: new Date().toISOString() }, null, 2)}\n`, 'utf8');
	} catch (error) {
		log.warn(`[cmd] could not save the owner LID: ${error?.message ?? error}`);
	}
}

async function pnForLid(lid) {
	try {
		return await session?.sock?.signalRepository?.lidMapping?.getPNForLID(lid);
	} catch (error) {
		log.warn(`[cmd] could not resolve ${lid} to a phone number: ${error?.message ?? error}`);
		return null;
	}
}

/** Ask WhatsApp which LID belongs to the owner's phone number, so LID-addressed chats match. */
async function resolveOwnerLid(sock) {
	if (!config.ownerNumber) return;
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		try {
			const lid = await sock.signalRepository?.lidMapping?.getLIDForPN(jidFor(config.ownerNumber));
			if (lid) {
				ownerLid = lid;
				log.info(`[cmd] owner ${config.ownerNumber} is ${lid}`);
				await saveOwnerLid(lid);
				return;
			}
			log.warn(`[cmd] WhatsApp did not return an owner LID (attempt ${attempt} of 3)`);
		} catch (error) {
			log.warn(`[cmd] owner LID lookup failed: ${error?.message ?? error}`);
		}
		await delay(10_000);
	}
	log.warn('[cmd] no owner LID from WhatsApp; set OWNER_LID if his chat is addressed by LID');
}

/** True when this message is the owner's own, in any chat. */
function isOwnerChat(message) {
	if (message?.key?.fromMe) return true;
	return senderJids(message).some((jid) => isOwnerId(jid, ownerLid));
}

/**
 * Who may command the bot.
 *
 * The owner, everywhere. In a group, also the people he promoted in that group, and the group's own
 * admins when ADMINS_CAN_COMMAND is on. Everyone else is ignored without a reply.
 */
async function isAllowed(message) {
	if (message.key.fromMe) return true;
	const jids = senderJids(message);
	if (jids.some((jid) => isOwnerId(jid, ownerLid))) return true;
	if (!config.ownerNumber) return false;

	for (const jid of jids) {
		if (!String(jid).endsWith('@lid')) continue;
		if (ownerLid && jid === ownerLid) return true;
		if (config.ownerLids.includes(numberFromJid(jid))) {
			ownerLid = jid;
			return true;
		}
		const pn = await pnForLid(jid);
		if (pn && config.ownerNumbers.includes(numberFromJid(pn))) {
			ownerLid = jid;
			const learned = numberFromJid(jid);
			if (learned) {
				config.ownerLids = [learned, ...config.ownerLids.filter((id) => id !== learned)];
				config.targetLid = learned;
			}
			log.info(`[cmd] owner LID learned from a message: ${jid}`);
			void saveOwnerLid(jid);
			return true;
		}
	}

	const groupJid = message.key.remoteJid;
	if (!String(groupJid ?? '').endsWith('@g.us')) return false;

	if (isPromoted(perms, groupJid, jids)) return true;
	if (config.adminsCanCommand && (await isGroupAdmin(groupJid, jids))) {
		log.info(`[cmd] allowing a group admin in ${groupJid}`);
		return true;
	}
	return false;
}

const groupCache = new Map();

/** The last group call notice per group, so a command can join the room instead of ringing it. */
const groupNotices = new Map();
const NOTICE_TTL_MS = 30 * 60_000;

/** Group metadata, cached for a minute so a burst of commands does not refetch it. */
async function groupInfo(groupJid) {
	const hit = groupCache.get(groupJid);
	if (hit && Date.now() - hit.at < 60_000) return hit.meta;
	const meta = await session?.sock?.groupMetadata(groupJid).catch((error) => {
		log.warn(`[group] could not read ${groupJid}: ${error?.message ?? error}`);
		return null;
	});
	if (meta) groupCache.set(groupJid, { at: Date.now(), meta });
	return meta;
}

/** True when one of these jids belongs to a group admin. */
async function isGroupAdmin(groupJid, jids) {
	const meta = await groupInfo(groupJid);
	return isAdminIn(meta?.participants, jids);
}

/** Every id worth storing for a mentioned person: their LID and their phone number, when known. */
async function resolveIds(target) {
	const ids = new Set();
	const jid = String(target ?? '').includes('@') ? String(target) : jidFor(target);
	const digits = numberFromJid(jid);
	if (digits) ids.add(digits);
	try {
		if (jid.endsWith('@lid')) {
			const pn = await session?.sock?.signalRepository?.lidMapping?.getPNForLID(jid);
			if (pn) ids.add(numberFromJid(pn));
		} else {
			const lid = await session?.sock?.signalRepository?.lidMapping?.getLIDForPN(jid);
			if (lid) ids.add(numberFromJid(lid));
		}
	} catch {
		// Resolution is best effort: the id he mentioned is enough on its own.
	}
	return [...ids].filter(Boolean);
}

/** Names WhatsApp sends carry invisible padding; a name of only padding is no name at all. */
const INVISIBLE_CHARS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function cleanName(value) {
	return String(value ?? '').replace(INVISIBLE_CHARS, '').trim();
}

/** The name a group gives someone, by any of the ids he is known as there. */
function participantName(meta, ids) {
	for (const participant of meta?.participants ?? []) {
		const id = numberFromJid(participant?.id ?? '');
		const lid = numberFromJid(participant?.lid ?? '');
		if (!id && !lid) continue;
		if (!ids.includes(id) && !ids.includes(lid)) continue;
		const name = cleanName(participant?.name) || cleanName(participant?.notify) || cleanName(participant?.verifiedName);
		if (name) return name;
	}
	return '';
}

/**
 * The name to put on a whisper, taken from the person who sent the command.
 *
 * The name he goes by in that group is the right one, so it comes first, then the name his own phone
 * sends, then whatever the bot has saved for him, and only then his number. A bare LID number is not
 * a name: it is long, it means nothing to the person reading the whisper, and it never gets used
 * while a phone number can be found instead.
 */
async function senderNameFor({ message, senderIds, chatJid }) {
	const jids = senderJids(message);
	const ids = senderIds?.length ? senderIds : jids.map((jid) => numberFromJid(jid)).filter(Boolean);
	const meta = chatJid ? await groupInfo(chatJid) : null;
	const fromGroup = participantName(meta, ids);
	if (fromGroup) return fromGroup;

	const push = cleanName(message?.pushName);
	if (push) return push;

	const contacts = session?.sock?.store?.contacts ?? {};
	for (const jid of jids) {
		const contact = contacts[jid];
		const name = cleanName(contact?.name) || cleanName(contact?.notify) || cleanName(contact?.verifiedName);
		if (name) return name;
	}

	for (const jid of jids) {
		if (!String(jid).endsWith('@lid')) continue;
		const number = numberFromJid(await pnForLid(jid) ?? '');
		if (number) return number;
	}

	const phone = jids.filter((jid) => !String(jid).endsWith('@lid')).map((jid) => numberFromJid(jid)).find(Boolean);
	return phone || ids[0] || 'حد';
}

/**
 * Every jid the sender of this message appears as, and the one to write to him privately.
 *
 * The same person is a LID in a group and a phone number elsewhere, so a whisper filed under one
 * has to be found under the other. A private chat's own jid is the safest way to reach him.
 */
function whisperKeysFor(message) {
	const jids = senderJids(message);
	const keys = [...new Set([...jids, message?.key?.remoteJid].filter(Boolean))];
	const dmJid = jids.find((jid) => String(jid).endsWith('@lid'))
		?? message?.key?.remoteJid
		?? jids[0]
		?? null;
	return { keys, dmJid };
}

/** The little film that rides with the menu, shipped inside the image. */
const MENU_VIDEO = path.join(config.mediaDir, 'menu.mp4');

/** The line above the command list: short, and it sounds like him. */
/** Which section each person opened, so a bare number means something. Expires on its own. */
const menuOpen = new Map();
const MENU_TTL_MS = 30 * 60_000;
const menuKey = (chatJid, senderIds) => `${chatJid}|${senderIds?.[0] ?? ''}`;

/** The shape that WhatsApp actually accepted last time, so the next menu goes straight to it. */
let menuShape = null;

function rememberMenu(key) {
	menuOpen.set(key, Date.now());
	if (menuOpen.size > 500) menuOpen.delete(menuOpen.values().next().value);
}

function menuIsOpen(key) {
	const at = menuOpen.get(key);
	if (!at) return false;
	if (Date.now() - at > MENU_TTL_MS) {
		menuOpen.delete(key);
		return false;
	}
	return true;
}

/**
 * Sends one screen, trying the three shapes in the order WhatsApp is likely to take them.
 *
 * The shape that worked last time is tried first, so after the first menu every screen goes out the
 * same way. A refusal is logged with WhatsApp's own words and the next shape is tried.
 */
async function sendShaped({ chatJid, message, video, body, footer, rows, buttons, plain }) {
	if (!session?.sock) return false;
	const attempts = [
		['interactive', () => ({
			interactive: {
				...(video ? { header: { title: 'عبودي', video } } : {}),
				body,
				footer,
				nativeFlow: { buttons: [{ type: 'single_select', title: 'اختار', sections: [{ title: 'عبودي', rows }] }] },
			},
		})],
		['replyButtons', () => ({
			replyButtons: { ...(video ? { header: { video } } : {}), body, footer, buttons },
		})],
		['caption', () => (video ? { video, gifPlayback: true, caption: plain ?? body } : { text: plain ?? body })],
		// Last resort: the same screen with no media at all, so a clip that will not upload never
		// costs him the menu itself.
		['noMedia', () => ({
			interactive: {
				body,
				footer,
				nativeFlow: { buttons: [{ type: 'single_select', title: 'اختار', sections: [{ title: 'عبودي', rows }] }] },
			},
		})],
		['plainText', () => ({ text: plain ?? body })],
	];
	const names = attempts.map(([name]) => name);
	const order = menuShape ? [menuShape, ...names.filter((name) => name !== menuShape)] : names;
	for (const name of order) {
		const build = attempts.find(([label]) => label === name)?.[1];
		if (!build) continue;
		try {
			const sent = await session.sock.sendMessage(chatJid, build(), { quoted: message });
			rememberSent(sent?.key?.id);
			if (menuShape !== name) log.info(`[menu] WhatsApp accepted the "${name}" shape`);
			menuShape = name;
			log.info(`[menu] sent a screen as ${name} to ${chatJid}`);
			return true;
		} catch (error) {
			log.warn(`[menu] WhatsApp refused the "${name}" shape: ${error?.message ?? error}`);
		}
	}
	return false;
}

/** The menu: his clip, his name, and the sections as buttons, in one message. */
async function runMenuCommand({ chatJid, message, senderIds }) {
	const startedAt = Date.now();
	rememberMenu(menuKey(chatJid, senderIds));
	// In a private chat WhatsApp accepts the interactive shape and then shows nothing, so there the
	// menu goes out as text that always renders, with the clip as its own message beside it.
	if (!String(chatJid ?? '').endsWith('@g.us')) {
		await replyIn(chatJid, message, menuTop());
		if (session?.sock) {
			try {
				const sent = await session.sock.sendMessage(chatJid, { video: { url: MENU_VIDEO }, gifPlayback: true, caption: 'عبودي' }, { quoted: message });
				rememberSent(sent?.key?.id);
				log.info(`[menu] sent the clip on its own in the private chat ${chatJid}`);
			} catch (error) {
				log.warn(`[menu] the clip did not go out in ${chatJid}: ${error?.message ?? error}`);
			}
		}
		log.info(`[menu] the menu took ${Date.now() - startedAt} ms to go out (private chat, as text)`);
		return;
	}
	const sent = await sendShaped({
		chatJid,
		message,
		video: { url: MENU_VIDEO },
		body: menuTop(),
		footer: 'عبودي · اختار رقم',
		rows: menuRows(),
		buttons: menuButtons(),
		plain: menuTop(),
	});
	log.info(`[menu] the menu took ${Date.now() - startedAt} ms to go out`);
	if (!sent) await replyIn(chatJid, message, 'مقدرتش أبعت المنيو دلوقتي، جرب تاني.');
}

/** The line the bot answers with when one of his own people says «بوت». */
const BOT_SIGNATURE = 'مزاجك على إيدي، قولي عايز إيه';

/**
 * Answers «بوت» with his line, for the owner and the people he promoted, and nobody else.
 *
 * The word has to stand on its own, so a song name that happens to contain it is not answered.
 */
async function maybeBotGreeting({ message, chatJid, text }) {
	const words = normalizeArabic(String(text ?? '')).split(/\s+/).filter(Boolean);
	if (!words.includes('بوت')) return false;
	if (message.key.fromMe) return false;
	if (!(await isAllowed(message))) return false;
	const inGroup = String(chatJid ?? '').endsWith('@g.us');
	const ids = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean);
	const owner = ids.some((id) => config.ownerLids.includes(id) || config.ownerNumbers.includes(id));
	const promoted = inGroup && ids.some((id) => perms.has(chatJid, id));
	if (!owner && !promoted) return false;
	log.info(`[bot] answered «بوت» from ${ids[0] ?? '?'} in ${inGroup ? chatJid : 'direct'}`);
	await replyIn(chatJid, message, BOT_SIGNATURE);
	return true;
}

/** Opens the section someone asked for, by number or by pressing a button. */
async function openMenuSection({ chatJid, message, section }) {
	// Same reason as the menu itself: a private chat gets the section as text, which always shows.
	if (!String(chatJid ?? '').endsWith('@g.us')) {
		await replyIn(chatJid, message, sectionText(section));
		log.info(`[menu] opened section ${section} as text in the private chat ${chatJid}`);
		return;
	}
	const rows = sectionRows(section);
	if (rows.length > 0) {
		const sent = await sendShaped({
			chatJid,
			message,
			body: sectionBody(section),
			footer: 'عبودي',
			rows,
			buttons: sectionButtons(section),
			plain: sectionText(section),
		});
		if (sent) {
			log.info(`[menu] opened section ${section} in ${chatJid}`);
			return;
		}
	}
	await replyIn(chatJid, message, sectionText(section));
	log.info(`[menu] opened section ${section} as text in ${chatJid}`);
}

/** Runs a command that came from a button, through the same path a typed command takes. */
async function runMenuAction({ chatJid, message, command }) {
	log.info(`[menu] button ran "${command}" in ${chatJid}`);
	await handleMessage({ ...message, message: { conversation: command } });
}

/**
 * A bare number, or a pressed button, while the menu is open.
 *
 * Returns true when it handled the message, so a number never falls through to the command parser.
 */
async function maybeMenuReply({ message, chatJid, text, senderIds }) {
	const key = menuKey(chatJid, senderIds);
	const response = getInteractiveResponse(message.message);
	if (response) {
		if (!(await isAllowed(message))) return true;
		rememberMenu(key);
		// Whatever the press was, it must end in a screen: an id the bot cannot read falls back to the
		// whole menu instead of dying quietly on the way.
		try {
			const action = commandFromAction(response.id);
			if (action) {
				await runMenuAction({ chatJid, message, command: action });
				return true;
			}
			const section = sectionFromReply(response.id);
			if (section) {
				if (section === '0') await runMenuCommand({ chatJid, message, senderIds });
				else await openMenuSection({ chatJid, message, section });
				return true;
			}
		} catch (error) {
			log.warn(`[menu] the press "${response.id}" did not open anything: ${error?.message ?? error}`);
		}
		await runMenuCommand({ chatJid, message, senderIds });
		return true;
	}
	const pressed = String(text ?? '').trim();
	if (!/^[0-6]$/.test(pressed) || !menuIsOpen(key)) return false;
	if (!(await isAllowed(message))) return true;
	rememberMenu(key);
	// Zero always brings the whole menu back, clip and all, not a text copy of it.
	if (pressed === '0') await runMenuCommand({ chatJid, message, senderIds });
	else await openMenuSection({ chatJid, message, section: pressed });
	return true;
}

/**
 * Answers a photo or a video with a sticker made from it.
 *
 * Only people who may command the bot get an answer, so a stranger posting a picture in a group is
 * not served, and the bot's own messages are never read back.
 */
async function stickerFrom({ chatJid, source, kind, replyTo }) {
	try {
		const media = await downloadMediaMessage(source, 'buffer', {}, {
			logger: log,
			reuploadRequest: session.sock.updateMediaMessage,
		});
		// No EXIF is written into the file: the hand-built block made WhatsApp refuse the sticker
		// ("failed to display the pack"), and a working sticker matters far more than a pack name.
		let sticker = kind === 'image' ? await imageToSticker(media) : await videoToSticker(media);
		if (!sticker && kind === 'video') {
			// A clip that will not fit even at the smallest size still becomes a sticker: its first
			// frame, held still. Something he can use beats a message that never arrives.
			log.info('[sticker] the moving sticker would not fit, making a still one from the first frame');
			const frame = await firstFrame(media);
			sticker = frame ? await imageToSticker(frame) : null;
		}
		if (!sticker) {
			// Never silence: if nothing could be made, he is told why.
			log.warn('[sticker] could not make a sticker from that file');
			await replyIn(chatJid, replyTo, 'الفيديو ده تقيل، مقدرتش أطلع منه استيكر. جرب حاجة أقصر من ٦ ثواني.');
			return false;
		}
		// A moving sticker carries the video's own sound when it has one, which is what WhatsApp
		// shows with the speaker icon on a sound sticker.
		const sound = kind === 'image' ? null : await videoSound(media);
		let sent = null;
		try {
			sent = await session.sock.sendMessage(chatJid, sound ? { sticker, sound } : { sticker }, { quoted: replyTo });
		} catch (error) {
			// A sound WhatsApp will not take must never cost him the sticker itself.
			log.warn(`[sticker] WhatsApp refused the sticker with its sound, sending it silent: ${error?.message ?? error}`);
			sent = await session.sock.sendMessage(chatJid, { sticker }, { quoted: replyTo });
		}
		rememberSent(sent?.key?.id);
		log.info(`[sticker] sent a ${kind === 'image' ? 'still' : 'moving'} sticker (${Math.round(sticker.length / 1024)} KB${sound ? `, sound ${Math.round(sound.length / 1024)} KB` : ', silent'}) to ${chatJid}`);
	} catch (error) {
		log.warn(`[sticker] failed: ${error?.message ?? error}`);
		await replyIn(chatJid, replyTo, `مقدرتش أطلع الاستيكر: ${error?.message ?? 'حصلت مشكلة'}`);
	}
	return true;
}

/** Gives up on a conversion that takes too long, and says so, instead of going quiet. */
async function withTimeout(work, chatJid, message, ms = 75_000) {
	let timer = null;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve('timeout'), ms);
	});
	const result = await Promise.race([work.then(() => 'done'), timeout]);
	clearTimeout(timer);
	if (result === 'timeout') {
		log.warn(`[sticker] conversion took longer than ${Math.round(ms / 1000)}s and was given up on`);
		await replyIn(chatJid, message, 'الفيديو ده تقيل عليّا، جرب حاجة أقصر من ٦ ثواني.');
	}
}

/** The media inside a message: an image, a video, or nothing. */
function mediaIn(message) {
	const image = message?.imageMessage;
	const video = message?.videoMessage;
	if (image) return { kind: 'image', media: image };
	if (video) return { kind: 'video', media: video };
	return null;
}

/** Answers a photo or a video with a sticker made from it, as it arrives. */
async function maybeSendSticker({ message, chatJid }) {
	const found = mediaIn(message.message);
	if (!found) return false;
	if (message.key.fromMe) return false;
	if (!(await isAllowed(message))) return false;
	const size = Number(found.media?.fileLength ?? 0);
	if (size > 24 * 1024 * 1024) {
		log.info(`[sticker] ignoring a ${Math.round(size / 1024 / 1024)} MB file, too big to convert here`);
		return false;
	}
	// The conversion waits in the heavy line, so the heart and the next command do not wait for it.
	void runHeavy('sticker', () => stickerFrom({ chatJid, source: message, kind: found.kind, replyTo: message }), { timeoutMs: 90_000 })
		.catch((error) => log.warn(`[sticker] failed: ${error?.message ?? error}`));
	return true;
}

/**
 * «استيكر» as a reply: the sticker is made from the media he replied to, not from a new upload.
 *
 * Without a reply it falls back to the media in the command message itself, and if there is none it
 * says what to do instead of sending nothing.
 */
async function runStickerCommand({ chatJid, message }) {
	const quoted = quotedFrom(message.message);
	const quotedMedia = quoted ? mediaIn(quoted.message) : null;
	// A video takes a few seconds to cut and encode; say so instead of leaving him waiting.
	if (quotedMedia?.kind === 'video') await replyIn(chatJid, message, 'بستنى شوية، بجهز الاستيكر...');
	if (quotedMedia) {
		const source = {
			key: {
				remoteJid: chatJid,
				id: quoted.stanzaId,
				participant: quoted.participant,
				fromMe: false,
			},
			message: quoted.message,
		};
		log.info(`[sticker] using the ${quotedMedia.kind} he replied to`);
		await withTimeout(stickerFrom({ chatJid, source, kind: quotedMedia.kind, replyTo: message }), chatJid, message);
		return;
	}
	const own = mediaIn(message.message);
	if (own) {
		await stickerFrom({ chatJid, source: message, kind: own.kind, replyTo: message });
		return;
	}
	await replyIn(chatJid, message, 'اعمل رد على صورة أو فيديو واكتب «استيكر»، أو ابعت الصورة على طول وأنا أحوّلها.');
}

/** WhatsApp takes video up to about 16 MB; anything bigger goes as a file instead. */
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;

/**
 * Sends a TikTok video back into the chat as a file.
 *
 * A link in a message is enough; «تيك توك <لينك>» does the same thing on purpose. The video goes as
 * a playable video message with its own sound, and as a document when it is too big for that.
 */
async function sendTiktok({ chatJid, message, url }) {
	if (!session?.sock || !url) return false;
	await replyIn(chatJid, message, 'بجيب الفيديو...');
	try {
		const file = await downloadTiktok(url);
		const buffer = await readFile(file.path);
		await file.cleanup();
		const caption = file.title ? file.title.slice(0, 120) : '';
		const content = buffer.length <= MAX_VIDEO_BYTES
			? { video: buffer, caption, mimetype: 'video/mp4' }
			: { document: buffer, mimetype: 'video/mp4', fileName: 'tiktok.mp4', caption };
		const sent = await session.sock.sendMessage(chatJid, content, { quoted: message });
		rememberSent(sent?.key?.id);
		log.info(`[tiktok] sent ${Math.round(buffer.length / 1024)} KB as ${buffer.length <= MAX_VIDEO_BYTES ? 'video' : 'document'} in ${chatJid}`);
		return true;
	} catch (error) {
		log.warn(`[tiktok] failed for ${url}: ${error?.message ?? error}`);
		await replyIn(chatJid, message, error?.message ?? 'مقدرتش أنزّل الفيديو ده.');
		return true;
	}
}

/** A quick heart on the command itself, so he can see it landed. Never blocks the command. */
async function reactReceived(chatJid, message) {
	try {
		await session?.sock?.sendMessage(chatJid, { react: { text: '♥', key: message.key } });
	} catch (error) {
		log.warn(`[react] could not react in ${chatJid}: ${error?.message ?? error}`);
	}
}

/** Sends a short line in the chat, as a reply to the command when we have one. */
async function replyIn(chatJid, message, text) {
	if (!session?.sock || !text) return;
	try {
		const sent = await session.sock.sendMessage(chatJid, { text }, message ? { quoted: message } : {});
		rememberSent(sent?.key?.id);
	} catch (error) {
		log.warn(`[cmd] could not reply in ${chatJid}: ${error?.message ?? error}`);
	}
}

/** Every group the bot is in, with its metadata, kept for a few minutes. */
let allGroupsCache = { at: 0, data: {} };

async function allGroups() {
	if (Date.now() - allGroupsCache.at < 5 * 60_000 && Object.keys(allGroupsCache.data).length > 0) return allGroupsCache.data;
	try {
		const data = await session?.sock?.groupFetchAllParticipating?.();
		if (data && Object.keys(data).length > 0) allGroupsCache = { at: Date.now(), data };
	} catch (error) {
		log.warn(`[groups] could not list the bot's groups: ${error?.message ?? error}`);
	}
	return allGroupsCache.data;
}

const groupTitle = (meta, jid) => cleanName(meta?.subject) || String(jid ?? '');

/** A person as one line: the name we have for him, then his number. */
function personLine(participant) {
	const number = numberFromJid(participant?.phoneNumber ?? participant?.id ?? participant?.lid ?? '');
	const name = cleanName(participant?.name) || cleanName(participant?.notify) || cleanName(participant?.verifiedName);
	if (name && number) return `${name} +${number}`;
	return name || (number ? `+${number}` : '؟');
}

/** A person's name in this group, for the short replies about permissions. */
async function nameInGroup(chatJid, target) {
	const ids = [target, ...(await resolveIds(target))].map((jid) => numberFromJid(jid ?? '')).filter(Boolean);
	const meta = await groupInfo(chatJid);
	const found = (meta?.participants ?? []).find((participant) => {
		const numbers = [participant?.id, participant?.lid, participant?.phoneNumber].map((jid) => numberFromJid(jid ?? '')).filter(Boolean);
		return numbers.some((number) => ids.includes(number));
	});
	return found ? personLine(found) : 'الشخص ده';
}

/** The bot's own numbers, so it never lists or demotes itself. */
function botIds() {
	return [session?.sock?.user?.lid, session?.sock?.user?.id]
		.filter(Boolean)
		.map((jid) => numberFromJid(jid))
		.filter(Boolean);
}

/** The owner's numbers, so his own admin role is never touched. */
function ownerIds() {
	return [...config.ownerNumbers, ...config.ownerLids].filter(Boolean);
}

/** Every mention on a message, whatever kind of message carried it. */
function mentionedJids(message) {
	for (const value of Object.values(message?.message ?? {})) {
		const mentioned = value?.contextInfo?.mentionedJid;
		if (Array.isArray(mentioned) && mentioned.length > 0) return mentioned;
	}
	return [];
}

/** The ids of whoever sent this message, as plain digits. */
function senderIds(message) {
	return senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean);
}

/** Does this participant answer to what he typed: a number, or part of a name? */
function matchesPerson(participant, target) {
	const wanted = String(target ?? '').trim();
	if (!wanted) return false;
	const numbers = [participant?.id, participant?.lid, participant?.phoneNumber].map((jid) => numberFromJid(jid ?? '')).filter(Boolean);
	if (/^[0-9]{6,}$/.test(wanted)) return numbers.some((number) => number.endsWith(wanted) || wanted.endsWith(number));
	const needle = normalizeArabic(wanted);
	const names = [participant?.name, participant?.notify, participant?.verifiedName].map((value) => normalizeArabic(cleanName(value))).filter(Boolean);
	return names.some((name) => name.includes(needle));
}

/** The person a group admin command is about: whoever he replied to, then whoever he mentioned. */
function targetFor({ message, command }) {
	const quoted = quotedFrom(message.message);
	if (quoted?.participant) return quoted.participant;
	const mentioned = mentionedJids(message)[0];
	if (mentioned) return mentioned;
	const number = (command.args ?? []).map((arg) => arg.replace(/[^0-9]/g, '')).find((value) => value.length >= 6);
	return number ? jidFor(number) : null;
}

/** True when the target of an admin command is the person who typed it. */
function targetsSelf(message, target) {
	const targetId = numberFromJid(target);
	return Boolean(targetId) && senderIds(message).includes(targetId);
}

/** True when the bot is an admin in this group right now. */
async function botIsAdmin(chatJid) {
	const mine = [session?.sock?.user?.lid, session?.sock?.user?.id]
		.filter(Boolean)
		.map((jid) => numberFromJid(jid))
		.filter(Boolean);
	if (mine.length === 0) return false;
	const meta = await groupInfo(chatJid);
	return (meta?.participants ?? []).some((participant) => {
		const ids = [numberFromJid(participant?.id ?? ''), numberFromJid(participant?.lid ?? '')].filter(Boolean);
		return ids.some((id) => mine.includes(id)) && (participant.admin === 'admin' || participant.admin === 'superadmin');
	});
}

/** The name to show for someone in a group: the name he goes by there, or his number. */
async function displayNameIn(chatJid, jid) {
	const meta = await groupInfo(chatJid);
	return participantName(meta, [numberFromJid(jid)]) || numberFromJid(jid) || String(jid ?? '');
}

/** Why WhatsApp refused, in one short line. */
function adminProblem(error) {
	const code = String(error?.data ?? error?.output?.statusCode ?? '');
	if (code === '401' || code === '403') return 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.';
	if (code === '404') return 'الشخص ده مش في الجروب.';
	return 'حصلت مشكلة، جرب تاني.';
}

/** طرد: removes the person he replied to. */
async function runKickCommand({ chatJid, message, command }) {
	const target = targetFor({ message, command });
	if (!target) return replyIn(chatJid, message, 'اعمل رد على رسالة الشخص اللي عايز تطرده، أو اعمل منشن له.');
	if (targetsSelf(message, target)) return replyIn(chatJid, message, 'مش هطرد نفسك. اعمل رد على رسالة حد تاني أو منشن له.');
	if (ownerIds().includes(numberFromJid(target))) return replyIn(chatJid, message, 'ده رقمك إنت، مش هطرده.');
	if (!(await botIsAdmin(chatJid))) return replyIn(chatJid, message, 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.');
	const name = await displayNameIn(chatJid, target);
	try {
		const [result] = await session.sock.groupParticipantsUpdate(chatJid, [target], 'remove');
		if (result?.status && result.status !== '200') {
			log.warn(`[admin] remove ${target} in ${chatJid} refused with ${result.status}`);
			return replyIn(chatJid, message, `مقدرتش أطرده: ${adminProblem({ data: result.status })}`);
		}
		const kept = new Set([numberFromJid(target)].filter(Boolean));
		const pn = await pnForLid(target);
		if (numberFromJid(pn ?? '')) kept.add(numberFromJid(pn));
		await groupSettings.addKicked(chatJid, [...kept]);
		log.info(`[admin] removed ${target} from ${chatJid}`);
		return replyIn(chatJid, message, `تم طرد ${name}، ومش هقبله هنا تاني لو رجع.`);
	} catch (error) {
		log.warn(`[admin] could not remove ${target} from ${chatJid}: ${error?.message ?? error}`);
		return replyIn(chatJid, message, `مقدرتش أطرده: ${adminProblem(error)}`);
	}
}

/** رفع ادمن / تنزيل ادمن: WhatsApp's own group admin role. */
async function runAdminRoleCommand({ chatJid, message, command }) {
	const target = targetFor({ message, command });
	if (!target) return replyIn(chatJid, message, 'اعمل رد على رسالة الشخص، أو اعمل منشن له.');
	if (targetsSelf(message, target)) return replyIn(chatJid, message, 'دي صلاحيتك إنت، مفيش تغيير فيها. حدد شخص تاني.');
	if (!(await botIsAdmin(chatJid))) return replyIn(chatJid, message, 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.');
	const action = command.name === 'adminUp' ? 'promote' : 'demote';
	const name = await displayNameIn(chatJid, target);
	try {
		const [result] = await session.sock.groupParticipantsUpdate(chatJid, [target], action);
		if (result?.status && result.status !== '200') {
			log.warn(`[admin] ${action} ${target} in ${chatJid} refused with ${result.status}`);
			return replyIn(chatJid, message, `مقدرتش: ${adminProblem({ data: result.status })}`);
		}
		log.info(`[admin] ${action} ${target} in ${chatJid}`);
		return replyIn(chatJid, message, action === 'promote' ? `تم: ${name} بقى ادمن.` : `تم: ${name} مبقاش ادمن.`);
	} catch (error) {
		log.warn(`[admin] could not ${action} ${target} in ${chatJid}: ${error?.message ?? error}`);
		return replyIn(chatJid, message, `مقدرتش: ${adminProblem(error)}`);
	}
}

/** اقفل الجروب / افتح الجروب: WhatsApp's admins-only setting, the whole group at once. */
async function runGroupSettingCommand({ chatJid, message, command }) {
	if (!(await botIsAdmin(chatJid))) return replyIn(chatJid, message, 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.');
	const close = command.name === 'groupClose';
	try {
		await session.sock.groupSettingUpdate(chatJid, close ? 'announcement' : 'not_announcement');
		log.info(`[admin] ${close ? 'closed' : 'opened'} ${chatJid}`);
		return replyIn(chatJid, message, close ? 'قفلت الجروب: الادمنز بس اللي يكتبوا.' : 'فتحت الجروب: الكل يقدر يكتب.');
	} catch (error) {
		log.warn(`[admin] could not ${close ? 'close' : 'open'} ${chatJid}: ${error?.message ?? error}`);
		return replyIn(chatJid, message, `مقدرتش: ${adminProblem(error)}`);
	}
}

/** Removes someone the owner kicked before, quietly, whenever he turns up again. */
async function removeAgain(chatJid, participant) {
	if (!participant) return false;
	if (!(await botIsAdmin(chatJid))) {
		log.warn(`[admin] could not remove ${participant} again from ${chatJid}: not an admin`);
		return false;
	}
	try {
		const [result] = await session.sock.groupParticipantsUpdate(chatJid, [participant], 'remove');
		const status = result?.status ?? '200';
		if (status === '200') log.info(`[admin] removed ${participant} again in ${chatJid}: he was kicked before`);
		else log.warn(`[admin] removing ${participant} again in ${chatJid} refused with ${status}`);
		return status === '200';
	} catch (error) {
		log.warn(`[admin] could not remove ${participant} again from ${chatJid}: ${error?.message ?? error}`);
		return false;
	}
}

/** True when this message comes from someone the bot already removed from this group. */
async function enforceKicked({ message, chatJid }) {
	const ids = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean);
	if (!ids.some((id) => groupSettings.isKicked(chatJid, id))) return false;
	await removeAgain(chatJid, message.key.participant ?? jidFor(ids[0]));
	return true;
}

/** مسح المطرودين: forgets the kicked list for this group, so they are allowed back. */
async function runClearKickedCommand({ chatJid, message }) {
	if (!(await botIsAdmin(chatJid))) return replyIn(chatJid, message, 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.');
	const cleared = await groupSettings.clearKicked(chatJid);
	return replyIn(chatJid, message, cleared === 0
		? 'مفيش مطرودين متسجلين هنا أصلاً.'
		: `مسحت ${cleared} من المطرودين هنا، بقوا يقدروا يرجعوا.`);
}

/** «تنزيل جميع الادمن»: every admin in this group except the bot and the owner, one report per person. */
async function runDemoteAllCommand({ chatJid, message }) {
	if (!(await botIsAdmin(chatJid))) return replyIn(chatJid, message, 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.');
	const meta = await groupInfo(chatJid);
	const mine = botIds();
	const owners = ownerIds();
	const targets = (meta?.participants ?? []).filter((participant) => {
		if (participant?.admin !== 'admin' && participant?.admin !== 'superadmin') return false;
		const numbers = [participant?.id, participant?.lid, participant?.phoneNumber].map((jid) => numberFromJid(jid ?? '')).filter(Boolean);
		if (numbers.some((number) => mine.includes(number) || owners.includes(number))) return false;
		return true;
	});
	if (targets.length === 0) return replyIn(chatJid, message, 'مفيش ادمنز في الجروب غيري أنا وانت.');

	const lines = [];
	for (const participant of targets) {
		const line = personLine(participant);
		if (participant.admin === 'superadmin') {
			lines.push(`${line}: صاحب الجروب، مش بينفع أنزّله`);
			continue;
		}
		try {
			const [result] = await session.sock.groupParticipantsUpdate(chatJid, [participant.id], 'demote');
			const status = result?.status ?? '200';
			if (status === '200') {
				lines.push(`${line}: تم`);
				log.info(`[admin] demoted ${participant.id} in ${chatJid}`);
			} else {
				lines.push(`${line}: فشل (${status})`);
				log.warn(`[admin] demoting ${participant.id} in ${chatJid} refused with ${status}`);
			}
		} catch (error) {
			lines.push(`${line}: فشل`);
			log.warn(`[admin] could not demote ${participant.id} in ${chatJid}: ${error?.message ?? error}`);
		}
	}
	return replyIn(chatJid, message, `نزّلت الادمنز:\n${lines.join('\n')}`);
}

/**
 * «صفي»: empties the group, leaving the bot alone in it.
 *
 * Admins lose admin first, then everyone else is removed, in small batches with a short pause so
 * WhatsApp does not read the burst as spam. Whatever fails is tried once more, and the owner gets one
 * line with the counts — nothing about this command is ever written into the group.
 */
async function runSweepCommand({ chatJid, message }) {
	const startedAt = Date.now();
	if (!(await botIsAdmin(chatJid))) return replyIn(chatJid, message, 'مش ادمن في الجروب، لازم ترفعني ادمن الأول.');
	const meta = await groupInfo(chatJid);
	const mine = botIds();
	const owners = ownerIds();
	const askers = senderIds(message);
	const keep = (participant) => {
		const numbers = [participant?.id, participant?.lid, participant?.phoneNumber].map((jid) => numberFromJid(jid ?? '')).filter(Boolean);
		return numbers.some((number) => mine.includes(number) || owners.includes(number) || askers.includes(number));
	};
	const targets = (meta?.participants ?? []).filter((participant) => !keep(participant));
	log.info(`[sweep] ${chatJid}: WhatsApp returned ${meta?.participants?.length ?? 0} participant(s), keeping ${(meta?.participants?.length ?? 0) - targets.length}, removing ${targets.length}`);
	if (targets.length === 0) return replyIn(chatJid, message, 'الجروب فاضي أصلاً، مفيش حد أشيله.');
	// Admins first: they lose admin, they leave, and only then do the ordinary members go.
	const admins = targets.filter((participant) => participant.admin === 'admin' || participant.admin === 'superadmin');
	const others = targets.filter((participant) => !participant.admin);

	const BATCH = Number(process.env.SWEEP_BATCH || 25);
	let pause = Number(process.env.SWEEP_PAUSE_MS || 1500);
	const tooFast = /rate|429|too many|flood|slow/i;
	const run = { chatJid, cancelled: false, demoted: 0, removed: 0, failed: 0, total: targets.length };
	sweepRun = run;
	let lastProgressAt = Date.now();

	const batch = (list, size) => {
		const chunks = [];
		for (let index = 0; index < list.length; index += size) chunks.push(list.slice(index, index + size));
		return chunks;
	};

	const step = async (ids, action) => {
		for (const chunk of batch(ids, BATCH)) {
			if (run.cancelled) return;
			let results = null;
			for (let attempt = 1; attempt <= 2 && results === null; attempt += 1) {
				try {
					results = await session.sock.groupParticipantsUpdate(chatJid, chunk, action);
				} catch (error) {
					const text = String(error?.message ?? error);
					if (attempt === 1 && tooFast.test(text)) {
						pause = Math.min(pause * 2, 8000);
						log.warn(`[sweep] WhatsApp asked to slow down, waiting ${pause} ms before trying again: ${text}`);
						await delay(pause);
						continue;
					}
					run.failed += chunk.length;
					log.warn(`[sweep] ${action} batch of ${chunk.length} failed in ${chatJid}: ${text}`);
					results = [];
				}
			}
			for (const result of results ?? []) {
				if ((result?.status ?? '200') !== '200') run.failed += 1;
				else if (action === 'demote') run.demoted += 1;
				else run.removed += 1;
			}
			if (results !== null) pause = Math.max(1200, pause - 150);
			// A short update on a long sweep, so nobody is left guessing while it works.
			if (run.total >= 20 && Date.now() - lastProgressAt > 3000) {
				lastProgressAt = Date.now();
				const done = run.demoted + run.removed;
				await replyIn(chatJid, message, `اتصفى ${done}، فاضل ${Math.max(0, run.total - done - run.failed)}`);
			}
			await delay(pause);
		}
	};

	try {
		await step(admins.map((participant) => participant.id), 'demote');
		await step(admins.map((participant) => participant.id), 'remove');
		await step(others.map((participant) => participant.id), 'remove');
		// Whatever failed gets one more attempt, since most failures are a transient refusal.
		if (!run.cancelled && run.failed > 0) {
			const retry = targets.map((participant) => participant.id);
			const before = run.failed;
			run.failed = 0;
			await step(retry, 'remove');
			if (run.failed > before) run.failed = before;
		}
	} finally {
		const done = run.demoted + run.removed;
		const left = Math.max(0, run.total - done - run.failed);
		log.info(`[sweep] demoted ${run.demoted}, removed ${run.removed}, failed ${run.failed}, left ${left} in ${chatJid} in ${Date.now() - startedAt} ms${run.cancelled ? ' (stopped)' : ''}`);
		sweepRun = null;
		await replyIn(chatJid, message, run.cancelled
			? `وقفت. طردت ${run.removed} ونزّلت ${run.demoted}، وفاضل ${left}.`
			: `اتصفى ${done}، فاضل ${left}، فشل ${run.failed}.`);
	}
}

/** «قائمة المشرفين»: the group's invite link and its people, sent to him privately. */
async function runAdminListCommand({ chatJid, message, inGroup, args }) {
	const groups = await allGroups();
	const hint = normalizeArabic((args ?? []).join(' ').trim());
	let jids = Object.keys(groups);
	if (inGroup) jids = [chatJid];
	else if (hint) {
		const matches = jids.filter((jid) => normalizeArabic(groupTitle(groups[jid], jid)).includes(hint));
		if (matches.length === 0) return replyIn(chatJid, message, `مش لاقي جروب باسم "${(args ?? []).join(' ')}".`);
		jids = matches;
	}
	if (jids.length === 0) return replyIn(chatJid, message, 'البوت مش في أي جروب.');

	const mine = botIds();
	const blocks = [];
	for (const jid of jids) {
		const meta = groups[jid] ?? (await groupInfo(jid));
		const code = await session.sock.groupInviteCode(jid).catch((error) => {
			log.warn(`[admin] could not get an invite link for ${jid}: ${error?.message ?? error}`);
			return '';
		});
		const invite = code ? `https://chat.whatsapp.com/${code}` : 'مفيش لينك (مش ادمن أو الجروب مقفول)';
		const admins = (meta?.participants ?? [])
			.filter((participant) => participant?.admin === 'admin' || participant?.admin === 'superadmin')
			.filter((participant) => !mine.includes(numberFromJid(participant?.id ?? participant?.lid ?? '')))
			.map((participant) => `• ${personLine(participant)}`);
		const promoted = perms.list(jid).map((id) => `• +${id}`);
		blocks.push([
			`*${groupTitle(meta, jid)}*`,
			invite,
			'ادمنز الجروب:',
			...(admins.length ? admins : ['• مفيش']),
			'رفعتهم انت للبوت:',
			...(promoted.length ? promoted : ['• مفيش']),
		].join('\n'));
	}

	await sendDm(blocks.join('\n\n'));
	log.info(`[admin] sent the admin list for ${jids.length} group(s) to the owner`);
	return replyIn(chatJid, message, inGroup ? 'بعتلك قائمة المشرفين واللينك في الخاص.' : 'القائمة في الخاص فوق.');
}

/**
 * Works out which group a command sent privately is about.
 *
 * He is not necessarily in the group himself, so the bot looks through the groups it is in. One match
 * acts straight away; several ask him which, in one line; none is reported as not found.
 */
async function resolveGroupForPerson({ target, groupHint }) {
	const groups = await allGroups();
	const hint = normalizeArabic(groupHint ?? '');
	const found = [];
	for (const [jid, meta] of Object.entries(groups)) {
		if (hint && !normalizeArabic(groupTitle(meta, jid)).includes(hint)) continue;
		const participant = (meta?.participants ?? []).find((person) => matchesPerson(person, target));
		if (participant) found.push({ jid, meta, participant });
	}
	return found;
}

/** «تنزيل ادمن <رقم أو اسم>» from a private chat: the group comes from the bot's own memberships. */
async function runAdminRoleFromDm({ chatJid, message, command, action }) {
	const words = command.args ?? [];
	const inIndex = words.findIndex((word) => normalizeArabic(word) === 'في');
	const targetWords = inIndex === -1 ? words : words.slice(0, inIndex);
	const groupHint = inIndex === -1 ? '' : words.slice(inIndex + 1).join(' ').trim();
	const target = targetWords.join(' ').trim();
	if (!target) return replyIn(chatJid, message, 'اكتب الرقم أو الاسم بعد الأمر، مثال: تنزيل ادمن 201234567890');

	const found = await resolveGroupForPerson({ target, groupHint });
	if (found.length === 0) return replyIn(chatJid, message, `مش لاقي "${target}" في جروبات البوت${groupHint ? ` جوه "${groupHint}"` : ''}.`);
	if (found.length > 1) {
		const names = found.map((hit) => groupTitle(hit.meta, hit.jid)).join(' · ');
		return replyIn(chatJid, message, `هو في أكتر من جروب: ${names}. اكتب الأمر تاني وزوّد «في» واسم الجروب.`);
	}

	const hit = found[0];
	if (!(await botIsAdmin(hit.jid))) return replyIn(chatJid, message, `مش ادمن في "${groupTitle(hit.meta, hit.jid)}"، لازم ترفعني ادمن الأول.`);
	try {
		const [result] = await session.sock.groupParticipantsUpdate(hit.jid, [hit.participant.id], action);
		const status = result?.status ?? '200';
		if (status !== '200') {
			log.warn(`[admin] ${action} ${hit.participant.id} in ${hit.jid} refused with ${status}`);
			return replyIn(chatJid, message, `مقدرتش: ${adminProblem({ data: status })}`);
		}
		log.info(`[admin] ${action} ${hit.participant.id} in ${hit.jid} from a private chat`);
		return replyIn(chatJid, message, action === 'promote'
			? `تم: ${personLine(hit.participant)} بقى ادمن في "${groupTitle(hit.meta, hit.jid)}".`
			: `تم: ${personLine(hit.participant)} مبقاش ادمن في "${groupTitle(hit.meta, hit.jid)}".`);
	} catch (error) {
		log.warn(`[admin] could not ${action} ${hit.participant.id} in ${hit.jid}: ${error?.message ?? error}`);
		return replyIn(chatJid, message, `مقدرتش: ${adminProblem(error)}`);
	}
}

/** منع روابط / شغل روابط. */
async function runLinksCommand({ chatJid, message, command }) {
	const on = command.name === 'linksOn';
	const changed = await groupSettings.setLinksBlocked(chatJid, on);
	if (!changed) return replyIn(chatJid, message, on ? 'مانع الروابط شغال هنا خلاص.' : 'مانع الروابط مقفول هنا خلاص.');
	return replyIn(chatJid, message, on
		? 'منعت الروابط هنا: أي رسالة فيها لينك همسحها.'
		: 'شغلت الروابط هنا من تاني.');
}

/** Turns the contact-card blocker on or off in this group, the same way links are handled. */
async function runContactsCommand({ chatJid, message, command }) {
	const on = command.name === 'contactsOn';
	const changed = await groupSettings.setContactsBlocked(chatJid, on);
	if (!changed) return replyIn(chatJid, message, on ? 'مانع جهات الاتصال شغال هنا خلاص.' : 'مانع جهات الاتصال مقفول هنا خلاص.');
	return replyIn(chatJid, message, on
		? 'منعت كروت جهات الاتصال هنا: أي كارت هيتمسح.'
		: 'شغلت كروت جهات الاتصال هنا من تاني.');
}

/** Everywhere a message can carry a link. */
const LINK_PATTERN = /(https?:\/\/|www\.|wa\.me\/|chat\.whatsapp\.com\/|whatsapp\.com\/channel\/)/i;

function messageTexts(message) {
	const m = message?.message ?? {};
	return [
		m.conversation,
		m.extendedTextMessage?.text,
		m.imageMessage?.caption,
		m.videoMessage?.caption,
		m.documentMessage?.caption,
		m.documentMessage?.fileName,
		m.extendedTextMessage?.contextInfo?.matchedText,
	].filter((value) => typeof value === 'string' && value.length > 0);
}

/**
 * Deletes a member's message that carries a link, when the owner turned the blocker on in this group.
 *
 * WhatsApp has no way to hold a message back before delivery, so this is deletion, not prevention:
 * the message lands, then goes, leaving "this message was deleted". His own messages and commands
 * that need a link (يوت <لينك>) are left alone. Returns true when a message was deleted.
 */
async function enforceLinksBlocker({ message, chatJid, text }) {
	if (!groupSettings.linksBlocked(chatJid)) return false;
	if (message.key.fromMe || isOwnerChat(message)) return false;
	if (parseSpokenCommand(text) || parseCommand(text, config.prefix)) return false;
	// A TikTok link from someone allowed to use the bot is a download request, not spam.
	if (tiktokUrlIn(text) && (await isAllowed(message))) return false;
	const invite = Boolean(message?.message?.groupInviteMessage);
	if (!invite && !messageTexts(message).some((value) => LINK_PATTERN.test(value))) return false;
	const sender = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean)[0] ?? '?';
	try {
		await session.sock.sendMessage(chatJid, { delete: message.key });
		log.info(`[links] deleted a link message from ${sender} in ${chatJid}`);
	} catch (error) {
		log.warn(`[links] could not delete a link message from ${sender} in ${chatJid}: ${error?.message ?? error}`);
	}
	return true;
}

/**
 * Deletes a contact card posted in a group where contact cards are blocked.
 *
 * The same shape as the links blocker: the switch is per group, the owner and the people he promoted
 * are left alone, and the card is removed with a short warning instead of the message disappearing
 * with no explanation.
 */
async function enforceContactsBlocker({ message, chatJid, text }) {
	if (!groupSettings.contactsBlocked(chatJid)) return false;
	if (message.key.fromMe || isOwnerChat(message)) return false;
	if (parseSpokenCommand(text) || parseCommand(text, config.prefix)) return false;
	const card = Boolean(message?.message?.contactMessage || message?.message?.contactsArrayMessage);
	if (!card) return false;
	const sender = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean)[0] ?? '?';
	try {
		await session.sock.sendMessage(chatJid, { delete: message.key });
		log.info(`[contacts] deleted a contact card from ${sender} in ${chatJid}`);
	} catch (error) {
		log.warn(`[contacts] could not delete a contact card from ${sender} in ${chatJid}: ${error?.message ?? error}`);
	}
	await replyIn(chatJid, message, 'ممنوع تبعت كارت جهة اتصال هنا.');
	return true;
}

/** A command typed in the app runs here as if it came from the owner's own chat. */
async function deliverAppCommand(text) {
	const jid = ownerCallPeer || callJid();
	await handleMessage({
		key: { remoteJid: jid, fromMe: false, id: `APP-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, participant: jid },
		message: { conversation: text },
		pushName: 'App',
		messageTimestamp: Math.floor(Date.now() / 1000),
	});
}

async function handleMessage(message) {
	if (!message?.message || !message.key) return;
	if (sentIds.has(message.key.id)) return;
	const chatJid = message.key.remoteJid;
	const inGroup = String(chatJid ?? '').endsWith('@g.us');
	const text = extractText(message.message);
	// Declared before anything reads it: the TikTok branch below logs the sender, and reading it
	// earlier than its declaration threw "Cannot access 'sender' before initialization".
	const sender = senderJids(message).map((jid) => numberFromJid(jid)).join('/');
	if (inGroup && (await enforceKicked({ message, chatJid }))) return;
	if (inGroup && (await enforceLinksBlocker({ message, chatJid, text }))) return;
	if (inGroup && (await enforceContactsBlocker({ message, chatJid, text }))) return;
	if (!inGroup) {
		const { keys } = whisperKeysFor(message);
		if (keys.some((key) => pendingWhisper.peek(key)) && (await consumePendingWhisper({ text, message }))) return;
	}
	if (await maybeBotGreeting({ message, chatJid, text })) return;
	if (await maybeMenuReply({ message, chatJid, text, senderIds: senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean) })) return;
	if (inGroup || !String(chatJid ?? '').endsWith('@g.us')) {
		const link = tiktokUrlIn(text);
		if (link && !message.key.fromMe && (await isAllowed(message))) {
			log.info(`[tiktok] link from ${sender} in ${inGroup ? chatJid : 'direct'}`);
			void reactReceived(chatJid, message);
			void runHeavy('tiktok', () => sendTiktok({ chatJid, message, url: link }), { timeoutMs: 120_000 })
				.catch((error) => log.warn(`[tiktok] failed: ${error?.message ?? error}`));
			return;
		}
	}
	// He was asked what to call the playlist he just saved: the next line he writes in that chat is
	// the name. Anything that looks like a command means he moved on, and the default name stays.
	if (pendingListName && pendingListName.chatJid === chatJid && String(text ?? '').trim()) {
		const typed = String(text).trim();
		const pending = pendingListName;
		pendingListName = null;
		const movedOn = parseSpokenCommand(typed) || parseCommand(typed, config.prefix);
		const expired = Date.now() - pending.at > 10 * 60_000;
		if (!movedOn && !expired && isOwnerChat(message) && typed.length <= 60 && !typed.includes('\n')) {
			const entry = await playlists.rename(pending.name, typed);
			log.info(`[playlists] named «${pending.name}» as «${typed}»`);
			await replyIn(chatJid, message, entry ? `تم، البلاي ليست بقت «${entry.name}».` : 'مش لاقي البلاي ليست اللي بنسميه.');
			return;
		}
	}
	// The menu answers to the word wherever it appears, whatever characters the keyboard produced.
	const command = parseSpokenCommand(text)
		?? parseCommand(text, config.prefix)
		?? (normalizeArabic(text).includes('منيو') ? { name: 'menu', args: [], query: '' } : null);
	if (!command) {
		// Says exactly what arrived, so a word the bot did not recognise can be seen instead of guessed at.
		if (String(text ?? '').trim()) log.info(`[cmd] no command in "${String(text).trim().slice(0, 60)}" from ${sender} in ${inGroup ? chatJid : 'direct'}`);
		return;
	}
	if (!(await isAllowed(message))) {
		log.info(`[cmd] ignoring "${command.name}" from ${sender || chatJid} in ${inGroup ? chatJid : 'direct'}`);
		return;
	}
	if (!inGroup && !isOwnerChat(message)) {
		// A promoted person's private chat with the bot carries the whisper text and nothing else.
		log.info(`[cmd] ignoring "${command.name}" from ${sender} in a private chat: only whisper text is taken there`);
		return;
	}
	if (await maybeSendSticker({ message, chatJid })) return;
	if (!session?.dj) {
		log.warn('[cmd] command before the WhatsApp session was ready');
		return;
	}
	lastChatJid = chatJid;
	// «إلغاء» stops a sweep that is running, from its own message: the sweep itself is not holding the
	// command path, so this is read while it works.
	if (command.name === 'cancel') {
		const owner = message.key.fromMe || senderJids(message).some((jid) => isOwnerId(jid, ownerLid));
		const senderIds = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean);
		const granted = inGroup && senderIds.some((id) => groupSettings.isSweepAllowed(chatJid, id));
		if (!owner && !granted) return;
		if (!sweepRun || sweepRun.chatJid !== chatJid) {
			await replyIn(chatJid, message, 'مفيش تصفية شغالة.');
			return;
		}
		sweepRun.cancelled = true;
		log.info(`[sweep] the owner stopped the sweep in ${chatJid}`);
		return;
	}
	// «تفعيل صلاحيات الهكر» / «إلغاء صلاحيات الهكر»: the owner lends the sweep to one person in this
	// group, or takes it back from everyone. Group-scoped, and listed nowhere.
	if (command.name === 'hackGrant' || command.name === 'hackRevoke') {
		const owner = message.key.fromMe || senderJids(message).some((jid) => isOwnerId(jid, ownerLid));
		if (!owner) return;
		if (!inGroup) {
			await replyIn(chatJid, message, 'الأمر ده جوه الجروب بس.');
			return;
		}
		const mentioned = message.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
		const quoted = quotedFrom(message.message);
		const target = mentioned[0] ?? quoted?.participant ?? null;
		if (command.name === 'hackGrant') {
			if (!target) {
				await replyIn(chatJid, message, 'اعمل منشن للشخص أو رد على رسالته مع الأمر.');
				return;
			}
			const added = await groupSettings.addSweepAllowed(chatJid, await resolveIds(target));
			const who = await nameInGroup(chatJid, target);
			await replyIn(chatJid, message, added.length > 0 ? `اتفعّلت لـ${who}.` : `${who} مفعّل له خلاص.`);
			return;
		}
		const ids = target ? await resolveIds(target) : [];
		const who = target ? await nameInGroup(chatJid, target) : null;
		const removed = await groupSettings.removeSweepAllowed(chatJid, ids);
		await replyIn(chatJid, message, removed > 0
			? (who ? `اتشالت من ${who}.` : `اتشالت من الكل (${removed}).`)
			: (who ? `${who} مكنش مفعّل له.` : 'مفيش حد متفعّل عشان أشيله.'));
		return;
	}
	// «صفي» clears a group out. It belongs to the owner alone and is listed nowhere: no menu row, no
	// help line, no reply to anyone else, and nothing about it in a public message.
	if (command.name === 'sweep') {
		const owner = message.key.fromMe || senderJids(message).some((jid) => isOwnerId(jid, ownerLid));
		const senderIds = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean);
		const granted = inGroup && senderIds.some((id) => groupSettings.isSweepAllowed(chatJid, id));
		if (!owner && !granted) return;
		if (!inGroup) {
			await replyIn(chatJid, message, 'الأمر ده جوه الجروب بس.');
			return;
		}
		void reactReceived(chatJid, message);
		log.info(`[sweep] the owner cleared ${chatJid}`);
		void runSweepCommand({ chatJid, message }).catch((error) => log.warn(`[sweep] failed: ${error?.message ?? error}`));
		return;
	}
	void reactReceived(chatJid, message);
	const shownQuery = command.query ? ` ${String(command.query).replace(/\s+/g, ' ').slice(0, 90)}${command.list ? ` (list of ${command.list.length})` : ''}` : '';
	log.info(`[cmd] ${command.name}${shownQuery} from ${sender || 'owner'} in ${inGroup ? chatJid : 'direct'}`);
	const context = {
		isOwner: message.key.fromMe || senderJids(message).some((jid) => isOwnerId(jid, ownerLid)),
		groupJid: inGroup ? chatJid : null,
		mentions: message.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [],
		perms,
		resolveIds,
		target: inGroup ? { jid: chatJid, kind: 'group' } : { jid: ownerCallPeer ?? callJid(), kind: 'direct' },
		// Only the owner is ever rung by the bot on its own: a song from him in a private chat may
		// start the call, nobody else's may.
		ownerDirect: !inGroup && (message.key.fromMe || senderJids(message).some((jid) => isOwnerId(jid, ownerLid))),
	};
	// Every private message from him says which peer to dial: that is the form of his id that WhatsApp
	// actually has a device for. The configured ids are only a fallback.
	if (!inGroup && context.isOwner && chatJid) {
		const key = message.key ?? {};
		log.info(`[dm] remoteJid=${key.remoteJid ?? '-'} remoteJidAlt=${key.remoteJidAlt ?? '-'} senderPn=${key.senderPn ?? '-'} participant=${key.participant ?? '-'} participantAlt=${key.participantAlt ?? '-'}`);
		if (ownerCallPeer !== chatJid) log.info(`[call] the owner's chat is ${chatJid}: that is the peer to ring`);
		ownerCallPeer = chatJid;
		context.target = { jid: chatJid, kind: 'direct' };
	}
	// The bot's own moderators are the owner's business alone: who is on that list, and who joins it.
	// A promoted person runs everything else in his own group, WhatsApp admin or not.
	if (!context.isOwner && (command.name === 'promote' || command.name === 'demote' || command.name === 'adminList')) {
		log.info(`[cmd] ignoring "${command.name}" from ${sender}: the owner's own tools`);
		await replyIn(chatJid, message, 'الأمر ده لصاحب البوت بس.');
		return;
	}
	const ownerOnly = new Set(['adminList']);
	const groupAdminCommands = new Set(['kick', 'adminUp', 'adminDown', 'groupClose', 'groupOpen', 'linksOn', 'linksOff', 'contactsOn', 'contactsOff', 'clearKicked', 'demoteAll', 'adminList']);
	if (groupAdminCommands.has(command.name)) {
		if (ownerOnly.has(command.name) && !context.isOwner) {
			log.info(`[cmd] ignoring "${command.name}" from ${sender}: the owner's own tools`);
			await replyIn(chatJid, message, 'الأمر ده لصاحب البوت بس.');
			return;
		}
		// He is not necessarily in the groups the bot is in, so these three work privately too.
		const fromPrivate = !inGroup && ['adminUp', 'adminDown', 'adminList'].includes(command.name);
		if (!inGroup && !fromPrivate) {
			await replyIn(chatJid, message, 'الأمر ده جوه الجروب بس.');
			return;
		}
		if (fromPrivate && command.name === 'adminList') {
			await runAdminListCommand({ chatJid, message, inGroup, args: command.args });
			return;
		}
		if (fromPrivate) {
			await runAdminRoleFromDm({ chatJid, message, command, action: command.name === 'adminUp' ? 'promote' : 'demote' });
			return;
		}
		if (command.name === 'demoteAll') await runDemoteAllCommand({ chatJid, message });
		else if (command.name === 'adminList') await runAdminListCommand({ chatJid, message, inGroup, args: command.args });
		if (command.name === 'kick') await runKickCommand({ chatJid, message, command });
		else if (command.name === 'adminUp' || command.name === 'adminDown') await runAdminRoleCommand({ chatJid, message, command });
		else if (command.name === 'groupClose' || command.name === 'groupOpen') await runGroupSettingCommand({ chatJid, message, command });
		else if (command.name === 'clearKicked') await runClearKickedCommand({ chatJid, message });
		else if (command.name === 'contactsOn' || command.name === 'contactsOff') await runContactsCommand({ chatJid, message, command });
		else await runLinksCommand({ chatJid, message, command });
		return;
	}
	if (command.name === 'tiktok') {
		const url = tiktokUrlIn(command.query) ?? tiktokUrlIn(text);
		if (!url) {
			await replyIn(chatJid, message, 'ابعت لينك تيك توك مع الأمر.');
			return;
		}
		void runHeavy('tiktok', () => sendTiktok({ chatJid, message, url }), { timeoutMs: 120_000 })
			.catch((error) => log.warn(`[tiktok] failed: ${error?.message ?? error}`));
		return;
	}
	if (command.name === 'sticker') {
		void runHeavy('sticker', () => runStickerCommand({ chatJid, message }), { timeoutMs: 90_000 })
			.catch((error) => log.warn(`[sticker] failed: ${error?.message ?? error}`));
		return;
	}
	if (command.name === 'menu') {
		await runMenuCommand({ chatJid, message, senderIds: senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean) });
		return;
	}
	if (command.name === 'send') {
		if (command.list?.length > 1) {
			// «يوت» ووراها لستة مرقّمة: كل سطر ملف صوت لوحده، بنفس الترتيب اللي كتبه.
			void runHeavy('yt-list', () => runSendListCommand({ chatJid, songs: command.list }), { timeoutMs: 150_000 + command.list.length * 150_000 })
				.catch((error) => log.warn(`[send] list failed: ${error?.message ?? error}`));
			return;
		}
		void runHeavy('yt', () => runSendCommand({ chatJid, query: command.query }), { timeoutMs: 150_000 })
			.catch((error) => log.warn(`[send] failed: ${error?.message ?? error}`));
		return;
	}
	if (command.name === 'whisper') {
		const senderIds = senderJids(message).map((jid) => numberFromJid(jid)).filter(Boolean);
		const { keys: senderKeys, dmJid } = whisperKeysFor(message);
		await runWhisperCommand({
			chatJid,
			text: command.query,
			quoted: quotedFrom(message.message),
			senderName: await senderNameFor({ message, senderIds, chatJid }),
			senderIds,
			senderKeys,
			dmJid,
		});
		return;
	}
	if (command.name === 'link') {
		await runLinkCommand({ chatJid, command });
		return;
	}
	if (inGroup && (command.name === 'play' || command.name === 'yt')) {
		// A group call that is already open can be joined, and so can the link this chat already has.
		const live = session?.dj?.hasLiveCall?.() ?? false;
		if (!live) {
			const joined = await rejoinCall(chatJid);
			if (!joined) log.info('[call] no open group call and no link to go back to');
		}
	}
	const reply = await runCommand({
		command,
		dj: session.dj,
		mediaDir: config.mediaDir,
		prefix: config.prefix,
		playlists,
		context: {
			...context,
			askListName: (name) => {
				pendingListName = { chatJid, name, at: Date.now() };
			},
		},
	});
	if (!config.replyInChat || !reply) return;
	const sent = await session.sock.sendMessage(message.key.remoteJid, { text: reply }, { quoted: message });
	rememberSent(sent?.key?.id);
}

/**
 * Tries to enter a group call that is already running (WhatsApp's joinable voice chat).
 *
 * `baileys-voip` has no documented call for joining a room. Its only group entry points are placing
 * a ringing group call, which WhatsApp refuses on this account with error 427, and answering a
 * retained group invitation. A voice chat only sends an `offer_notice`, which the engine never
 * registers as an offer, so `accept(callId)` answers "no pending offer". What is left is an offer
 * bound to the group with an empty ring list: joining without ringing anyone.
 */
/**
 * Tries to enter a group call that is already running, by sending a group-bound offer that rings
 * nobody.
 *
 * The group jid has to come from the chat the command was typed in: a group call notice carries the
 * creator's id in `from`, never the group, and passing that to the engine fails with
 * "group-bound call requires a valid group JID".
 */
async function joinOpenGroupCall(groupJid) {
	if (!isGroupJid(groupJid)) {
		log.warn(`[call] not a group jid, will not try to join it: ${groupJid}`);
		return null;
	}
	if (session?.dj?.answered && session.dj.targetJid === groupJid) return session.dj.call;
	if (typeof session?.calls?.placeGroupCall !== 'function') {
		log.warn('[call] this baileys-voip build cannot join a group call');
		return null;
	}
	log.info(`[call] trying to join the open group call in ${groupJid} without ringing anyone`);
	try {
		const call = await session.calls.placeGroupCall([], { group: groupJid });
		session.dj?.adopt(call, { kind: 'group', jid: groupJid });
						logMemory('call-start');
		log.info(`[call] joined the open group call in ${groupJid}`);
		return call;
	} catch (error) {
		log.warn(`[call] could not join the open group call in ${groupJid}: ${error?.message ?? error}`);
		return null;
	}
}

/**
 * Gets back into the call this chat already has, after a restart or a dropped call object: first the
 * open group call, then the last link the bot itself posted here.
 */
async function rejoinCall(chatJid) {
	if (!isGroupJid(chatJid)) return null;
	const joined = await joinOpenGroupCall(chatJid);
	if (joined) return joined;
	const last = lastLinks.get(chatJid);
	if (!last || Date.now() - last.at > 6 * 60 * 60_000) return null;
	if (typeof session?.calls?.joinCallLink !== 'function') return null;
	try {
		const call = await session.calls.joinCallLink(last.url);
		session.dj?.adopt(call, { kind: 'group', jid: chatJid });
		log.info(`[call] went back into the link it made earlier in ${chatJid}`);
		return call;
	} catch (error) {
		log.warn(`[call] could not go back into the old link: ${error?.message ?? error}`);
		return null;
	}
}

/**
 * Starts a call link, posts it in the chat, and joins it.
 *
 * This is the documented group path: WhatsApp refuses a group offer from this account (error 427)
 * and never registers a voice-chat notice as an offer, but a call link works and anyone who taps it
 * joins the same call.
 */
const lastLinks = new Map();

/**
 * A private chat gets a ring, not a link: the owner asked for a call with the bot, and a link in a
 * one-to-one chat is a detour. The bot only rings when he asks, never on its own.
 */
/** Dials once, and once more a moment later: a call that just ended leaves the peer briefly busy. */
async function placeWithRetry(manager, peer) {
	try {
		return await manager.place(peer);
	} catch (error) {
		if (!/no callable devices/i.test(String(error?.message ?? error))) throw error;
		log.info(`[call] ${peer} had no callable device just now, trying again in a moment`);
		await delay(1500);
		return manager.place(peer);
	}
}

async function ringOwner({ chatJid }) {
	const manager = session?.calls;
	if (!manager?.place) {
		log.warn('[call] this build cannot ring anyone');
		await session?.sock?.sendMessage(chatJid, { text: 'مش قادر أرن دلوقتي.' }).catch(() => {});
		return;
	}
	// The peer of this very chat is the one to dial: whatever form WhatsApp used for it is the form
	// that has a device registered. The configured ids are only fallbacks.
	const candidates = [...new Set([
		ownerCallPeer,
		chatJid,
		config.targetNumber ? jidFor(config.targetNumber) : null,
		callJid(),
	].filter(Boolean))];
	log.info(`[call] ringing the owner in the private chat ${chatJid} (trying ${candidates.join(', ')})`);
	const failures = [];
	for (const peer of candidates) {
		try {
			const call = await placeWithRetry(manager, peer);
			ownerCallPeer = peer;
			session.dj?.adopt(call, { kind: 'direct', jid: peer });
			logMemory('call-start');
			log.info(`[call] rang ${peer} and it is ringing`);
			return;
		} catch (error) {
			failures.push(`${peer}: ${error?.message ?? error}`);
			log.warn(`[call] could not ring ${peer}: ${error?.message ?? error}`);
		}
	}
	await session?.sock?.sendMessage(chatJid, { text: `مقدرتش أرن: ${failures[failures.length - 1] ?? 'سبب مش معروف'}` }).catch(() => {});
}

async function runLinkCommand({ chatJid, command }) {
	if (!isGroupJid(chatJid)) return ringOwner({ chatJid });
	const manager = session?.calls;
	const sock = session?.sock;
	if (!manager?.createCallLink || !manager?.joinCallLink || !sock) {
		log.warn('[call] this build cannot create call links');
		await sock?.sendMessage(chatJid, { text: 'مش قادر أعمل لينك مكالمة.' }).catch(() => {});
		return;
	}

	let link;
	try {
		link = await manager.createCallLink('audio');
		lastLinks.set(chatJid, { url: link.url, at: Date.now() });
		log.info(`[call] created a call link ${link?.url ?? ''}`);
	} catch (error) {
		log.error('[call] could not create a call link:', error?.message ?? error);
		await sock.sendMessage(chatJid, { text: `مقدرتش أعمل لينك: ${error?.message ?? error}` }).catch(() => {});
		return;
	}
	if (!link?.url) {
		log.error('[call] the call link came back without a url');
		await sock.sendMessage(chatJid, { text: 'مقدرتش أعمل لينك مكالمة.' }).catch(() => {});
		return;
	}

	const sent = await sock.sendMessage(chatJid, { text: `اتفضلوا المكالمة: ${link.url}` }).catch((error) => {
		log.warn('[call] could not post the link:', error?.message ?? error);
		return null;
	});
	rememberSent(sent?.key?.id);

	let call;
	try {
		call = await manager.joinCallLink(link.url);
		log.info(`[call] joined the call link in ${chatJid}`);
	} catch (error) {
		log.error('[call] could not join the call link:', error?.message ?? error);
		await sock.sendMessage(chatJid, { text: `مقدرتش أدخل المكالمة: ${error?.message ?? error}` }).catch(() => {});
		return;
	}

	try {
		if (typeof call.setApprovalRequired !== 'function') throw new Error('this build has no setApprovalRequired');
		await call.setApprovalRequired(false);
		log.info('[call] waiting room is off on this link: anyone who taps it joins without approval');
	} catch (error) {
		log.warn(`[call] could not switch the waiting room off: ${error?.message ?? error}`);
	}
	call.on?.('waitingRoom', async (room) => {
		const waiting = room?.users ?? room?.participants ?? [];
		log.info(`[call] waiting room: ${waiting.length} waiting (admin: ${room?.isAdmin ?? 'unknown'})`);
		for (const entry of waiting) {
			const jid = typeof entry === 'string' ? entry : entry?.jid;
			if (!jid) continue;
			try {
				await call.admit(jid);
				log.info(`[call] admitted ${jid}`);
			} catch (error) {
				log.warn(`[call] could not admit ${jid}: ${error?.message ?? error}`);
			}
		}
	});

	session.dj?.adopt(call, { kind: 'group', jid: chatJid });
					logMemory('call-start');
	await sock.sendMessage(chatJid, { text: 'دخلت المكالمة. ابعت شغل <اسم الأغنية> وأنا هشغلها.' }).catch(() => {});
}

/** Sends a private line to the owner, away from the group. */
async function sendDm(text, to) {
	if (!session?.sock || !text) return;
	const jid = to || (config.ownerLids[0] ? `${config.ownerLids[0]}@lid` : config.ownerNumber ? jidFor(config.ownerNumber) : null);
	if (!jid) return;
	try {
		const sent = await session.sock.sendMessage(jid, { text });
		rememberSent(sent?.key?.id);
	} catch (error) {
		log.warn(`[chat] could not send a private line: ${error?.message ?? error}`);
	}
}

/**
 * Downloads a song and sends it back as a playable audio file.
 *
 * The file is deleted whatever happens, so repeated requests cannot fill the volume.
 */
async function runSendCommand({ chatJid, query }) {
	const sock = session?.sock;
	if (!sock) return;
	const say = (text) => sock.sendMessage(chatJid, { text }).catch((error) => log.warn('[send] could not reply:', error?.message ?? error));
	if (!query) {
		await say('اكتب اسم الأغنية: يوت <الاسم>');
		return;
	}

	log.info(`[send] downloading "${query}" for ${chatJid}`);
	// He hears something at once: the search and the download take seconds, and silence reads as stuck.
	await say(`بجيبها... «${query}»`);
	const slow = setTimeout(() => {
		void say('لسه بجيبها، استحمل شوية...');
	}, 60_000);
	slow.unref?.();
	let file;
	try {
		file = await downloadAudio(query);
	} catch (error) {
		clearTimeout(slow);
		log.warn(`[send] could not get "${query}": ${error?.message ?? error}`);
		await say(`مش لاقي "${query}". ${error?.message ?? ''}`.trim());
		return;
	}
	clearTimeout(slow);

	try {
		if (file.size > MAX_AUDIO_BYTES) {
			log.warn(`[send] "${query}" is ${Math.round(file.size / 1048576)} MB, over the limit`);
			await say(`الملف كبير (${Math.round(file.size / 1048576)} ميجا)، وحد واتساب 16 ميجا.`);
			return;
		}
		const sent = await sock.sendMessage(chatJid, {
			audio: { url: file.path },
			mimetype: 'audio/mpeg',
			fileName: `${query}.mp3`,
		});
		rememberSent(sent?.key?.id);
		log.info(`[send] sent "${query}" (${Math.round(file.size / 1024)} KB, ${file.source}) to ${chatJid}`);
	} catch (error) {
		log.warn(`[send] could not send the file: ${error?.message ?? error}`);
		await say(`مقدرتش أبعت الملف: ${error?.message ?? error}`);
	} finally {
		await unlink(file.path).catch(() => {});
		log.info(`[send] temp file removed: ${file.path}`);
	}
}

/**
 * «يوت» and then a numbered list: every title is downloaded and sent as its own audio file, in the
 * order he wrote them. One title that cannot be found is named and skipped, never a reason to stop.
 */
async function runSendListCommand({ chatJid, songs }) {
	const sock = session?.sock;
	if (!sock) return;
	const say = (text) => sock.sendMessage(chatJid, { text }).catch((error) => log.warn('[send] could not reply:', error?.message ?? error));
	const total = songs.length;
	log.info(`[send] list of ${total} song(s) for ${chatJid}`);
	await say(`بجيب ${total} ملف بالترتيب.`);
	let sent = 0;
	for (const [index, title] of songs.entries()) {
		const step = index + 1;
		await say(`${step}/${total} — «${title}»`);
		let file;
		try {
			file = await downloadAudio(title);
		} catch (error) {
			log.warn(`[send] could not get "${title}": ${error?.message ?? error}`);
			await say(`مش لاقي «${title}» — بكمل اللي بعده.`);
			continue;
		}
		try {
			if (file.size > MAX_AUDIO_BYTES) {
				await say(`«${title}» كبير (${Math.round(file.size / 1048576)} ميجا)، وحد واتساب 16 ميجا.`);
				continue;
			}
			const message = await sock.sendMessage(chatJid, {
				audio: { url: file.path },
				mimetype: 'audio/mpeg',
				fileName: `${title}.mp3`,
			});
			rememberSent(message?.key?.id);
			sent += 1;
			log.info(`[send] ${step}/${total} sent "${title}" (${Math.round(file.size / 1024)} KB, ${file.source})`);
		} catch (error) {
			log.warn(`[send] could not send "${title}": ${error?.message ?? error}`);
			await say(`مقدرتش أبعت «${title}» — بكمل اللي بعده.`);
		} finally {
			await unlink(file.path).catch(() => {});
		}
	}
	await say(`خلصت — ${sent}/${total} ملف.`);
	log.info(`[send] list finished: ${sent}/${total} sent to ${chatJid}`);
}

/**
 * Delivers a whisper: a group message only the replied-to person can read.
 *
 * The text goes out through relayMessage with `groupDirectReceivers`, so only that participant's
 * devices are encrypted for. Nobody else in the group is named in the stanza, so nobody else gets
 * anything to decrypt. Failures go back to the owner privately, never to the group.
 */
/**
 * Delivers a whisper: a group message only the replied-to person can read.
 *
 * The text goes out through relayMessage with `groupDirectReceivers`, so only that participant's
 * devices are encrypted for. Nobody else in the group is named in the stanza, so nobody else gets
 * anything to decrypt. Failures go back to the owner privately, never to the group.
 */
async function deliverWhisper({ chatJid, target, quoted, senderName, text, notifyJid }) {
	const sock = session?.sock;
	if (!sock?.relayMessage) return;
	const messageId = whisperMessageId(sock.user?.id);
	const body = whisperText(senderName, text);
	const preview = body.length > 40 ? `${body.slice(0, 40)}...` : body;
	log.info(`[whisper] sending "${preview}" to ${target} in ${chatJid}`);
	try {
		await sock.relayMessage(chatJid, buildWhisperProto(body, quoted), {
			messageId,
			groupDirectReceivers: [target],
		});
		rememberSent(messageId);
		log.info(`[whisper] delivered ${messageId} to ${target} only`);
	} catch (error) {
		log.warn(`[whisper] failed to ${target} in ${chatJid}: ${error?.message ?? error}`);
		await sendDm(`مقدرتش أهمس: ${whisperFailureReason(error)}`, notifyJid);
	}
}

/**
 * The whisper command.
 *
 * With text it sends straight away (the old way). Without text it only remembers who the whisper is
 * for and asks for the words privately, because typing them in the group would show them to the
 * whole group before the whisper ever leaves.
 */
async function runWhisperCommand({ chatJid, text, quoted, senderName, senderIds, senderKeys, dmJid }) {
	if (!String(chatJid ?? '').endsWith('@g.us')) {
		log.info('[whisper] not a group, telling the owner');
		await sendDm('الهمس في الجروبات بس.');
		return;
	}
	if (!quoted) {
		await sendDm('اعمل رد على رسالة الشخص اللي عايز تهمسله، وبعدين اكتب اهمس.');
		return;
	}
	if (text) {
		await deliverWhisper({ chatJid, target: quoted.participant, quoted, senderName, text, notifyJid: dmJid });
		return;
	}

	const meta = await groupInfo(chatJid);
	const groupName = meta?.subject ?? chatJid;
	const previous = pendingWhisper.start({
		keys: senderKeys,
		chatJid,
		groupName,
		target: quoted.participant,
		quoted,
		senderName,
		senderIds,
		dmJid,
	});
	log.info(`[whisper] waiting for the text from ${dmJid} for ${quoted.participant} in ${chatJid}`);
	const who = participantName(meta, [numberFromJid(quoted.participant)]) || quoted.participant.split('@')[0];
	const replaced = previous ? 'استبدلت الهمسة اللي قبل كده. ' : '';
	await sendDm(`${replaced}تمام. جروب "${groupName}"، للشخص ${who}. اكتب الرسالة هنا، أو الغاء لو غيرت رأيك.`, dmJid);
}

/**
 * Whether this person may whisper where they asked, right now.
 *
 * The owner everywhere; anyone else only in a group he is promoted in at this moment, so removing
 * someone stops his whisper immediately instead of at the next restart.
 */
function mayWhisper(entry) {
	const ids = (entry.senderIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
	if (ids.some((id) => config.ownerLids.includes(id))) return true;
	if (entry.dmJid && isOwnerId(entry.dmJid, ownerLid)) return true;
	return ids.some((id) => perms.has(entry.chatJid, id));
}

/** Uses the next private message as the whisper text, if one is waiting. */
async function consumePendingWhisper({ text, message }) {
	const { keys } = whisperKeysFor(message);
	const entry = keys.map((key) => pendingWhisper.peek(key)).find(Boolean);
	if (!entry) return false;
	const trimmed = String(text ?? '').trim();
	if (!trimmed) return false;
	if (/^(الغاء|الغي|cancel)$/.test(normalizeArabic(trimmed))) {
		pendingWhisper.cancel(keys[0]);
		log.info(`[whisper] cancelled by ${entry.dmJid}`);
		await sendDm('تمام، لغيت الهمسة.', entry.dmJid);
		return true;
	}
	// A real command keeps its meaning: run it, and leave the whisper waiting.
	if (parseSpokenCommand(trimmed) || parseCommand(trimmed, config.prefix)) return false;

	const taken = pendingWhisper.take(keys[0]);
	if (!taken) return false;
	// Losing the promotion takes effect now, not at the next restart: a whisper waiting from before
	// the owner removed him does not go out.
	if (!mayWhisper(taken)) {
		log.info(`[whisper] dropped ${taken.dmJid}'s whisper: not allowed in ${taken.chatJid} any more`);
		await sendDm('مش مسموحلك أهمس في الجروب ده خلاص، ومسحت الهمسة.', taken.dmJid);
		return true;
	}
	log.info(`[whisper] got the text privately (${trimmed.length} chars) from ${taken.dmJid} for ${taken.target}`);
	await deliverWhisper({ ...taken, text: trimmed, notifyJid: taken.dmJid });
	return true;
}

/** Sends a message to the chat that last asked for something. Used for failures nobody is waiting on. */
async function sendChat(text) {
	if (!session?.sock || !text) return;
	const jid = lastChatJid
		?? (config.ownerLids[0] ? `${config.ownerLids[0]}@lid` : config.ownerNumber ? jidFor(config.ownerNumber) : null);
	if (!jid) return;
	try {
		const sent = await session.sock.sendMessage(jid, { text });
		rememberSent(sent?.key?.id);
	} catch (error) {
		log.warn(`[chat] could not send a notice: ${error?.message ?? error}`);
	}
}

async function requestPairingCode(sock) {
	if (!config.botNumber) {
		log.error('[pair] no session saved and BOT_NUMBER is not set: set it to the bot number and restart');
		process.exit(1);
	}
	await delay(1500);
	try {
		const code = await sock.requestPairingCode(config.botNumber);
		log.info('----------------------------------------------------------');
		log.info(`  PAIRING CODE: ${code}`);
		log.info('  On the phone that has the bot number: WhatsApp -> Linked');
		log.info('  devices -> Link a device -> "Link with phone number instead"');
		log.info('  -> type the code. The code expires in a couple of minutes.');
		log.info('----------------------------------------------------------');
	} catch (error) {
		log.error('[pair] could not get a pairing code:', error?.message ?? error);
	}
}

async function start() {
	if (!ownerLid) await loadOwnerLid();
	const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
	const sock = makeWASocket({
		auth: state,
		browser: Browsers.ubuntu('Chrome'),
		markOnlineOnConnect: false,
		syncFullHistory: false,
	});
	session = { sock, state, calls: null, dj: null };
	bridge.watch(sock, isOwnerChat);

	sock.ev.on('creds.update', saveCreds);
	sock.ev.on('messages.upsert', async ({ messages, type }) => {
		if (type !== 'notify') return;
		for (const message of messages) {
			try {
				await handleMessage(message);
			} catch (error) {
				log.error('[cmd] failed:', error?.message ?? error);
			}
		}
	});

	sock.ev.on('group-participants.update', async (update) => {
		const groupJid = update?.id;
		const action = update?.action;
		// Someone the owner kicked coming back by any invite link is removed again.
		if (isGroupJid(groupJid) && action === 'add') {
			for (const participant of update?.participants ?? []) {
				const ids = [numberFromJid(participant)].filter(Boolean);
				const pn = await pnForLid(participant);
				if (numberFromJid(pn ?? '')) ids.push(numberFromJid(pn));
				if (ids.some((id) => groupSettings.isKicked(groupJid, id))) await removeAgain(groupJid, participant);
			}
		}
		const touched = (update?.participants ?? [])
			.map((participant) => (typeof participant === 'string' ? participant : participant?.id ?? participant?.jid))
			.filter(Boolean);
		const me = [sock.user?.id, sock.user?.lid].filter(Boolean).map((jid) => numberFromJid(jid));
		const aboutMe = touched.some((jid) => me.includes(numberFromJid(jid)));
		if (!aboutMe) return;
		groupCache.delete(groupJid);
		log.info(`[group] ${action} for the bot in ${groupJid}`);
		if (action === 'remove' && session.dj?.targetJid === groupJid) {
			log.info('[group] the bot was removed from the group that is playing, hanging up');
			await session.dj.stop().catch((error) => log.warn('[group] could not hang up:', error?.message ?? error));
		}
	});

	sock.ev.on('connection.update', async (update) => {
		const { connection, lastDisconnect, qr } = update;

		// The raw QR string, so it can be turned into an image and scanned from a phone.
		if (qr && !state.creds.registered) {
			currentQr = qr;
			log.info(`[pair] QR: ${qr}`);
		}
		if (connection === 'open') currentQr = null;

		if (qr && !state.creds.registered && !pairingRequested && config.botNumber && config.pairWithCode) {
			pairingRequested = true;
			void requestPairingCode(sock);
		}

		if (connection === 'open') {
			log.info(`[wa] connected as ${sock.user?.id ?? 'unknown'}`);
			log.info(`[cmd] ${config.ownerNumbers.length} owner number(s) and ${config.ownerLids.length} owner LID(s) loaded: numbers ${config.ownerNumbers.join(',') || '-'} / LIDs ${config.ownerLids.join(',') || '-'} / target ${config.targetLid || config.targetNumber || '-'}`);
			void resolveOwnerLid(sock);
			if (!session.calls) {
				session.calls = createCallManager(sock);
				session.calls.on('error', (error) => log.error('[call] manager error:', error?.message ?? error));
				session.calls.on('incoming', async (offer) => {
					const jids = [offer.caller, offer.from].filter(Boolean);
					const owner = jids.some((jid) => isOwnerId(jid, ownerLid));
					const groupJid = offer.groupJid;
					// A private call is the owner's alone. Everyone else joins the audio through a call
					// link the bot posts in the group, never by ringing the bot.
					const allowed = mayAnswerCall({ perms, isGroup: Boolean(offer.isGroup), groupJid, jids, isOwner: owner });
					const who = owner ? ' (owner)' : allowed ? ' (promoted in that group)' : '';
					log.info(`[call] incoming call from ${offer.from}${offer.isGroup ? ` (group ${groupJid ?? '?'})` : ' (private)'}${who}`);
					if (!allowed) {
						log.info(offer.isGroup
							? '[call] declining: only the owner and the people he promoted in that group get answered'
							: '[call] declining: a private call is answered for the owner only');
						offer.reject().catch((error) => log.warn('[call] could not decline:', error?.message ?? error));
						return;
					}
					if (offer.isGroup && !groupJid) {
						log.info('[call] declining a group call with no group attached');
						offer.reject().catch((error) => log.warn('[call] could not decline:', error?.message ?? error));
						return;
					}
					try {
						const call = await offer.accept();
						session.dj.adopt(call, offer.isGroup ? { kind: 'group', jid: groupJid } : {});
						logMemory('call-start');
						const dm = config.ownerLids[0] ? `${config.ownerLids[0]}@lid` : jidFor(config.ownerNumber);
						const where = offer.isGroup ? 'دخلت مكالمة الجروب' : 'رديت على المكالمة';
						const sent = await session.sock.sendMessage(dm, { text: `${where}. ابعت شغل <اسم الأغنية> وأنا هشغلها.` });
						rememberSent(sent?.key?.id);
					} catch (error) {
						log.error('[call] could not answer:', error?.message ?? error);
					}
				});
				session.calls.on('groupCallNotice', (notice) => {
					// A notice means a room is open somewhere, but it carries the creator, not the group,
					// so the join happens when a command arrives from the group itself.
					log.info(`[call] group call notice from ${notice.creator} (from ${notice.from}, call ${notice.callId})`);
					if (isGroupJid(notice.from)) {
						groupNotices.set(notice.from, { callId: notice.callId, at: Date.now() });
					}
				});
				session.dj = new DJ({
					notify: (text) => sendChat(text),
					calls: session.calls,
					targetJid: callJid(),
					queue: new TrackQueue(),
					autoHangupWhenQueueEmpty: config.autoHangupWhenQueueEmpty,
					activeTimeoutMs: config.callActiveTimeoutMs,
					groupActiveTimeoutMs: config.groupActiveTimeoutMs,
				});
			}
		}

		if (connection === 'close') {
			const statusCode = lastDisconnect?.error?.output?.statusCode;
			const loggedOut = statusCode === DisconnectReason.loggedOut;
			log.warn(`[wa] connection closed (${statusCode ?? 'unknown'})${loggedOut ? ': this session was logged out' : ''}`);
			await session?.calls?.destroy().catch(() => {});
			if (session) session.calls = null;
			if (session) session.dj = null;
			if (loggedOut) {
				// The device was removed in WhatsApp. The old keys are dead, so clear them and pair again:
				// exiting here only makes the host restart us into the same dead keys, over and over.
				log.error('[wa] this session was logged out: clearing the auth folder and pairing again');
				await rm(config.authDir, { recursive: true, force: true }).catch((error) => {
					log.warn(`[wa] could not clear ${config.authDir}: ${error?.message ?? error}`);
				});
				setTimeout(() => {
					start().catch((error) => log.error('[wa] could not start a fresh pairing:', error?.message ?? error));
				}, 1500);
				return;
			}
			setTimeout(() => {
				start().catch((error) => {
					log.error('[wa] reconnect failed:', error?.message ?? error);
					setTimeout(() => start().catch(() => process.exit(1)), 10_000);
				});
			}, 3000);
		}
	});
}

/**
 * A temporary read-only look at what WhatsApp actually hands us for a group: how many participants
 * come back, and how many of them the sweep would keep. Numbers are masked; it is a count, not a dump.
 */
async function groupCheckPayload(groupJid) {
	if (!session?.sock) return { ok: false, error: 'not connected yet' };
	const startedAt = Date.now();
	const meta = await session.sock.groupMetadata(groupJid).catch((error) => ({ error: String(error?.message ?? error) }));
	if (meta?.error) return { ok: false, group: groupJid, error: meta.error };
	const participants = meta?.participants ?? [];
	const mine = botIds();
	const owners = ownerIds();
	const rows = participants.map((participant) => ({
		id: numberFromJid(participant?.id ?? ''),
		lid: numberFromJid(participant?.lid ?? ''),
		phone: numberFromJid(participant?.phoneNumber ?? ''),
		admin: participant?.admin ?? null,
	}));
	const masked = (number) => (number ? `***${String(number).slice(-3)}` : null);
	const kept = rows.filter((row) => [row.id, row.lid, row.phone].filter(Boolean).some((number) => mine.includes(number) || owners.includes(number)));
	return {
		ok: true,
		group: groupJid,
		subject: meta?.subject ?? null,
		participants: participants.length,
		withLid: rows.filter((row) => row.lid).length,
		withPhone: rows.filter((row) => row.phone).length,
		admins: rows.filter((row) => row.admin === 'admin' || row.admin === 'superadmin').length,
		botIds: mine.length,
		ownerIds: owners.length,
		ownerInGroup: rows.some((row) => owners.includes(row.id) || owners.includes(row.lid) || owners.includes(row.phone)),
		kept: kept.length,
		wouldRemove: participants.length - kept.length,
		ms: Date.now() - startedAt,
		sample: rows.slice(0, 6).map((row) => ({ id: masked(row.id), lid: masked(row.lid), phone: masked(row.phone), admin: row.admin })),
	};
}

/**
 * A tiny page for scanning the pairing QR: open it on a computer and point the
 * phone at the screen. Only started when the host gives us a port to listen on.
 */
function startQrPage() {
	const port = Number(process.env.PORT || 0);
	if (!port) return;
	const server = createServer(async (req, res) => {
		if ((req.url || '').startsWith('/bridge/')) {
			await bridge.handle(req, res, { readBody, deliver: deliverAppCommand });
			return;
		}
		if ((req.url || '').startsWith('/qr.png')) {
			if (!currentQr) {
				res.writeHead(404, { 'content-type': 'text/plain' });
				res.end('No QR right now: either the bot is already paired, or WhatsApp is between codes. Refresh in a few seconds.');
				return;
			}
			try {
				const png = await QRCode.toBuffer(currentQr, { width: 520, margin: 2 });
				res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
				res.end(png);
			} catch (error) {
				res.writeHead(500, { 'content-type': 'text/plain' });
				res.end(`Could not draw the QR: ${error?.message ?? error}`);
			}
			return;
		}
		if ((req.url || '').startsWith(`${COOKIES_UPLOAD_PATH}/`)) {
			const token = (req.url || '').slice(COOKIES_UPLOAD_PATH.length + 1).split('?')[0];
			const closed = cookiesUploaded || Date.now() > COOKIES_UPLOAD_UNTIL;
			if (token !== COOKIES_UPLOAD_TOKEN || closed) {
				res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
				res.end(closed ? 'الرابط ده اتقفل.' : 'not found');
				return;
			}
			if (req.method === 'POST') {
				try {
					const body = await readBody(req);
					const lines = body.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.trim() && !line.trim().startsWith('#'));
					const shaped = lines.filter((line) => line.split('\t').length >= 7);
					if (!/youtube\.com|google\.com/.test(body) || shaped.length < 3) {
						res.writeHead(400, { 'content-type': 'application/json' });
						res.end(JSON.stringify({
							ok: false,
							error: 'النص ده مش بصيغة cookies.txt (لازم سطور فيها tab ومحتواها 7 أعمدة على الأقل، وفيه كوكيز يوتيوب/جوجل).',
							lines: lines.length,
							shaped: shaped.length,
						}));
						return;
					}
					await writeFile(COOKIES_FILE_PATH, body, { mode: 0o600 });
					cookiesUploaded = true;
					// Size and line count only: the cookies themselves are never written to the log.
					log.info(`[cookies] saved ${shaped.length} cookie line(s), ${Math.round(body.length / 1024)} KB to ${COOKIES_FILE_PATH}`);
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ ok: true, lines: shaped.length }));
				} catch (error) {
					log.warn(`[cookies] upload failed: ${error?.message ?? error}`);
					res.writeHead(500, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
				}
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
			res.end(UPLOAD_PAGE);
			return;
		}
		if ((req.url || '').startsWith(YT_CHECK_PATH)) {
			const state = await ytCheckState();
			res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
			res.end(JSON.stringify(state));
			return;
		}
		if ((req.url || '').startsWith(CLEAR_PERMS_PATH)) {
			const dropped = await perms.clearAll();
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
			res.end(JSON.stringify({ ok: true, dropped, groups: perms.groupCount() }));
			return;
		}
		if ((req.url || '').startsWith(SEARCH_CHECK_PATH)) {
			const q = decodeURIComponent(((req.url || '').split('q=')[1] ?? '').split('&')[0]);
			const payload = q ? await searchCheck(q) : { error: 'pass ?q=<words>' };
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
			res.end(JSON.stringify(payload));
			return;
		}
		if ((req.url || '').startsWith(GROUP_CHECK_PATH)) {
			const groupJid = decodeURIComponent(((req.url || '').split('jid=')[1] ?? '').split('&')[0]);
			const payload = groupJid ? await groupCheckPayload(groupJid) : { ok: false, error: 'pass ?jid=<group jid>' };
			res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
			res.end(JSON.stringify(payload));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
		res.end(`<!doctype html><meta charset="utf-8"><title>call-jockey pairing</title>
<body style="font-family: system-ui, sans-serif; background:#0b0b0f; color:#eee; text-align:center; padding:24px">
<h1 style="font-size:20px">Scan to link the bot's WhatsApp</h1>
<p style="opacity:.8">WhatsApp on the bot number &rarr; Settings &rarr; Linked devices &rarr; Link a device</p>
<img id="qr" src="/qr.png" width="420" height="420" alt="pairing QR" style="background:#fff; padding:12px; border-radius:8px">
<p id="state" style="opacity:.7">This page reloads the code every two seconds; a code is valid for about a minute.</p>
<script>
setInterval(() => {
  const img = new Image();
  img.onload = () => { document.getElementById('qr').src = img.src; document.getElementById('state').textContent = 'Code refreshed ' + new Date().toLocaleTimeString(); };
  img.onerror = () => { document.getElementById('state').textContent = 'Waiting for the next code...'; };
  img.src = '/qr.png?t=' + Date.now();
}, 2000);
</script></body>`);
	});
	server.listen(port, () => log.info(`[qr] pairing page on port ${port}`));
}

async function main() {
	await mkdir(config.authDir, { recursive: true });
	await mkdir(config.mediaDir, { recursive: true });
	if (!config.targetNumber) {
		log.error('[config] TARGET_NUMBER (or OWNER_NUMBER) must be set: that is the number the bot calls');
		process.exit(1);
	}
	log.info(`[config] media folder: ${config.mediaDir}`);
	log.info(`[config] session folder: ${config.authDir}`);
	log.info(`[config] permissions file: ${config.permsFile} (group admins can command: ${config.adminsCanCommand})`);
	log.info(`[config] playlists file: ${playlists.file}`);
	log.info(`[config] bridge: ${process.env.BRIDGE_TOKEN && process.env.APP_URL ? `on, app at ${process.env.APP_URL}` : 'off (BRIDGE_TOKEN/APP_URL not set)'}`);
	log.info(`[config] calling: ${callJid()}`);
	logMemory('startup');
	startMemoryLog();
	startCallMemoryWatch();
	startQrPage();
	await start();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
	process.on(signal, async () => {
		log.info(`[app] ${signal}: shutting down`);
		await session?.calls?.destroy().catch(() => {});
		process.exit(0);
	});
}

process.on('unhandledRejection', (error) => log.error('[app] unhandled rejection:', error?.message ?? error));

main().catch((error) => {
	log.error('[app] fatal:', error?.message ?? error);
	process.exit(1);
});

