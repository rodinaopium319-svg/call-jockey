import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.OWNER_NUMBER = '201141706613';
process.env.OWNER_LID = '9501222674466';

const { Permissions } = await import('./perms.js');
const { isAdminIn, isGroupJid, isOwnerId, isPromoted, mayAnswerCall, senderJids } = await import('./access.js');
const { parseSpokenCommand, runCommand } = await import('./commands.js');

const GROUP_A = '120363000000000001@g.us';
const GROUP_B = '120363000000000002@g.us';

test('a promotion counts in its own group only', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	try {
		const perms = new Permissions(path.join(dir, 'permissions.json'));
		await perms.add(GROUP_A, ['111222333']);
		assert.equal(perms.has(GROUP_A, '111222333'), true);
		assert.equal(perms.has(GROUP_B, '111222333'), false);
		assert.deepEqual(perms.list(GROUP_A), ['111222333']);
		assert.deepEqual(perms.list(GROUP_B), []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('promotions survive a restart', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	try {
		const file = path.join(dir, 'permissions.json');
		const first = new Permissions(file);
		await first.add(GROUP_A, ['111222333']);
		await first.add(GROUP_B, ['444555666']);
		const second = new Permissions(file);
		await second.ready;
		assert.equal(second.has(GROUP_A, '111222333'), true);
		assert.equal(second.has(GROUP_B, '444555666'), true);
		assert.equal(second.has(GROUP_A, '444555666'), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('revoking works and leaves the other group alone', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	try {
		const perms = new Permissions(path.join(dir, 'permissions.json'));
		await perms.add(GROUP_A, ['111222333']);
		await perms.add(GROUP_B, ['111222333']);
		assert.deepEqual(await perms.remove(GROUP_A, ['111222333']), ['111222333']);
		assert.equal(perms.has(GROUP_A, '111222333'), false);
		assert.equal(perms.has(GROUP_B, '111222333'), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a promoted id counts for answering a direct call, in any group', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	try {
		const perms = new Permissions(path.join(dir, 'permissions.json'));
		await perms.add(GROUP_A, ['111222333']);
		assert.equal(perms.hasAnywhere('111222333'), true);
		assert.equal(perms.hasAnywhere('999888777'), false);
		assert.equal(perms.hasAnywhere(''), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('only a real group jid is treated as a group', () => {
	assert.equal(isGroupJid('120363414952595957@g.us'), true);
	assert.equal(isGroupJid('9501222674466@lid'), false);
	assert.equal(isGroupJid('201141706613@s.whatsapp.net'), false);
	assert.equal(isGroupJid(undefined), false);
});

test('the owner is recognised by number and by LID, and nobody else is', () => {
	assert.equal(isOwnerId('201141706613@s.whatsapp.net'), true);
	assert.equal(isOwnerId('9501222674466@lid'), true);
	assert.equal(isOwnerId('111222333@lid'), false);
	assert.equal(isOwnerId(''), false);
});

test('a group sender is identified by the participant, never by the group', () => {
	const jids = senderJids({ key: { remoteJid: GROUP_A, participant: '111222333@lid', fromMe: false } });
	assert.deepEqual(jids, ['111222333@lid']);
	assert.equal(isPromoted({ has: (group, id) => group === GROUP_A && id === '111222333' }, GROUP_A, jids), true);
	assert.equal(isPromoted({ has: () => false }, GROUP_A, jids), false);
});

test('group admins are only trusted when the setting says so', () => {
	const participants = [
		{ id: '111222333@lid', admin: 'superadmin' },
		{ id: '444555666@lid', admin: null },
	];
	assert.equal(isAdminIn(participants, ['111222333@lid']), true);
	assert.equal(isAdminIn(participants, ['444555666@lid']), false);
	assert.equal(isAdminIn(undefined, ['111222333@lid']), false);
});

test('only the owner can promote, and a promotion is written for that group', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	try {
		const perms = new Permissions(path.join(dir, 'permissions.json'));
		const base = {
			perms,
			groupJid: GROUP_A,
			mentions: ['111222333@lid'],
			resolveIds: async (jid) => [String(jid).split('@')[0]],
		};
		const refused = await runCommand({
			command: { name: 'promote', args: [], query: '' },
			dj: {},
			mediaDir: dir,
			context: { ...base, isOwner: false },
		});
		assert.match(refused, /صاحب البوت/);
		assert.equal(perms.has(GROUP_A, '111222333'), false);

		const done = await runCommand({
			command: { name: 'promote', args: [], query: '' },
			dj: {},
			mediaDir: dir,
			context: { ...base, isOwner: true },
		});
		assert.match(done, /بقى يقدر يشغل/);
		assert.equal(perms.has(GROUP_A, '111222333'), true);
		assert.equal(perms.has(GROUP_B, '111222333'), false);

		const revoked = await runCommand({
			command: { name: 'demote', args: [], query: '' },
			dj: {},
			mediaDir: dir,
			context: { ...base, isOwner: true },
		});
		assert.match(revoked, /تم شيل/);
		assert.equal(perms.has(GROUP_A, '111222333'), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('revoking takes effect on the same running instance, at once', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	const file = path.join(dir, 'permissions.json');
	const perms = new Permissions(file);
	await perms.ready;
	const group = '120363414952595957@g.us';
	const other = '120363435199424835@g.us';
	await perms.add(group, ['34416445419739']);
	assert.equal(perms.has(group, '34416445419739'), true);
	await perms.remove(group, ['34416445419739']);
	assert.equal(perms.has(group, '34416445419739'), false);
	assert.equal(perms.hasAnywhere('34416445419739'), false);
	assert.equal(perms.has(other, '34416445419739'), false);
	await rm(dir, { recursive: true, force: true });
});

test('a call is answered for the owner anywhere, and for a promoted person only in his group', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'perms-'));
	const perms = new Permissions(path.join(dir, 'permissions.json'));
	await perms.ready;
	const group = '120363414952595957@g.us';
	const other = '120363435199424835@g.us';
	await perms.add(group, ['34416445419739']);
	const him = ['34416445419739@lid'];

	assert.equal(mayAnswerCall({ perms, isGroup: false, groupJid: null, jids: ['9501222674466@lid'], isOwner: true }), true);
	assert.equal(mayAnswerCall({ perms, isGroup: false, groupJid: null, jids: him, isOwner: false }), false);
	assert.equal(mayAnswerCall({ perms, isGroup: true, groupJid: group, jids: him, isOwner: false }), true);
	assert.equal(mayAnswerCall({ perms, isGroup: true, groupJid: other, jids: him, isOwner: false }), false);
	assert.equal(mayAnswerCall({ perms, isGroup: true, groupJid: null, jids: him, isOwner: false }), false);
	await perms.remove(group, ['34416445419739']);
	assert.equal(mayAnswerCall({ perms, isGroup: true, groupJid: group, jids: him, isOwner: false }), false);
	await rm(dir, { recursive: true, force: true });
});

test('the group admin words are read the way he types them', async () => {
	const { parseSpokenCommand } = await import('./commands.js');
	const cases = [
		['منع روابط', 'linksOn'],
		['مانع روابط', 'linksOn'],
		['شغل روابط', 'linksOff'],
		['شغل الروابط', 'linksOff'],
		['فتح الروابط', 'linksOff'],
		['فتح الينكات', 'linksOff'],
		['الغاء منع الروابط', 'linksOff'],
		['شغل جهات الاتصال', 'contactsOff'],
		['فتح الجهات الاتصال', 'contactsOff'],
		['اقفل مانع الروابط', 'linksOff'],
		['اقفل الجروب', 'groupClose'],
		['افتح الجروب', 'groupOpen'],
		['طرد', 'kick'],
		['اطرد', 'kick'],
		['رفع ادمن', 'adminUp'],
		['تنزيل ادمن', 'adminDown'],
		['شيل ادمن', 'adminDown'],
		['تنزيل جميع الادمن', 'demoteAll'],
		['تنزيل كل الادمن', 'demoteAll'],
		['قائمة المشرفين', 'adminList'],
		['قائمة الادمن', 'adminList'],
	];
	for (const [text, name] of cases) {
		assert.equal(parseSpokenCommand(text)?.name, name, text);
	}
	// The old meanings still hold: «اقفل» alone stops the music, «كتم» mutes the volume.
	assert.equal(parseSpokenCommand('اقفل')?.name, 'stop');
	assert.equal(parseSpokenCommand('كتم')?.name, 'mute');
});
