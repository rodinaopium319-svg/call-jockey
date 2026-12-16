import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpokenCommand } from '../commands.js';

test('the ways he asks for a call all mean the same command', () => {
	for (const phrase of ['لينك', 'اتصل', 'رن', 'كلمني', 'اتصل عليا']) {
		assert.equal(parseSpokenCommand(phrase)?.name, 'link', `«${phrase}» is not a call request`);
	}
});
