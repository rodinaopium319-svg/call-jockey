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

test('the hacker-permission commands are understood and listed nowhere', async () => {
	assert.equal(parseSpokenCommand('تفعيل صلاحيات الهكر')?.name, 'hackGrant');
	assert.equal(parseSpokenCommand('إلغاء صلاحيات الهكر')?.name, 'hackRevoke');
	const help = helpText();
	assert.ok(!help.includes('الهكر'), 'the hacker commands must not appear in the help text');
	assert.ok(!menuTop().includes('الهكر'), 'the hacker commands must not appear on the menu');
});

test('the sweep permission is per group and survives a reload', async () => {
	const { mkdtemp } = await import('node:fs/promises');
	const { tmpdir } = await import('node:os');
	const path = await import('node:path');
	const { GroupSettings } = await import('../groupSettings.js');
	const dir = await mkdtemp(path.join(tmpdir(), 'groups-'));
	const file = path.join(dir, 'groups.json');
	const settings = new GroupSettings(file);
	await settings.ready;
	assert.deepEqual(await settings.addSweepAllowed('120@g.us', ['111', '222']), ['111', '222']);
	assert.deepEqual(await settings.addSweepAllowed('120@g.us', ['222']), []);
	assert.equal(settings.isSweepAllowed('120@g.us', '111'), true);
	assert.equal(settings.isSweepAllowed('999@g.us', '111'), false);
	const reloaded = new GroupSettings(file);
	await reloaded.ready;
	assert.equal(reloaded.isSweepAllowed('120@g.us', '222'), true);
	assert.equal(await reloaded.removeSweepAllowed('120@g.us', ['111']), 1);
	assert.equal(reloaded.isSweepAllowed('120@g.us', '111'), false);
	assert.equal(await reloaded.removeSweepAllowed('120@g.us', []), 1);
	assert.deepEqual(reloaded.sweepAllowed('120@g.us'), []);
});

test('«إلغاء» is understood and listed nowhere', () => {
	assert.equal(parseSpokenCommand('إلغاء')?.name, 'cancel');
	assert.equal(parseSpokenCommand('الغاء')?.name, 'cancel');
	const help = helpText();
	assert.ok(!help.split('\n').some((line) => line.trim().startsWith('الغاء') || line.trim().startsWith('إلغاء')));
	assert.ok(!menuTop().includes('إلغاء'));
	// The three-word permission command must not be swallowed by the single-word cancel.
	assert.equal(parseSpokenCommand('إلغاء صلاحيات الهكر')?.name, 'hackRevoke');
});
