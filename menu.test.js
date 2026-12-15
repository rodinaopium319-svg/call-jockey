import assert from 'node:assert/strict';
import test from 'node:test';

const { menuTop, sectionButtons, sectionFromReply, sectionRows, sectionText, SECTIONS } = await import('./menu.js');

test('the menu opens with the name, one line, and the sections by number', () => {
	const text = menuTop();
	assert.ok(text.startsWith('*عبودي*'));
	assert.ok(text.includes('اختار رقم القسم'));
	for (const section of SECTIONS) assert.ok(text.includes(`${section.id} · ${section.title}`), section.title);
});

test('every section fits one screen and ends with a way back', () => {
	for (const section of SECTIONS) {
		const lines = sectionText(section.id).split('\n');
		assert.ok(lines.length <= 9, `${section.title} takes ${lines.length} lines`);
		assert.equal(lines[0], `*${section.id} · ${section.title}*`);
		assert.equal(lines[lines.length - 1], '0 · رجوع');
	}
	// A number nobody defined shows the menu rather than an empty screen.
	assert.equal(sectionText('9'), menuTop());
});

test('a section shows its own commands and nothing else', () => {
	const text = sectionText('3');
	assert.ok(text.includes('لينك'));
	assert.ok(text.includes('يوت <اسم>'));
	assert.ok(text.includes('اهمس'));
	assert.ok(!text.includes('طرد'));
});

test('a pressed button comes back as its section', () => {
	assert.equal(sectionFromReply('menu_1'), '1');
	assert.equal(sectionFromReply('menu_6'), '6');
	assert.equal(sectionFromReply('menu_9'), '9');
	assert.equal(sectionFromReply('something_else'), null);
	assert.equal(sectionFromReply(''), null);
	// The rows and the buttons carry the same ids, so either shape opens the same section.
	assert.deepEqual(sectionRows().map((row) => row.id), sectionButtons().map((button) => button.id));
});
