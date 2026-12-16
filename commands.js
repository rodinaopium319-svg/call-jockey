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
	['شغل بلاي ليست', 'playPlaylist'],
	['شغل بلايليست', 'playPlaylist'],
	['شغل قايمه التشغيل', 'playPlaylist'],
	['امسح بلاي ليست', 'deletePlaylist'],
	['امسح بلايليست', 'deletePlaylist'],
	['احذف بلاي ليست', 'deletePlaylist'],
	['امسح قايمه التشغيل', 'deletePlaylist'],
	['البلاي ليست', 'playlists'],
	['البلايليست', 'playlists'],
	['قايمه التشغيل', 'playlists'],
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
	['ابعت', 'play'],
	['دوس', 'play'],
	['شغلي', 'play'],
	['play', 'play'],
	['سكب', 'skip'],
	['تخطي', 'skip'],
	['التالي', 'skip'],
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

/**
 * A numbered list of songs: «1. ...» / «1- ...» / «1) ...» / «١. ...», and lines that start with a
 * bare number. Two lines at least, or it is just a song title. Anything above the first numbered
 * line is the name he gave the list.
 */
export function parseSongList(text) {
	const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	if (lines.length < 2) return null;
	const songs = [];
	let name = '';
	for (const line of lines) {
		const numbered = line.match(/^[\u0660-\u0669\u06F0-\u06F90-9]{1,2}\s*[.)\-:\u066B]?\s*(.+)$/);
		if (numbered && numbered[1].trim()) {
			songs.push(numbered[1].trim());
			continue;
		}
		if (songs.length === 0) {
			name = name ? `${name} ${line}` : line;
			continue;
		}
		// A line inside the list without a number is still a song.
		songs.push(line);
	}
	if (songs.length < 2) return null;
	return { songs, name };
}

/** The text after the first `count` words, with the line breaks he typed still in it. */
function restAfter(text, count) {
	let rest = String(text ?? '');
	for (let index = 0; index < count; index += 1) rest = rest.replace(/^\s*!?\S+/, '');
	return rest.replace(/^[\s:]+/, '').trim();
}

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
		if (phrase) return { name: phrase, args: parts.slice(size), query: parts.slice(size).join(' '), raw: restAfter(trimmed, size) };
	}
	const setting = settingSwitch(words);
	if (setting) return { name: setting, args: parts.slice(1), query: parts.slice(1).join(' '), raw: restAfter(trimmed, 1) };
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
	const raw = restAfter(trimmed, used);
	if (used > 1) return { name, args: parts.slice(used), query: parts.slice(used).join(' '), raw };
	if (name === 'whisper') {
		// The whisper keeps the line breaks he typed, so text on the next line works too.
		return { name, args: parts.slice(1), query: raw, raw };
	}
	const command = { name, args: parts.slice(1), query: parts.slice(1).join(' '), raw };
	if (name === 'play' || name === 'send') {
		// A numbered list plays and saves as a playlist; a single line stays one song.
		const list = parseSongList(raw);
		if (list) {
			command.list = list.songs;
			command.listName = list.name;
			command.query = raw;
		}
	}
	return command;
}

export function helpText() {
	return [
		'شغل <كلام>  - يدور على الأغنية ويشغلها في المكالمة',
		'شغل وبعدها لستة مرقّمة - يشغّل الأغاني بالترتيب ويحفظها بلاي ليست',
		'البلاي ليست   - البلاي ليستات المحفوظة',
		'شغل بلاي ليست <الاسم> - يشغّل بلاي ليست محفوظة',
		'امسح بلاي ليست <الاسم> - يمسح بلاي ليست',
		'سكب / التالي - يشيل اللي بيشتغل ويجيب اللي بعده',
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

/**
 * Plays a numbered list in the order he wrote it and saves it as a playlist.
 *
 * Each song is searched when its turn comes, so the first one starts without waiting for the other
 * nine searches; a song that cannot be found is named and skipped, not a reason to stop.
 */
async function runListCommand({ command, dj, context, playlists }) {
	const songs = command.list;
	let entry = null;
	if (playlists) {
		try {
			entry = await playlists.add(command.listName || playlists.nextName(), songs);
		} catch (error) {
			logPlaylistError(error);
		}
	}
	const name = entry?.name ?? command.listName ?? '';
	try {
		await dj.playList(songs, { name, target: context?.target, ownerDirect: context?.ownerDirect });
	} catch (error) {
		return `مقدرتش أبدأ القائمة: ${arabicReason(error?.message)}`;
	}
	const lines = [`بشغّل ${songs.length} أغنية بالترتيب${name ? ` — بلاي ليست «${name}»` : ''}.`];
	if (entry && !command.listName && context?.askListName) {
		context.askListName(entry.name);
		lines.push('اسم البلاي ليست إيه؟ اكتب الاسم في رسالة واحدة، ولو مش عايز سيبه بالاسم ده.');
	}
	return lines.join('\n');
}

function logPlaylistError(error) {
	// A failed save must not stop the music: the list still plays.
	import('./logger.js').then(({ log }) => log.warn(`[playlists] could not save the list: ${error?.message ?? error}`)).catch(() => {});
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
export async function runCommand({ command, dj, mediaDir, playlists = null, context = {} }) {
	switch (command.name) {
		case 'playlists': {
			if (!context?.isOwner) return 'الأمر ده لصاحب البوت بس.';
			const saved = playlists?.lists ?? [];
			if (saved.length === 0) return 'مفيش بلاي ليست محفوظة. ابعت «شغل» وبعدها لستة مرقّمة وأنا أحفظها.';
			const lines = saved.map((entry, index) => `${index + 1}. ${entry.name} — ${entry.songs.length} أغنية`);
			return `البلاي ليست (${saved.length}):\n${lines.join('\n')}`;
		}
		case 'playPlaylist': {
			if (!context?.isOwner) return 'الأمر ده لصاحب البوت بس.';
			const wanted = String(command.query ?? '').trim();
			if (!wanted) return 'اكتب: شغل بلاي ليست <الاسم>';
			const entry = playlists?.find(wanted);
			if (!entry) {
				const known = playlists?.names().slice(0, 10).join(' / ') ?? '';
				return `مفيش بلاي ليست بالاسم ده.${known ? `\nالموجود: ${known}` : ''}`;
			}
			try {
				await dj.playList(entry.songs, { name: entry.name, target: context?.target, ownerDirect: context?.ownerDirect });
			} catch (error) {
				return `مقدرتش أبدأ: ${arabicReason(error?.message)}`;
			}
			return `بشغّل بلاي ليست «${entry.name}» — ${entry.songs.length} أغنية.`;
		}
		case 'deletePlaylist': {
			if (!context?.isOwner) return 'الأمر ده لصاحب البوت بس.';
			const entry = playlists ? await playlists.remove(command.query) : null;
			return entry ? `مسحت بلاي ليست «${entry.name}» (${entry.songs.length} أغنية).` : 'مفيش بلاي ليست بالاسم ده.';
		}
		case 'play': {
			if (command.list?.length > 1) {
				return runListCommand({ command, dj, context, playlists });
			}
			// «شغل <اسم بلاي ليست>» يشغّل البلاي ليست كلها، ولو مفيش اسم مطابق يبقى أغنية عادية.
			const saved = playlists && command.query && !isYoutubeUrl(command.query) ? playlists.find(command.query) : null;
			if (saved) {
				try {
					await dj.playList(saved.songs, { name: saved.name, target: context?.target, ownerDirect: context?.ownerDirect });
				} catch (error) {
					return `مقدرتش أبدأ: ${arabicReason(error?.message)}`;
				}
				return `بشغّل بلاي ليست «${saved.name}» — ${saved.songs.length} أغنية. (الاسم ده بلاي ليست محفوظة، مش أغنية)`;
			}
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
