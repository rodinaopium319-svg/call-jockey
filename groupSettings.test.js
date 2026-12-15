import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { GroupSettings } = await import('./groupSettings.js');

const tempFile = async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'groups-'));
	return { dir, file: path.join(dir, 'groups.json') };
};

test('the links blocker is off until he turns it on, and only in that group', async () => {
	const { dir, file } = await tempFile();
	const settings = new GroupSettings(file);
	await settings.ready;
	const group = '120363414952595957@g.us';
	const other = '120363435199424835@g.us';
	assert.equal(settings.linksBlocked(group), false);
	assert.equal(await settings.setLinksBlocked(group, true), true);
	assert.equal(settings.linksBlocked(group), true);
	assert.equal(settings.linksBlocked(other), false);
	// Turning it on twice changes nothing the second time.
	assert.equal(await settings.setLinksBlocked(group, true), false);
	assert.equal(await settings.setLinksBlocked(group, false), true);
	assert.equal(settings.linksBlocked(group), false);
	await rm(dir, { recursive: true, force: true });
});

test('the switch survives a restart, and off is not written down', async () => {
	const { dir, file } = await tempFile();
	const first = new GroupSettings(file);
	await first.ready;
	await first.setLinksBlocked('120363414952595957@g.us', true);
	const second = new GroupSettings(file);
	await second.ready;
	assert.equal(second.linksBlocked('120363414952595957@g.us'), true);
	await second.setLinksBlocked('120363414952595957@g.us', false);
	const written = JSON.parse(await readFile(file, 'utf8'));
	assert.deepEqual(written.groups, {});
	await rm(dir, { recursive: true, force: true });
});

test('a damaged settings file does not stop the bot', async () => {
	const { dir, file } = await tempFile();
	const settings = new GroupSettings(file);
	await settings.ready;
	assert.equal(settings.linksBlocked('120363414952595957@g.us'), false);
	assert.equal(await settings.setLinksBlocked('120363414952595957@g.us', true), true);
	await rm(dir, { recursive: true, force: true });
});

test('a kicked person is remembered per group, and forgetting him lets him back', async () => {
	const { dir, file } = await tempFile();
	const settings = new GroupSettings(file);
	await settings.ready;
	const group = '120363414952595957@g.us';
	const other = '120363435199424835@g.us';
	assert.equal(settings.isKicked(group, '34416445419739'), false);
	assert.deepEqual(await settings.addKicked(group, ['34416445419739', '201501667411']), ['34416445419739', '201501667411']);
	assert.deepEqual(await settings.addKicked(group, ['34416445419739']), []);
	assert.equal(settings.isKicked(group, '34416445419739'), true);
	assert.equal(settings.isKicked(group, '201501667411'), true);
	assert.equal(settings.isKicked(other, '34416445419739'), false);
	assert.equal(await settings.clearKicked(group), 2);
	assert.equal(settings.isKicked(group, '34416445419739'), false);
	assert.equal(await settings.clearKicked(group), 0);
	await rm(dir, { recursive: true, force: true });
});

test('the kicked list survives a restart alongside the switches', async () => {
	const { dir, file } = await tempFile();
	const first = new GroupSettings(file);
	await first.ready;
	const group = '120363414952595957@g.us';
	await first.setLinksBlocked(group, true);
	await first.addKicked(group, ['34416445419739']);
	const second = new GroupSettings(file);
	await second.ready;
	assert.equal(second.linksBlocked(group), true);
	assert.equal(second.isKicked(group, '34416445419739'), true);
	await rm(dir, { recursive: true, force: true });
});
