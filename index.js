import { mkdir } from 'node:fs/promises';
import makeWASocket, { Browsers, DisconnectReason, useMultiFileAuthState } from 'baileys';
import { createCallManager } from 'baileys-voip';
import { config, jidFor, numberFromJid } from './config.js';
import { log } from './logger.js';
import { TrackQueue } from './queue.js';
import { parseCommand, runCommand } from './commands.js';
import { DJ } from './dj.js';

/** Ids of the replies we sent, so our own text is never read back as a command. */
const sentIds = new Set();
const rememberSent = (id) => {
	if (!id) return;
	sentIds.add(id);
	if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
};

let session = null;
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

/** Commands come from the owner's number, or from the bot's own chat with itself. */
function isAllowed(message) {
	if (message.key.fromMe) return true;
	if (!config.ownerNumber) return false;
	const jids = [message.key.remoteJid, message.key.remoteJidAlt, message.key.senderPn].filter(Boolean);
	return jids.some((jid) => numberFromJid(jid) === config.ownerNumber);
}

async function handleMessage(message) {
	if (!message?.message || !message.key) return;
	if (sentIds.has(message.key.id)) return;
	const command = parseCommand(extractText(message.message), config.prefix);
	if (!command) return;
	if (!isAllowed(message)) {
		log.info(`[cmd] ignoring "${command.name}" from ${message.key.remoteJid}`);
		return;
	}
	if (!session?.dj) {
		log.warn('[cmd] command before the WhatsApp session was ready');
		return;
	}
	log.info(`[cmd] ${command.name}${command.query ? ` ${command.query}` : ''} from ${message.key.remoteJid}`);
	const reply = await runCommand({ command, dj: session.dj, mediaDir: config.mediaDir, prefix: config.prefix });
	if (!config.replyInChat || !reply) return;
	const sent = await session.sock.sendMessage(message.key.remoteJid, { text: reply }, { quoted: message });
	rememberSent(sent?.key?.id);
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

	sock.ev.on('connection.update', async (update) => {
		const { connection, lastDisconnect, qr } = update;

		// The raw QR string, so it can be turned into an image and scanned from a phone.
		if (qr && !state.creds.registered) log.info(`[pair] QR: ${qr}`);

		if (qr && !state.creds.registered && !pairingRequested && config.botNumber) {
			pairingRequested = true;
			void requestPairingCode(sock);
		}

		if (connection === 'open') {
			log.info(`[wa] connected as ${sock.user?.id ?? 'unknown'}`);
			if (!session.calls) {
				session.calls = createCallManager(sock);
				session.calls.on('error', (error) => log.error('[call] manager error:', error?.message ?? error));
				session.calls.on('incoming', (offer) => {
					log.info(`[call] incoming call from ${offer.from}${offer.isGroup ? ' (group)' : ''}, declining`);
					offer.reject().catch((error) => log.warn('[call] could not decline:', error?.message ?? error));
				});
				session.dj = new DJ({
					calls: session.calls,
					targetJid: jidFor(config.targetNumber),
					queue: new TrackQueue(),
					autoHangupWhenQueueEmpty: config.autoHangupWhenQueueEmpty,
					activeTimeoutMs: config.callActiveTimeoutMs,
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

async function main() {
	await mkdir(config.authDir, { recursive: true });
	await mkdir(config.mediaDir, { recursive: true });
	if (!config.targetNumber) {
		log.error('[config] TARGET_NUMBER (or OWNER_NUMBER) must be set: that is the number the bot calls');
		process.exit(1);
	}
	log.info(`[config] media folder: ${config.mediaDir}`);
	log.info(`[config] session folder: ${config.authDir}`);
	log.info(`[config] calling: ${jidFor(config.targetNumber)}`);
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
