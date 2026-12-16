import assert from 'node:assert/strict';
import test from 'node:test';

const {
	commandFromAction,
	menuButtons,
	menuRows,
	menuTop,
	sectionBody,
	sectionButtons,
	sectionFromReply,
	sectionRows,
	sectionText,
	SECTIONS,
} = await import('./menu.js');

test('the menu opens with the name, one line, and the sections', () => {
	const text = menuTop();
	assert.ok(text.startsWith('*عبودي*'));
	assert.ok(text.includes('اختار رقم القسم'));
	for (const section of SECTIONS) assert.ok(text.includes(`${section.id} · ${section.title}`), section.title);
	assert.equal(menuRows().length, SECTIONS.length);
	assert.equal(menuButtons().length, SECTIONS.length);
});

test('every section fits one screen and has a way back', () => {
	for (const section of SECTIONS) {
		const body = sectionBody(section.id);
		assert.ok(body.startsWith(`*${section.id} · ${section.title}*`));
		assert.ok(body.endsWith('0 · رجوع'));
		assert.ok(body.split('\n').length <= 8, `${section.title} takes ${body.split('\n').length} lines`);
		const rows = sectionRows(section.id);
		assert.equal(rows[rows.length - 1].id, 'menu_0');
		assert.equal(rows.length, section.actions.length + 1);
	}
});

test('a section row runs that section command, and nothing else', () => {
	assert.equal(commandFromAction('act_1_0'), 'سكب');
	assert.equal(commandFromAction('act_2_0'), 'علي الصوت');
	assert.equal(commandFromAction('act_5_2'), 'منع جهات الاتصال');
	assert.equal(commandFromAction('act_6_1'), 'قائمة المشرفين');
	assert.equal(commandFromAction('act_9_0'), null);
	assert.equal(commandFromAction('menu_1'), null);
	// Every action in every section is a command the bot actually knows.
	for (const section of SECTIONS) {
		for (const [index, command] of section.actions.entries()) {
			assert.equal(commandFromAction(`act_${section.id}_${index}`), command);
		}
	}
});

test('commands that need a value are written, not made into buttons', () => {
	const body = sectionBody('1');
	assert.ok(body.includes('شغل <اسم الأغنية>'));
	assert.ok(!sectionRows('1').some((row) => row.title.includes('<')), 'no button asks for a value');
	// The text fallback still lists everything, for clients with no buttons at all.
	const plain = sectionText('4');
	assert.ok(plain.includes('تنزيل جميع الادمن'));
	assert.ok(plain.includes('طرد (رد على حد)'));
});

test('a pressed row comes back as its section or its command', () => {
	assert.equal(sectionFromReply('menu_1'), '1');
	assert.equal(sectionFromReply('menu_0'), '0');
	assert.equal(sectionFromReply('act_1_0'), null);
	assert.deepEqual(sectionRows('3').map((row) => row.id), ['act_3_0', 'menu_0']);
	assert.deepEqual(sectionButtons('3').map((button) => button.id), sectionRows('3').map((row) => row.id));
});
