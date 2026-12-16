/**
 * The menu, as sections of real buttons.
 *
 * Each section is one screen: a short title, the commands that need a value written as text (there is
 * no button that can carry "the name of the song"), and a row for every command that needs nothing
 * but a tap. Row ids are positional (`act_<section>_<index>`) so no Arabic command text travels in an
 * id, and the command a row runs is read from this table.
 */
export const SECTIONS = [
	{
		id: '1',
		title: 'تشغيل',
		hint: 'شغل · سكب · وقف · حالة',
		needsValue: ['شغل <اسم الأغنية>'],
		actions: ['سكب', 'وقف', 'حالة'],
	},
	{
		id: '2',
		title: 'الصوت',
		hint: 'علي · وطي · صوت · كتم',
		needsValue: ['صوت 150'],
		actions: ['علي الصوت', 'وطي الصوت', 'كتم'],
	},
	{
		id: '3',
		title: 'المكالمة والهمس',
		hint: 'لينك · يوت · اهمس',
		needsValue: ['يوت <اسم>', 'اهمس (رد على رسالة)'],
		actions: ['لينك'],
	},
	{
		id: '4',
		title: 'الإدارة',
		hint: 'طرد · ادمن · قفل الجروب',
		needsValue: ['طرد (رد على حد)', 'رفع ادمن (رد على حد)', 'تنزيل ادمن (رد على حد)'],
		actions: ['تنزيل جميع الادمن', 'اقفل الجروب', 'افتح الجروب'],
	},
	{
		id: '5',
		title: 'الروابط والكروت',
		hint: 'منع روابط · شغل روابط · جهات الاتصال',
		needsValue: [],
		actions: ['منع روابط', 'شغل روابط', 'منع جهات الاتصال'],
	},
	{
		id: '6',
		title: 'المشرفين',
		hint: 'قائمة المشرفين · مسح المطرودين',
		needsValue: [],
		actions: ['تفعيل جهات الاتصال', 'قائمة المشرفين', 'مسح المطرودين'],
	},
	{
		id: '7',
		title: 'الاستيكر',
		hint: 'صورة أو فيديو',
		needsValue: ['استيكر (ابعت صورة أو فيديو، أو رد على صورة)'],
		actions: [],
	},
	{
		id: '8',
		title: 'أوامر إضافية',
		hint: 'الغاء · مساعدة · تيك توك',
		needsValue: ['تيك توك <لينك>'],
		actions: ['الغاء', 'مساعدة'],
	},
];

/** The first screen: the name, one line, then the sections by number. */
export function menuTop() {
	return [
		'*عبودي* 🎵',
		'انا اصنع و انت تستخدم #عبوووودي ♥',
		'اختار رقم القسم.',
		'',
		...SECTIONS.map((section) => `${section.id} · ${section.title}`),
	].join('\n');
}

export function sectionById(id) {
	return SECTIONS.find((section) => section.id === String(id ?? '').trim()) ?? null;
}

/** The body of a section: the title, what needs typing, and how to go back. */
export function sectionBody(id) {
	const section = sectionById(id);
	if (!section) return menuTop();
	const lines = [`*${section.id} · ${section.title}*`];
	if (section.needsValue.length > 0) lines.push(...section.needsValue.map((line) => `✍️ ${line}`));
	if (section.actions.length === 0) lines.push('✍️ مفيش أزرار هنا، ابعت الميديا على طول');
	lines.push('0 · رجوع');
	return lines.join('\n');
}

/** The section as text, for clients that show no buttons at all. */
export function sectionText(id) {
	const section = sectionById(id);
	if (!section) return menuTop();
	return [`*${section.id} · ${section.title}*`, ...[...section.needsValue, ...section.actions], '0 · رجوع'].join('\n');
}

/** Rows of a single-select list: the section's commands, then a way back. */
export function sectionRows(id) {
	const section = sectionById(id);
	if (!section) return [];
	return [
		...section.actions.map((title, index) => ({ id: `act_${section.id}_${index}`, title })),
		{ id: 'menu_0', title: 'رجوع', description: 'القائمة الرئيسية' },
	];
}

/** The same rows as reply buttons. */
export function sectionButtons(id) {
	return sectionRows(id).map((row) => ({ id: row.id, text: row.title }));
}

/** The rows of the first screen: one per section. */
export function menuRows() {
	return SECTIONS.map((section) => ({ id: `menu_${section.id}`, title: section.title, description: section.hint }));
}

/** The same as reply buttons. */
export function menuButtons() {
	return SECTIONS.map((section) => ({ id: `menu_${section.id}`, text: section.title }));
}

/** The section a row or a button asked for, or null. `menu_0` is the way back to the top. */
export function sectionFromReply(id) {
	const match = /^menu_(\d)$/.exec(String(id ?? '').trim());
	return match ? match[1] : null;
}

/** The command a row runs, or null when the id is not one of ours. */
export function commandFromAction(id) {
	const match = /^act_(\d)_(\d+)$/.exec(String(id ?? '').trim());
	if (!match) return null;
	const section = sectionById(match[1]);
	return section?.actions?.[Number(match[2])] ?? null;
}
