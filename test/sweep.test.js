import { test } from 'node:test';
import assert from 'node:assert/strict';
import { helpText, parseSpokenCommand } from '../commands.js';
import { SECTIONS, menuTop } from '../menu.js';

test('«صفي» is understood but listed nowhere', () => {
	assert.equal(parseSpokenCommand('صفي')?.name, 'sweep');
	const help = helpText();
	assert.ok(!help.includes('صفي'), 'the sweep command must not appear in the help text');
	assert.ok(!menuTop().includes('صفي'), 'the sweep command must not appear on the menu');
	for (const section of SECTIONS) {
		assert.ok(!section.actions.some((action) => action.includes('صفي')), `section ${section.id} lists it`);
		assert.ok(!section.needsValue.some((value) => value.includes('صفي')), `section ${section.id} lists it`);
	}
});
