import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpokenCommand } from '../commands.js';
import { SECTIONS, sectionRows } from '../menu.js';

/** WhatsApp shows three reply buttons at most, so a section never carries more than three. */
test('no section has more buttons than WhatsApp shows', () => {
	for (const section of SECTIONS) {
		assert.ok(section.actions.length <= 3, `section ${section.id} has ${section.actions.length} buttons`);
		assert.ok(sectionRows(section.id).length <= 4, `section ${section.id} has too many rows`);
	}
});

/** Every button runs a command the parser knows, and every typed hint names one too. */
test('every menu line names a command the bot understands', () => {
	const known = new Set([
		'play', 'skip', 'stop', 'status', 'link', 'volume', 'louder', 'quieter', 'mute', 'whisper', 'send', 'help',
		'menu', 'kick', 'adminUp', 'adminDown', 'demoteAll', 'adminList', 'groupClose', 'groupOpen', 'linksOn',
		'linksOff', 'contactsOn', 'contactsOff', 'clearKicked', 'sweep', 'cancel', 'sticker', 'tiktok', 'promote', 'demote',
	]);
	for (const section of SECTIONS) {
		for (const action of section.actions) {
			const parsed = parseSpokenCommand(action);
			assert.ok(parsed && known.has(parsed.name), `button «${action}» in section ${section.id} runs nothing`);
		}
		for (const line of section.needsValue) {
			const words = line.replace(/\(.*?\)/g, '').replace(/<.*?>/g, '').trim();
			const parsed = parseSpokenCommand(words);
			assert.ok(parsed && known.has(parsed.name), `hint «${line}» in section ${section.id} names no command`);
		}
	}
});

/** The commands that need nothing but a tap all have a button somewhere. */
test('every tap-only command has a button in the menu', () => {
	const buttons = SECTIONS.flatMap((section) => section.actions.map((action) => parseSpokenCommand(action)?.name));
	const tapOnly = ['skip', 'stop', 'status', 'louder', 'quieter', 'mute', 'link', 'demoteAll', 'groupClose', 'groupOpen',
		'linksOn', 'linksOff', 'contactsOn', 'contactsOff', 'adminList', 'clearKicked', 'cancel', 'help'];
	const missing = tapOnly.filter((name) => !buttons.includes(name));
	assert.deepEqual(missing, []);
});
