import assert from 'node:assert/strict';
import test from 'node:test';
import { PendingWhisper, buildWhisperProto, quotedFrom, whisperFailureReason, whisperMessageId, whisperText } from './whisper.js';
import { normalizeArabic } from './queue.js';
import { parseSpokenCommand } from './commands.js';

const quoted = { participant: '111222333@lid', stanzaId: 'ABC123', message: { conversation: 'hi' } };

test('a whisper quotes the replied-to message', () => {
	const proto = buildWhisperProto('الهمسة', quoted);
	assert.equal(proto.extendedTextMessage.text, 'الهمسة');
	assert.equal(proto.extendedTextMessage.contextInfo.stanzaId, 'ABC123');
	assert.equal(proto.extendedTextMessage.contextInfo.participant, '111222333@lid');
	assert.deepEqual(proto.extendedTextMessage.contextInfo.quotedMessage, { conversation: 'hi' });
});

test('the quoted message comes out of the command context', () => {
	const message = {
		extendedTextMessage: {
			text: 'اهمس ازيك',
			contextInfo: { stanzaId: 'ABC123', participant: '111222333@lid', quotedMessage: { conversation: 'hi' } },
		},
	};
	assert.deepEqual(quotedFrom(message), quoted);
	assert.equal(quotedFrom({ conversation: 'اهمس' }), null);
	assert.equal(quotedFrom(undefined), null);
});

test('whisper ids look like message ids', () => {
	const id = whisperMessageId('201550695183:1@s.whatsapp.net');
	assert.match(id, /^[A-Z0-9]{16,}$/);
	assert.notEqual(whisperMessageId('x'), whisperMessageId('x'));
});

test('failures are explained in one short Arabic line', () => {
	assert.match(whisperFailureReason(Object.assign(new Error('some receivers are no longer participants of the group'), { output: { statusCode: 409 } })), /مش في الجروب/);
	assert.match(whisperFailureReason(Object.assign(new Error('no receivers given for a group direct send'), { output: { statusCode: 400 } })), /مش لاقي الشخص/);
	assert.match(whisperFailureReason(Object.assign(new Error('could not encrypt the message for every receiver'), { output: { statusCode: 500 } })), /مش قادر أوصل/);
	assert.match(whisperFailureReason(new Error('boom')), /واتساب رفض الرسالة: boom/);
});

test('اهمس parses with the text on the same line or the next', () => {
	assert.equal(parseSpokenCommand('اهمس ازيك يا صاحبي').query, 'ازيك يا صاحبي');
	assert.equal(parseSpokenCommand('اهمس\nسطر اول\nسطر تاني').query, 'سطر اول\nسطر تاني');
	assert.equal(parseSpokenCommand('!اهمس همسة').query, 'همسة');
	assert.equal(parseSpokenCommand('اهمس').query, '');
});

test('the whisper says who it is from', () => {
	assert.equal(whisperText('Abdalla', 'ازيك'), 'من Abdalla: ازيك');
	assert.equal(whisperText('  ', 'ازيك'), 'من حد: ازيك');
	assert.equal(whisperText(undefined, 'نص'), 'من حد: نص');
});

test('two people can wait at the same time without touching each other', () => {
	const pending = new PendingWhisper({ ttlMs: 5000 });
	pending.start({ keys: ['111@lid', '2011@s.whatsapp.net'], target: 'a@lid' });
	pending.start({ keys: ['222@lid'], target: 'b@lid' });
	assert.equal(pending.peek('111@lid').target, 'a@lid');
	assert.equal(pending.peek('2011@s.whatsapp.net').target, 'a@lid');
	assert.equal(pending.peek('222@lid').target, 'b@lid');
	assert.equal(pending.peek('333@lid'), null);
	// One person taking his own leaves the other waiting.
	assert.equal(pending.take('2011@s.whatsapp.net').target, 'a@lid');
	assert.equal(pending.peek('111@lid'), null);
	assert.equal(pending.peek('222@lid').target, 'b@lid');
});

test('the same person asking twice replaces his own whisper only', () => {
	const pending = new PendingWhisper({ ttlMs: 5000 });
	pending.start({ keys: ['111@lid'], target: 'a@lid' });
	pending.start({ keys: ['222@lid'], target: 'b@lid' });
	const replaced = pending.start({ keys: ['111@lid', '2011@s.whatsapp.net'], target: 'c@lid' });
	assert.equal(replaced.target, 'a@lid');
	assert.equal(pending.peek('2011@s.whatsapp.net').target, 'c@lid');
	assert.equal(pending.peek('222@lid').target, 'b@lid');
});

test('a whisper expires for its own person, and cancelling works', async () => {
	const expired = [];
	const pending = new PendingWhisper({ ttlMs: 40, onExpire: (entry) => expired.push(entry.target) });
	pending.start({ keys: ['111@lid'], target: 'a@lid' });
	pending.start({ keys: ['222@lid'], target: 'b@lid' });
	assert.equal(pending.cancel('111@lid'), true);
	assert.equal(pending.cancel('111@lid'), false);
	assert.equal(pending.peek('222@lid').target, 'b@lid');
	await new Promise((resolve) => setTimeout(resolve, 90));
	assert.deepEqual(expired, ['b@lid']);
	assert.equal(pending.peek('222@lid'), null);
});

test('the cancel words are recognised however he types them', () => {
	const cancel = /^(الغاء|الغي|cancel)$/;
	for (const word of ['الغاء', 'إلغاء', 'الغي', 'cancel']) {
		assert.equal(cancel.test(normalizeArabic(word)), true, word);
	}
	assert.equal(cancel.test(normalizeArabic('شغل اغنية')), false);
});
