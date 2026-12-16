import { listTracks, matchTracks, normalizeArabic, trackLabel } from './queue.js';
import { isYoutubeUrl, openSearchAudio, openYtAudio } from './yt.js';

export function parseCommand(text, prefix = '!') {
	const trimmed = String(text ?? '').trim();
	if (!trimmed || !trimmed.startsWith(prefix)) return null;
	const parts = trimmed.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return null;
	return { name: parts[0].toLowerCase(), args: parts.slice(1), query: parts.slice(1).join(' ') };
}

/** Two-word phrases first: "رفع مشرف @someone". */
const SPOKEN_PAIRS = new Map([
	['تفعيل صلاحيات الهكر', 'hackGrant'],
	['الغاء صلاحيات الهكر', 'hackRevoke'],
	['الغاء صلاحيه الهكر', 'hackRevoke'],
	['تفعيل صلاحيه الهكر', 'hackGrant'],
	['رفع مشرف', 'promote'],
	['شيل مشرف', 'demote'],
	['مسح مشرف', 'demote'],
	['علي الصوت', 'louder'],
	['علا الصوت', 'louder'],
	['وطي الصوت', 'quieter'],
	['وطى الصوت', 'quieter'],
	['منع روابط', 'linksOn'],
	['مانع روابط', 'linksOn'],
	['منع الروابط', 'linksOn'],
	['شغل روابط', 'linksOff'],
	['فتح روابط', 'linksOff'],
	['شغل الروابط', 'linksOff'],
	['فتح الروابط', 'linksOff'],
	['شغل الينكات', 'linksOff'],
	['فتح الينكات', 'linksOff'],
	['شغل اللينكات', 'linksOff'],
	['فتح اللينكات', 'linksOff'],
	['الغاء منع الروابط', 'linksOff'],
	['الغاء منع روابط', 'linksOff'],
	['بطل منع الروابط', 'linksOff'],
	['منع اللينكات', 'linksOn'],
	['منع الينكات', 'linksOn'],
	['اقفل مانع الروابط', 'linksOff'],
	['اقفل مانع روابط', 'linksOff'],
	['منع جهات الاتصال', 'contactsOn'],
	['منع الجهات الاتصال', 'contactsOn'],
	['منع الجهات اتصال', 'contactsOn'],
	['تفعيل الجهات الاتصال', 'contactsOn'],
	['شغل الجهات الاتصال', 'contactsOff'],
	['مانيو', 'menu'],
	['قفل الدردشة', 'groupClose'],
	['اقفل الدردشة', 'groupClose'],
	['فتح الدردشة', 'groupOpen'],
	['افتح الدردشة', 'groupOpen'],
	['منع جهات اتصال', 'contactsOn'],
	['منع الكونتاكت', 'contactsOn'],
	['منع كونتاكت', 'contactsOn'],
	['تفعيل جهات الاتصال', 'contactsOff'],
	['تفعيل جهات اتصال', 'contactsOff'],
	['شغل جهات الاتصال', 'contactsOff'],
	['شغل جهات اتصال', 'contactsOff'],
	['شغل الكونتاكت', 'contactsOff'],
	['فتح جهات الاتصال', 'contactsOff'],
	['فتح الكونتاكت', 'contactsOff'],
	['اقفل الجروب', 'groupClose'],
	['قفل الجروب', 'groupClose'],
	['افتح الجروب', 'groupOpen'],
	['فتح الجروب', 'groupOpen'],
	['تنزيل جميع الادمن', 'demoteAll'],
	['تنزيل كل الادمن', 'demoteAll'],
	['قايمه المشرفين', 'adminList'],
	['قايمه الادمن', 'adminList'],
	['رفع ادمن', 'adminUp'],
	['خليه ادمن', 'adminUp'],
	['تنزيل ادمن', 'adminDown'],
	['شيل ادمن', 'adminDown'],
]);

/** The words he actually types, with or without the "!". */
const SPOKEN = new Map([
	['صفي', 'sweep'],
	['الغاء', 'cancel'],
	['شغل', 'play'],
	['شغلي', 'play'],
	['play', 'play'],
	['سكب', 'skip'],
	['تخطي', 'skip'],
	['skip', 'skip'],
	['وقف', 'stop'],
	['اقفل', 'stop'],
	['stop', 'stop'],
	['حاله', 'status'],
	['حالة', 'status'],
	['status', 'status'],
	['لينك', 'link'],
	['علي', 'louder'],
	['علا', 'louder'],
	['وطي', 'quieter'],
	['وطى', 'quieter'],
	['صوت', 'volume'],
	['كتم', 'mute'],
	['اهمس', 'whisper'],
	['يوت', 'send'],
	['link', 'link'],
	['اتصل', 'link'],
	['رن', 'link'],
	['كلمني', 'link'],
	['اتصل عليا', 'link'],
	['مساعده', 'help'],
	['help', 'help'],
	['منيو', 'menu'],
	['menu', 'menu'],
	['القائمه', 'menu'],
	['طرد', 'kick'],
	['اطرد', 'kick'],
	['استيكر', 'sticker'],
	['ستيكر', 'sticker'],
	['استيكر صوره', 'sticker'],
	['استيكر فيديو', 'sticker'],
	['صوره استيكر', 'sticker'],
	['فيديو استيكر', 'sticker'],
	['تيك توك', 'tiktok'],
	['تيكتوك', 'tiktok'],
	['مسح المطرودين', 'clearKicked'],
	['امسح المطرودين', 'clearKicked'],
	['مسح مطرودين', 'clearKicked'],
]);

/** The verbs he uses to turn a group switch on and off, and the nouns he names it with. */
const SWITCH_ON = new Set(['منع', 'اقفل', 'قفل', 'بطل', 'بلاش']);
const SWITCH_OFF = new Set(['شغل', 'فتح', 'افتح', 'الغاء', 'الغي', 'شيل', 'وقف']);
const SWITCH_NOUNS = new Map([
	['روابط', 'links'],
	['الروابط', 'links'],
	['لينكات', 'links'],
	['اللينكات', 'links'],
	['ينكات', 'links'],
	['الينكات', 'links'],
	['جهات', 'contacts'],
	['الجهات', 'contacts'],
	['كونتاكت', 'contacts'],
	['الكونتاكت', 'contacts'],
	['اتصال', 'contacts'],
	['الاتصال', 'contacts'],
]);

/**
 * Any way he puts the switch together: «شغل الروابط», «فتح الينكات», «الغاء منع الروابط».
 * Without this «شغل الروابط» fell through to «شغل» and the bot went looking for a song called الروابط.
 */
function settingSwitch(words) {
	const verb = words[0];
	const on = SWITCH_ON.has(verb);
	const off = SWITCH_OFF.has(verb);
	if (!on && !off) return null;
	const noun = words.slice(1, 4).map((word) => SWITCH_NOUNS.get(word)).find(Boolean);
	if (!noun) return null;
	if (noun === 'links') return on ? 'linksOn' : 'linksOff';
	return on ? 'contactsOn' : 'contactsOff';
}

/** The maps again with every key normalised, because the input is normalised before it is looked up. */
const PAIRS_N = new Map([...SPOKEN_PAIRS].map(([phrase, name]) => [normalizeArabic(phrase), name]));
const SPOKEN_N = new Map([...SPOKEN].map(([phrase, name]) => [normalizeArabic(phrase), name]));

/** Reads a command written the way he writes it: "شغل مرجان مصطفى الجن" or "!play test". */
export function parseSpokenCommand(text) {
	const trimmed = String(text ?? '').trim();
	if (!trimmed) return null;
	const parts = trimmed.split(/\s+/).filter(Boolean);
	const words = parts.map((part) => normalizeArabic(part.replace(/^!/, '')));
	const first = words[0];
	// Three-word phrases before two: «اقفل مانع الروابط» is not «اقفل».
	for (const size of [3, 2]) {
		if (words.length < size) continue;
		const phrase = PAIRS_N.get(words.slice(0, size).join(' '));
		if (phrase) return { name: phrase, args: parts.slice(size), query: parts.slice(size).join(' ') };
	}
	const setting = settingSwitch(words);
	if (setting) return { name: setting, args: parts.slice(1), query: parts.slice(1).join(' ') };
	// Longest phrase first: «مسح المطرودين» and «تيك توك» are two words, and a one-word lookup
	// never found them.
	let name = null;
	let used = 1;
	for (const size of [3, 2, 1]) {
		if (words.length < size) continue;
		const hit = SPOKEN_N.get(words.slice(0, size).join(' '));
		if (hit) {
			name = hit;
			used = size;
			break;
		}
	}
	if (!name) return null;
	if (used > 1) return { name, args: parts.slice(used), query: parts.slice(used).join(' ') };
	if (name === 'whisper') {
		// The whisper keeps the line breaks he typed, so text on the next line works too.
		const rest = trimmed.slice(parts[0].length).replace(/^[\s:]+/, '').trim();
		return { name, args: parts.slice(1), query: rest };
	}
	return { name, args: parts.slice(1), query: parts.slice(1).join(' ') };
}

export function helpText() {
	return [
		'شغل <كلام>  - يدور على الأغنية ويشغلها في المكالمة',
		'سكب         - يشيل اللي بيشتغل ويجيب اللي بعده',
		'وقف         - يفضي الطابور ويقفل المكالمة',
		'حالة        - بيشتغل إيه وفي الطابور كام',
		'!yt <لينك>  - يشغل لينك يوتيوب على طول',
		'لينك        - يعمل مكالمة وبيبعت اللينك عشان تدخلوا',
		'اهمس <نص>   - رد على رسالة حد وابعتله همسة هو بس يشوفها',
		'يوت <اسم>   - ينزّل الأغنية ويبعتها هنا كملف صوت',
		'علي الصوت   - يعلي الصوت شوية (لحد 200%)',
		'وطي الصوت   - يوطي الصوت شوية',
		'صوت 150     - يحدد النسبة على طول (0 لـ 200)',
		'كتم         - يسكت الصوت والأغنية ماشية',
		'رفع مشرف @شخص - يديله صلاحية يشغل في الجروب ده',
		'شيل مشرف @شخص - يشيل الصلاحية منه',
		'منيو        - القائمة دي ومعاها فيديو صغير',
		'تيك توك <لينك> - ينزّل فيديو تيك توك ويبعته هنا',
		'منع روابط    - يمسح أي رسالة فيها لينك في الجروب',
		'شغل روابط    - يبطّل مسح اللينكات',
		'منع جهات الاتصال - يمسح أي كارت جهة اتصال في الجروب',
		'شغل جهات الاتصال - يبطّل مسح كروت جهات الاتصال',
		'اقفل الجروب  - الادمنز بس اللي يكتبوا',
		'افتح الجروب  - الكل يقدر يكتب تاني',
		'طرد         - رد على رسالة حد وهو يطرده',
		'رفع ادمن     - رد على رسالة حد وهو يخليه ادمن',
		'تنزيل ادمن   - رد على رسالة حد وهو يشيله من الادمنز',
		'مسح المطرودين - يسمح للمطرودين إنهم يرجعوا',
		'تنزيل جميع الادمن - يشيل الادمن من الجروب كله مرة واحدة',
		'قائمة المشرفين - يبعتلك في الخاص لينك الجروب واسم ورقم كل ادمن',
	].join('\n');
}

function fileList(names, limit = 20) {
	if (names.length === 0) return 'مفيش ملفات صوت.';
	const shown = names.slice(0, limit).map((name) => `- ${name}`);
	if (names.length > limit) shown.push(`... و${names.length - limit} كمان`);
	return shown.join('\n');
}

const SOURCE_AR = { YouTube: 'يوتيوب' };

/** Why a source refused, in one short Arabic phrase. */
export function arabicReason(text) {
	const blob = String(text ?? '');
	if (/sign-in|not a bot/i.test(blob)) return 'عايز تسجيل دخول';
	if (/country/i.test(blob)) return 'محجوب في بلد السيرفر';
	if (/private, removed, or unavailable/i.test(blob)) return 'مش متاح';
	if (/no audio within/i.test(blob)) return 'مفيش صوت';
	if (/Nothing matched/i.test(blob)) return 'مفيش نتايج';
	if (/not a video|not a valid url/i.test(blob)) return 'مش لينك فيديو';
	if (/cannot run yt-dlp/i.test(blob)) return 'مش قادر أشغّل برنامج التحميل';
	return blob.split('\n')[0].slice(0, 90);
}

/** "YouTube: x" with the source name and the reason in Arabic. */
export function arabicProblems(message) {
	return String(message ?? '')
		.split(' · ')
		.map((part) => {
			const at = part.indexOf(':');
			if (at === -1) return arabicReason(part);
			const label = part.slice(0, at).trim();
			const reason = part.slice(at + 1).trim();
			return `${SOURCE_AR[label] ?? label}: ${arabicReason(reason)}`;
		})
		.join(' · ');
}

/** Runs one command and returns the reply text. */
export async function runCommand({ command, dj, mediaDir, context = {} }) {
	switch (command.name) {
		case 'play': {
			const tracks = await matchTracks(mediaDir, command.query);
			if (tracks.length > 0) {
				try {
					const waiting = await dj.play(tracks, { target: context?.target, ownerDirect: context?.ownerDirect });
					const names = fileList(tracks.map((track) => trackLabel(track)), 5);
					return `بشغّل ${tracks.length} ملف:\n${names}\n${waiting} في الطابور.`;
				} catch (error) {
					return `مقدرتش أبدأ: ${arabicReason(error?.message)}`;
				}
			}
			if (!command.query) {
				const names = await listTracks(mediaDir);
				return names.length === 0 ? 'مفيش ملفات في مجلد الصوت.' : `مفيش ملفات مطابقة.\n${fileList(names)}`;
			}
			try {
				const found = await openSearchAudio(command.query);
				try {
					await dj.play([{ stream: found.stream, label: found.title, source: found.source }], { target: context?.target, ownerDirect: context?.ownerDirect });
				} catch (error) {
					return `مقدرتش أبدأ المكالمة: ${arabicReason(error?.message)}`;
				}
				const where = found.channel ? ` — قناة ${found.channel}` : '';
				return `بشغّل من ${SOURCE_AR[found.source] ?? found.source}: ${found.title}${where}`;
			} catch (error) {
				const detail = arabicProblems(error?.message);
				return detail ? `مش لاقي "${command.query}".\n${detail}` : `مش لاقي "${command.query}".`;
			}
		}
		case 'yt': {
			const link = command.args[0];
			if (!link || !isYoutubeUrl(link)) {
				return 'ابعت لينك يوتيوب: !yt https://youtu.be/xxxxxxxxxxx';
			}
			try {
				const found = await openYtAudio(link, { source: 'YouTube' });
				try {
					await dj.play([{ stream: found.stream, label: found.title, source: found.source }], { target: context?.target, ownerDirect: context?.ownerDirect });
				} catch (error) {
					return `مقدرتش أبدأ المكالمة: ${arabicReason(error?.message)}`;
				}
				return `بشغّل من يوتيوب: ${found.title}`;
			} catch (error) {
				return `مش عارف أشغل اللينك ده.\n${arabicProblems(error?.message)}`;
			}
		}
		case 'promote':
		case 'demote': {
			if (!context.isOwner) return 'الأمر ده لصاحب البوت بس.';
			if (!context.groupJid) return 'الرفع والشيل بيحصلوا جوه جروب.';
			const who = context.mentions?.[0] ?? command.args.find((arg) => /\d{8,}/.test(arg));
			if (!who) return command.name === 'promote' ? 'اعمل منشن: رفع مشرف @الشخص' : 'اعمل منشن: شيل مشرف @الشخص';
			const ids = await context.resolveIds(who);
			if (ids.length === 0) return 'مش عارف أطلع رقم الشخص ده.';
			const label = ids[0];
			if (command.name === 'promote') {
				const added = await context.perms.add(context.groupJid, ids);
				return added.length > 0 ? `تم: ${label} بقى يقدر يشغل في الجروب ده.` : `${label} مشرف هنا خلاص.`;
			}
			const removed = await context.perms.remove(context.groupJid, ids);
			return removed.length > 0 ? `تم شيل ${label}.` : `${label} مكانش مشرف هنا.`;
		}
		case 'louder':
		case 'quieter': {
			const wanted = command.args.find((arg) => /^\d+$/.test(arg));
			const current = dj.getVolumePercent();
			const next = wanted !== undefined ? Number(wanted) : current + (command.name === 'louder' ? 20 : -20);
			return `الصوت: ${dj.setVolumePercent(next)}%`;
		}
		case 'volume': {
			const wanted = command.args.find((arg) => /^\d+$/.test(arg));
			if (wanted === undefined) return `الصوت الحالي: ${dj.getVolumePercent()}%`;
			return `الصوت: ${dj.setVolumePercent(Number(wanted))}%`;
		}
		case 'mute':
			dj.setVolumePercent(0);
			return 'كتمت الصوت، والأغنية شغالة. اكتب صوت 100 ترجعه.';
		case 'skip': {
			const skipped = dj.skip();
			return skipped ? `تخطيت: ${trackLabel(skipped)}` : 'مفيش حاجة شغالة.';
		}
		case 'stop': {
			const dropped = await dj.stop();
			return `قفلت المكالمة (${dropped} اتشالوا من الطابور).`;
		}
		case 'status':
			return dj.describe();
		case 'list': {
			const names = await listTracks(mediaDir);
			return `${names.length} ملف:\n${fileList(names)}`;
		}
		case 'help':
			return helpText();
		default:
			return `مش فاهم "${command.name}".\n${helpText()}`;
	}
}
