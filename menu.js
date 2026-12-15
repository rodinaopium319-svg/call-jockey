/**
 * The menu, as sections.
 *
 * Each section is one screen: a short title, then one command per line, then how to go back. The
 * words inside a section are the commands themselves, so nothing here has to be learned twice.
 */
export const SECTIONS = [
	{
		id: '1',
		title: 'تشغيل',
		hint: 'شغل · سكب · وقف · حالة',
		lines: ['شغل <اسم الأغنية>', 'سكب', 'وقف', 'حالة'],
	},
	{
		id: '2',
		title: 'الصوت',
		hint: 'علي · وطي · صوت · كتم',
		lines: ['علي الصوت', 'وطي الصوت', 'صوت 150', 'كتم'],
	},
	{
		id: '3',
		title: 'المكالمة والهمس',
		hint: 'لينك · يوت · اهمس',
		lines: ['لينك', 'يوت <اسم>', 'اهمس'],
	},
	{
		id: '4',
		title: 'الإدارة',
		hint: 'طرد · ادمن · قفل الجروب',
		lines: ['طرد', 'رفع ادمن', 'تنزيل ادمن', 'تنزيل جميع الادمن', 'اقفل الجروب', 'افتح الجروب'],
	},
	{
		id: '5',
		title: 'الروابط والمشرفين',
		hint: 'منع روابط · قائمة المشرفين',
		lines: ['منع روابط', 'شغل روابط', 'قائمة المشرفين', 'مسح المطرودين'],
	},
	{
		id: '6',
		title: 'الاستيكر',
		hint: 'صورة أو فيديو',
		lines: ['ابعت صورة → استيكر', 'ابعت فيديو → استيكر بصوته'],
	},
];

/** The first screen: the name, one line, then the sections by number. */
export function menuTop() {
	return [
		'*عبودي* 🎵',
		'اختار رقم القسم.',
		'',
		...SECTIONS.map((section) => `${section.id} · ${section.title}`),
	].join('\n');
}

/** One section, as its own screen. */
export function sectionText(id) {
	const section = SECTIONS.find((item) => item.id === String(id ?? '').trim());
	if (!section) return menuTop();
	return [`*${section.id} · ${section.title}*`, ...section.lines, '0 · رجوع'].join('\n');
}

/** The same sections as rows of a WhatsApp single-select list. */
export function sectionRows() {
	return SECTIONS.map((section) => ({ id: `menu_${section.id}`, title: section.title, description: section.hint }));
}

/** The same sections as reply buttons, for clients that show buttons and no list. */
export function sectionButtons() {
	return SECTIONS.map((section) => ({ id: `menu_${section.id}`, text: section.title }));
}

/** The section a reply button or a list row asked for, or null. */
export function sectionFromReply(id) {
	const match = /^menu_(\d)$/.exec(String(id ?? '').trim());
	return match ? match[1] : null;
}
