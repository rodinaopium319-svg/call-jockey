import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/**
 * The menu was dead for an hour because index.js called menuRows() and menuButtons() without
 * importing them: every «منيو» threw, the heart landed, and nothing else came. Nothing caught it,
 * because the file is only loaded when the bot starts. This test reads the file and checks that
 * every menu and section helper it calls is actually imported.
 */
test('every menu helper index.js calls is imported', async () => {
	const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
	const imported = new Set();
	for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/menu\.js';/g)) {
		for (const name of match[1].split(',')) {
			const clean = name.trim().split(/\s+as\s+/).pop();
			if (clean) imported.add(clean);
		}
	}
	const defined = new Set([...source.matchAll(/(?:function|const|let)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
	const called = new Set([...source.matchAll(/\b(menu[A-Z]\w*|section[A-Z]\w*|command[A-Z]\w*)\s*\(/g)].map((m) => m[1]));
	const missing = [...called].filter((name) => !imported.has(name) && !defined.has(name));
	assert.deepEqual(missing, [], `index.js calls ${missing.join(', ')} but never imports them`);
});
