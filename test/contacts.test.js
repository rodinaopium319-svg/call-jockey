import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSpokenCommand } from '../commands.js';
import { GroupSettings } from '../groupSettings.js';

test('the contact-card commands are understood the way he writes them', () => {
	assert.equal(parseSpokenCommand('منع جهات الاتصال')?.name, 'contactsOn');
	assert.equal(parseSpokenCommand('منع الكونتاكت')?.name, 'contactsOn');
	assert.equal(parseSpokenCommand('شغل جهات الاتصال')?.name, 'contactsOff');
	assert.equal(parseSpokenCommand('شغل الكونتاكت')?.name, 'contactsOff');
	assert.equal(parseSpokenCommand('تفعيل جهات الاتصال')?.name, 'contactsOff');
});

test('the contact switch is kept per group and survives a reload', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'groups-'));
	const file = path.join(dir, 'groups.json');
	const settings = new GroupSettings(file);
	await settings.ready;
	assert.equal(await settings.setContactsBlocked('120@g.us', true), true);
	assert.equal(await settings.setContactsBlocked('120@g.us', true), false);
	const reloaded = new GroupSettings(file);
	await reloaded.ready;
	assert.equal(reloaded.contactsBlocked('120@g.us'), true);
	assert.equal(reloaded.contactsBlocked('999@g.us'), false);
	assert.equal(await reloaded.setContactsBlocked('120@g.us', false), true);
	assert.equal(reloaded.contactsBlocked('120@g.us'), false);
});
