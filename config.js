import path from 'node:path';

/** Digits only: WhatsApp wants an international number without "+" or spaces. */
export function digits(value) {
	return String(value ?? '').replace(/[^0-9]/g, '');
}

/** A phone number as a WhatsApp user jid. */
export function jidFor(number) {
	return `${digits(number)}@s.whatsapp.net`;
}

/** The peer to call: the LID when one is known, because WhatsApp refuses a call to a bare phone number. */
export function callJid() {
	return config.targetLid ? `${config.targetLid}@lid` : jidFor(config.targetNumber);
}

/** The number inside a jid, without the device part, as digits. */
export function numberFromJid(jid) {
	return digits(String(jid ?? '').split('@')[0].split(':')[0]);
}

const ownerNumbers = String(process.env.OWNER_NUMBERS || process.env.OWNER_NUMBER || '')
	.split(',')
	.map((value) => digits(value))
	.filter(Boolean);

const ownerLids = String(process.env.OWNER_LIDS || process.env.OWNER_LID || '')
	.split(',')
	.map((value) => digits(value))
	.filter(Boolean);

const bool = (value, fallback) => (value === undefined || value === '' ? fallback : !/^(0|false|no)$/i.test(value));

export const config = {
	/** Where the WhatsApp session is kept. Point it at the volume on a host. */
	authDir: process.env.AUTH_DIR || path.resolve('auth'),
	/** Where the audio files are. */
	mediaDir: process.env.MEDIA_DIR || path.resolve('media'),
	/** The bot's own number, used once to print the pairing code. */
	botNumber: digits(process.env.BOT_NUMBER),
	/** The number the bot calls. Defaults to the owner number. */
	targetNumber: digits(process.env.TARGET_NUMBER) || ownerNumbers[0] || '',
	/** Only these numbers can send commands (the bot's own chat with itself also works). */
	ownerNumber: ownerNumbers[0] || '',
	/** Every number that counts as the owner: he uses more than one phone. */
	ownerNumbers,
	/** Extra ids that also count as the owner: WhatsApp sometimes addresses his chat by LID, not by phone number. */
	ownerLids,
	/** The LID to dial, when calls have to go to an id rather than a phone number. */
	targetLid: digits(process.env.TARGET_LID) || ownerLids[0] || '',
	prefix: process.env.COMMAND_PREFIX || '!',
	/** Ask WhatsApp for an 8-character pairing code instead of scanning the QR. Off by default. */
	pairWithCode: bool(process.env.PAIR_WITH_CODE, false),
	/** How long to wait for the other side to answer. */
	callActiveTimeoutMs: Number(process.env.CALL_ACTIVE_TIMEOUT_MS || 45_000),
	/** Hang up when the last queued file has finished. */
	autoHangupWhenQueueEmpty: bool(process.env.AUTO_HANGUP_WHEN_QUEUE_EMPTY, true),
	/** Where the per-group promotions are kept. Sits next to the session, on the volume. */
	permsFile: process.env.PERMS_FILE || path.join(path.dirname(process.env.AUTH_DIR || path.resolve('auth')), 'permissions.json'),
	/** Where the per-group switches are kept, next to the promotions. */
	groupSettingsFile: process.env.GROUP_SETTINGS_FILE || path.join(path.dirname(process.env.AUTH_DIR || path.resolve('auth')), 'groups.json'),
	/** Let a group's own admins command the bot, without being promoted by the owner. */
	adminsCanCommand: bool(process.env.ADMINS_CAN_COMMAND, false),
	/** How long to wait for a group call to become active. */
	groupActiveTimeoutMs: Number(process.env.GROUP_ACTIVE_TIMEOUT_MS || 120_000),
	/**
	 * Helper mode: this instance stays silent. It answers no command, reacts to nothing, deletes
	 * nothing, refuses calls, and only runs the internal API work the main instance asks for. Two
	 * devices on one number otherwise both answer every message.
	 */
	helperMode: bool(process.env.HELPER_MODE, false),
	/**
	 * Dial by itself when a song is requested and no call is up. Off: the bot only reaches a call
	 * someone else started (it answered) or one the owner asked for with «لينك».
	 */
	autoDialOnPlay: bool(process.env.AUTO_DIAL_ON_PLAY, false),
	/** Reply to commands in the chat. */
	replyInChat: bool(process.env.REPLY_IN_CHAT, true),
};
