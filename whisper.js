import { generateMessageIDV2 } from 'baileys';

/**
 * A whisper: a group message only one participant can read.
 *
 * Baileys' relayMessage takes `groupDirectReceivers` and then encrypts the payload for those
 * devices only, with an empty `<enc type="skmsg">` in the stanza (WhatsApp Web's own shape for a
 * group direct send). The other members are never named, so they never get anything to decrypt.
 */
export function buildWhisperProto(text, quoted) {
	return {
		extendedTextMessage: {
			text,
			contextInfo: {
				stanzaId: quoted?.stanzaId,
				participant: quoted?.participant,
				quotedMessage: quoted?.message,
			},
		},
	};
}

/** A fresh message id, the same shape the socket uses for its own sends. */
export const whisperMessageId = (userId) => generateMessageIDV2(userId);

/**
 * The whisper text, saying who it is from.
 *
 * It goes out from the bot's number, so the text has to carry the human's name itself.
 */
export function whisperText(name, text) {
	const who = String(name ?? '').trim() || 'حد';
	return `من ${who}: ${text}`;
}

/** The quoted message a whisper should reply to, taken from the command's own context. */
export function quotedFrom(message) {
	const context = message?.extendedTextMessage?.contextInfo
		?? message?.imageMessage?.contextInfo
		?? message?.videoMessage?.contextInfo
		?? message?.documentMessage?.contextInfo
		?? null;
	if (!context?.quotedMessage || !context?.stanzaId || !context?.participant) return null;
	return {
		participant: context.participant,
		stanzaId: context.stanzaId,
		message: context.quotedMessage,
	};
}

/** One short Arabic line for why a whisper did not go out. */
export function whisperFailureReason(error) {
	const status = error?.output?.statusCode ?? error?.statusCode;
	const text = String(error?.message ?? error ?? '');
	if (status === 409 || /no longer participants/i.test(text)) return 'الشخص ده مش في الجروب خلاص.';
	if (status === 400 || /no receivers given/i.test(text)) return 'مش لاقي الشخص ده في الجروب.';
	if (status === 500 || /could not encrypt/i.test(text)) return 'مش قادر أوصل الرسالة للشخص ده.';
	if (/not-authorized|forbidden|unauthorized/i.test(text)) return 'واتساب رفض الرسالة.';
	return `واتساب رفض الرسالة: ${text}`;
}


/**
 * The whisper waiting for its text.
 *
 * The command alone in a group leaks nothing; the text arrives in a private message and is then
 * delivered into the group for one person only. One at a time, cancelled by hand or by the clock.
 */
export class PendingWhisper {
	constructor({ ttlMs = Number(process.env.WHISPER_TTL_MS || 5 * 60_000), onExpire = () => {} } = {}) {
		this.ttlMs = ttlMs;
		this.onExpire = onExpire;
		this.entry = null;
		this.timer = null;
	}

	/** Remembers a new whisper; returns the one it replaced, if any. */
	start(entry) {
		const previous = this.entry;
		this.clearTimer();
		this.entry = { ...entry, at: Date.now() };
		this.timer = setTimeout(() => {
			const expired = this.entry;
			this.entry = null;
			this.timer = null;
			if (expired) this.onExpire(expired);
		}, this.ttlMs);
		this.timer.unref?.();
		return previous;
	}

	peek() {
		return this.entry;
	}

	/** Takes the whisper and forgets it, so a second message cannot be delivered as well. */
	take() {
		const entry = this.entry;
		this.entry = null;
		this.clearTimer();
		return entry;
	}

	cancel() {
		const had = Boolean(this.entry);
		this.entry = null;
		this.clearTimer();
		return had;
	}

	clearTimer() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}
}
