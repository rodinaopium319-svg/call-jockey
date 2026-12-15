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
