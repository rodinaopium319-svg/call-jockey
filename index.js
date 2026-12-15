import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import QRCode from 'qrcode';
import makeWASocket, { Browsers, DisconnectReason, useMultiFileAuthState } from 'baileys';
import { createCallManager } from 'baileys-voip';
import { callJid, config, jidFor, numberFromJid } from './config.js';
import { log } from './logger.js';
import { TrackQueue } from './queue.js';
import { parseCommand, parseSpokenCommand, runCommand } from './commands.js';
import { DJ } from './dj.js';
import { Permissions } from './perms.js';
import { isAdminIn, isOwnerId, isPromoted, senderJids } from './access.js';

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

/** Promotions, per group, kept on the volume. */
const perms = new Permissions(config.permsFile);

/** The chat the last command came from, so a stream that fails mid-call can report there. */
let lastChatJid = null;

/** The owner's LID (WhatsApp's privacy id for the same person), learned at connect time. */
let ownerLid = null;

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
		if (pn && numberFromJid(pn) === config.ownerNumber) {
			ownerLid = jid;
			log.info(`[cmd] owner LID learned from a message: ${jid}`);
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

async function handleMessage(message) {
	if (!message?.message || !message.key) return;
	if (sentIds.has(message.key.id)) return;
	const text = extractText(message.message);
	const command = parseSpokenCommand(text) ?? parseCommand(text, config.prefix);
	if (!command) return;
	const chatJid = message.key.remoteJid;
	const inGroup = String(chatJid ?? '').endsWith('@g.us');
	const sender = senderJids(message).map((jid) => numberFromJid(jid)).join('/');
	if (!(await isAllowed(message))) {
		log.info(`[cmd] ignoring "${command.name}" from ${sender || chatJid} in ${inGroup ? chatJid : 'direct'}`);
		return;
	}
	if (!session?.dj) {
		log.warn('[cmd] command before the WhatsApp session was ready');
		return;
	}
	lastChatJid = chatJid;
	log.info(`[cmd] ${command.name}${command.query ? ` ${command.query}` : ''} from ${sender || 'owner'} in ${inGroup ? chatJid : 'direct'}`);
	const context = {
		isOwner: message.key.fromMe || senderJids(message).some((jid) => isOwnerId(jid, ownerLid)),
		groupJid: inGroup ? chatJid : null,
		mentions: message.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [],
		perms,
		resolveIds,
		target: inGroup ? { jid: chatJid, kind: 'group' } : { jid: callJid(), kind: 'direct' },
	};
	if (inGroup && (command.name === 'play' || command.name === 'yt')) {
		const notice = groupNotices.get(chatJid);
		if (notice && Date.now() - notice.at < NOTICE_TTL_MS) {
			log.info(`[call] a group call is open in ${chatJid}, joining it instead of ringing the group`);
			await joinLiveGroupCall({ callId: notice.callId, from: chatJid, creator: null, isGroup: true });
		}
	}
	const reply = await runCommand({ command, dj: session.dj, mediaDir: config.mediaDir, prefix: config.prefix, context });
	if (!config.replyInChat || !reply) return;
	const sent = await session.sock.sendMessage(message.key.remoteJid, { text: reply }, { quoted: message });
	rememberSent(sent?.key?.id);
}

/**
 * Tries to enter a group call that is already running (WhatsApp's joinable voice chat).
 *
 * `baileys-voip` has no documented call for this: its only group entry points are placing a ringing
 * group call, which WhatsApp refuses on this account with error 427, and answering a retained group
 * invitation. This goes through the engine's own invitation path with the id the notice carried, and
 * says plainly in the chat when WhatsApp will not have it.
 */
async function joinLiveGroupCall(notice) {
	const engine = session?.calls?.engine;
	const manager = session?.calls;
	if (session?.dj?.answered && session.dj.targetJid === notice.from) return session.dj.call;
	if (!engine?.acceptGroupInvite || !engine?.accept || typeof manager?.track !== 'function') {
		log.warn('[call] this baileys-voip build exposes no way to join a live group call');
		await sendChat('مقدرش أدخل دردشة صوتية شغالة. baileys-voip مش بيسمح بكده.');
		return null;
	}
	try {
		await engine.acceptGroupInvite(notice.callId);
		log.info(`[call] preaccepted the group call notice ${notice.callId}`);
	} catch (error) {
		log.warn(`[call] WhatsApp refused the group invite: ${error?.message ?? error}`);
	}
	try {
		const wire = await engine.accept(notice.callId, false);
		const call = manager.track(wire, 'outgoing', 'group', {});
		session.dj?.adopt(call, { kind: 'group', jid: notice.from });
		log.info(`[call] joined the live group call in ${notice.from}`);
		await sendChat('دخلت الدردشة الصوتية. ابعت شغل <اسم الأغنية> وأنا هشغلها.');
		return call;
	} catch (error) {
		log.warn(`[call] could not join the live group call: ${error?.message ?? error}`);
		await sendChat(`حاولت أدخل الدردشة الصوتية ومقدرتش: ${error?.message ?? error}`);
		return null;
	}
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
	const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
	const sock = makeWASocket({
		auth: state,
		browser: Browsers.ubuntu('Chrome'),
		markOnlineOnConnect: false,
		syncFullHistory: false,
	});
	session = { sock, state, calls: null, dj: null };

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
			void resolveOwnerLid(sock);
			if (!session.calls) {
				session.calls = createCallManager(sock);
				session.calls.on('error', (error) => log.error('[call] manager error:', error?.message ?? error));
				session.calls.on('incoming', async (offer) => {
					const jids = [offer.caller, offer.from].filter(Boolean);
					const owner = jids.some((jid) => isOwnerId(jid, ownerLid));
					const promoted = jids.some((jid) => perms.hasAnywhere(numberFromJid(jid)));
					const who = owner ? ' (owner)' : promoted ? ' (promoted)' : '';
					log.info(`[call] incoming call from ${offer.from}${offer.isGroup ? ' (group)' : ''}${who}`);
					const groupJid = offer.groupJid;
					const promotedHere = Boolean(groupJid) && jids
						.map((jid) => numberFromJid(jid))
						.some((id) => perms.has(groupJid, id));
					if (!owner && !promoted && !promotedHere) {
						log.info('[call] declining: only the owner and the people he promoted get answered');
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
						const dm = config.ownerLids[0] ? `${config.ownerLids[0]}@lid` : jidFor(config.ownerNumber);
						const where = offer.isGroup ? 'دخلت مكالمة الجروب' : 'رديت على المكالمة';
						const sent = await session.sock.sendMessage(dm, { text: `${where}. ابعت شغل <اسم الأغنية> وأنا هشغلها.` });
						rememberSent(sent?.key?.id);
					} catch (error) {
						log.error('[call] could not answer:', error?.message ?? error);
					}
				});
				session.calls.on('groupCallNotice', async (notice) => {
					log.info(`[call] group call notice in ${notice.from} from ${notice.creator} (call ${notice.callId})`);
					const jids = [notice.creator].filter(Boolean);
					const owner = jids.some((jid) => isOwnerId(jid, ownerLid));
					const promoted = jids.some((jid) => perms.hasAnywhere(numberFromJid(jid)));
					if (!owner && !promoted) {
						log.info('[call] ignoring that notice: not from the owner or a promoted person');
						return;
					}
					groupNotices.set(notice.from, { callId: notice.callId, at: Date.now() });
					await joinLiveGroupCall(notice);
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
				log.error('[wa] delete the auth folder and pair the number again');
				process.exit(1);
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
 * A tiny page for scanning the pairing QR: open it on a computer and point the
 * phone at the screen. Only started when the host gives us a port to listen on.
 */
function startQrPage() {
	const port = Number(process.env.PORT || 0);
	if (!port) return;
	const server = createServer(async (req, res) => {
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
	log.info(`[config] calling: ${callJid()}`);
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
