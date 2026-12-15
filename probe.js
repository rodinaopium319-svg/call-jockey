import { spawn } from 'node:child_process';
import { log } from './logger.js';

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

/** Real searches, in the words he actually types. */
const QUERIES = [
	'ريمكس راكور',
	'عبدالرحمن محمد دويتو اصاله',
	'وائل جسار كل وعد',
	'عمرو دياب نور العين',
	'محمد منير شدو الحديد',
	'فيروز نسم علينا الهوا',
	'تامر حسني يا واحشني',
	'شيرين صبري على بالي',
	'كاظم الساهر مدرسة الحب',
	'أصالة خليك شوف',
];

/** The YouTube client each run pretends to be. `default` is whatever yt-dlp picks on its own. */
export const CLIENTS = ['default', 'tv', 'web_safari', 'mweb', 'android_vr'];

function run(args, timeoutMs) {
	return new Promise((resolve) => {
		const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
		child.stdout.on('data', (chunk) => {
			out += chunk.toString();
		});
		child.stderr.on('data', (chunk) => {
			err = (err + chunk.toString()).slice(-4000);
		});
		child.once('error', (error) => {
			clearTimeout(timer);
			resolve({ code: -1, out, err: String(error?.message ?? error) });
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			resolve({ code, out, err });
		});
	});
}

const lastError = (text) => String(text ?? '').split('\n').map((line) => line.trim()).filter((line) => /^ERROR/i.test(line)).pop() ?? '';

/**
 * Measures YouTube from inside this container: ten searches and five format extractions per client.
 *
 * Searching uses `--flat-playlist`, which lists titles without touching the player endpoint, so it
 * says whether search works even when extraction is refused. Extraction uses `--get-url`, which
 * stops right before any bytes are downloaded: that is the step the "confirm you're not a bot" wall
 * blocks, so it is the honest number to compare.
 */
export async function probeYoutube({ clients = CLIENTS, searches = 10, downloads = 5 } = {}) {
	const summary = [];
	for (const client of clients) {
		const clientArgs = client === 'default' ? [] : ['--extractor-args', `youtube:player_client=${client}`];

		let searchOk = 0;
		let firstSearchError = '';
		for (const query of QUERIES.slice(0, searches)) {
			const result = await run([...clientArgs, '--flat-playlist', '--no-warnings', '--quiet', '--print', '%(title)s', `ytsearch3:${query}`], 25_000);
			const titles = result.out.split('\n').map((line) => line.trim()).filter(Boolean);
			if (titles.length > 0) searchOk += 1;
			else firstSearchError = firstSearchError || lastError(result.err);
		}

		let extractOk = 0;
		let firstExtractError = '';
		for (const query of QUERIES.slice(0, downloads)) {
			const result = await run([...clientArgs, '--no-warnings', '--quiet', '--no-playlist', '-f', 'bestaudio/best', '--get-url', `ytsearch1:${query}`], 35_000);
			if (result.code === 0 && /^https?:/m.test(result.out)) extractOk += 1;
			else firstExtractError = firstExtractError || lastError(result.err);
		}

		const row = { client, searchOk, searchTotal: searches, extractOk, extractTotal: downloads, firstSearchError, firstExtractError };
		summary.push(row);
		log.info(`[probe] client ${client}: search ${searchOk}/${searches}, extract ${extractOk}/${downloads}${firstExtractError ? ` (${firstExtractError})` : ''}`);
	}
	log.info(`[probe] done ${JSON.stringify(summary)}`);
	return summary;
}
