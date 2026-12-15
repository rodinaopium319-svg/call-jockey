import { config, numberFromJid } from './config.js';

/** The jids that identify whoever sent a message, in a group or in a direct chat. */
export function senderJids(message) {
	const key = message?.key ?? {};
	return [key.participant, key.participantAlt, key.senderPn, key.remoteJidAlt, key.remoteJid]
		.filter(Boolean)
		.filter((jid) => !String(jid).endsWith('@g.us'));
}

/** True for any of the owner's numbers or LIDs. */
export function isOwnerId(jid, ownerLid = null) {
	const digits = numberFromJid(jid);
	if (!digits) return false;
	if (config.ownerNumbers?.includes(digits)) return true;
	if (config.ownerNumber && digits === config.ownerNumber) return true;
	if (config.ownerLids.includes(digits)) return true;
	if (ownerLid && String(jid) === ownerLid) return true;
	return false;
}

/** True when the sender was promoted by the owner in this group. */
export function isPromoted(perms, groupJid, jids) {
	return jids.map((jid) => numberFromJid(jid)).filter(Boolean).some((id) => perms.has(groupJid, id));
}

/**
 * Whether the bot answers an incoming call.
 *
 * The owner everywhere. Anyone else only in a group where he is promoted at this moment, and only
 * for a group call: a private call is the owner's alone, so nobody reaches the audio by ringing the
 * bot instead of tapping the call link it posts in the group.
 */
export function mayAnswerCall({ perms, isGroup, groupJid, jids, isOwner }) {
	if (isOwner) return true;
	if (!isGroup || !groupJid) return false;
	return jids.map((jid) => numberFromJid(jid)).filter(Boolean).some((id) => perms.has(groupJid, id));
}

/** True when the sender is an admin of this group, given the group's participant list. */
export function isAdminIn(participants, jids) {
	const admins = (participants ?? [])
		.filter((participant) => participant?.admin === 'admin' || participant?.admin === 'superadmin')
		.map((participant) => numberFromJid(participant.id ?? participant.jid));
	return jids.some((jid) => admins.includes(numberFromJid(jid)));
}

/** True for a WhatsApp group jid (`1203...@g.us`) and nothing else. */
export function isGroupJid(value) {
	return /^\d+@g\.us$/.test(String(value ?? ''));
}
