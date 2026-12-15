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
	// Any kind of reply can carry a quoted message: text, image, video, sticker, audio, a document.
	const context = message && typeof message === 'object'
		? Object.values(message).map((part) => part?.contextInfo).find((info) => info?.quotedMessage && info?.stanzaId && info?.participant)
		: null;
	if (!context) return null;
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
/**
 * The whispers waiting for their text, one per person.
 *
 * Each entry is filed under every jid its sender appears as, because the same person is a LID in one
 * place and a phone number in another. Two people can wait at the same time; neither can fill or
 * cancel the other's, and the prompt goes to the person who asked, never to the owner.
 */
export class PendingWhisper {
	constructor({ ttlMs = Number(process.env.WHISPER_TTL_MS || 5 * 60_000), onExpire = () => {} } = {}) {
		this.ttlMs = ttlMs;
		this.onExpire = onExpire;
		this.entries = new Map();
	}

	/** Remembers a whisper for these jids; returns the same person's previous one, if any. */
	start({ keys, ...rest }) {
		const aliases = [...new Set((keys ?? []).filter(Boolean))];
		if (!aliases.length) return null;
		const previous = this.peek(aliases[0]);
		if (previous) this.forget(previous);
		const entry = { ...rest, keys: aliases, at: Date.now(), timer: null };
		entry.timer = setTimeout(() => {
			if (this.entries.get(aliases[0]) !== entry) return;
			this.forget(entry);
			this.onExpire(entry);
		}, this.ttlMs);
		entry.timer.unref?.();
		for (const key of aliases) this.entries.set(key, entry);
		return previous;
	}

	/** The whisper waiting for this jid, if it has not timed out. */
	peek(key) {
		const entry = key ? this.entries.get(key) : null;
		if (!entry) return null;
		if (Date.now() - entry.at >= this.ttlMs) {
			this.forget(entry);
			return null;
		}
		return entry;
	}

	/** Takes the whisper and forgets it, so a second message cannot be delivered as well. */
	take(key) {
		const entry = this.peek(key);
		if (entry) this.forget(entry);
		return entry;
	}

	cancel(key) {
		const entry = this.peek(key);
		if (!entry) return false;
		this.forget(entry);
		return true;
	}

	forget(entry) {
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = null;
		for (const key of entry.keys) {
			if (this.entries.get(key) === entry) this.entries.delete(key);
		}
	}
}
