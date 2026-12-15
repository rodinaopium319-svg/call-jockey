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

/**
 * The combinations worth measuring.
 *
 * yt-dlp needs a JavaScript runtime for YouTube now (Deno by default, Node with `--js-runtimes
 * node`), and the player client decides which endpoint the request goes to. The client that works
 * from one datacenter IP is not necessarily the same one that works from another, so they are all
 * measured here rather than guessed at.
 */
export const CONFIGS = [
	{ name: 'baseline', args: [] },
	{ name: 'node', args: ['--js-runtimes', 'node'] },
	{ name: 'node+tv', args: ['--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=tv'] },
	{ name: 'node+mweb', args: ['--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=mweb'] },
	{ name: 'node+web_safari', args: ['--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=web_safari'] },
	{ name: 'node+android_vr', args: ['--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=android_vr'] },
	{ name: 'node+tv_samsung', args: ['--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=tv_samsung'] },
	{ name: 'node+visionos', args: ['--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=visionos'] },
];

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

/** Ten searches: `--flat-playlist` lists titles without touching the player endpoint. */
async function measureSearch(args, searches) {
	let ok = 0;
	let firstError = '';
	for (const query of QUERIES.slice(0, searches)) {
		const result = await run([...args, '--flat-playlist', '--no-warnings', '--quiet', '--print', '%(title)s', `ytsearch3:${query}`], 25_000);
		const titles = result.out.split('\n').map((line) => line.trim()).filter(Boolean);
		if (titles.length > 0) ok += 1;
		else firstError = firstError || lastError(result.err);
	}
	return { ok, firstError };
}

/** Five extractions: `--get-url` stops right before the bytes, which is the step the wall blocks. */
async function measureExtract(args, count) {
	let ok = 0;
	let firstError = '';
	for (const query of QUERIES.slice(0, count)) {
		const result = await run([...args, '--no-warnings', '--quiet', '--no-playlist', '-f', 'bestaudio/best', '--get-url', `ytsearch1:${query}`], 35_000);
		if (result.code === 0 && /^https?:/m.test(result.out)) ok += 1;
		else firstError = firstError || lastError(result.err);
	}
	return { ok, firstError };
}

/** Ten real audio downloads, the way the bot does it, for whichever config won. */
async function measureDownload(args, count, dir) {
	let ok = 0;
	let firstError = '';
	for (const [index, query] of QUERIES.slice(0, count).entries()) {
		const result = await run([
			...args,
			'--no-warnings', '--quiet', '--no-playlist',
			'--extract-audio', '--audio-format', 'mp3', '--audio-quality', '64K',
			'-o', `${dir}/probe-${index}.%(ext)s`,
			`ytsearch1:${query}`,
		], 90_000);
		if (result.code === 0) ok += 1;
		else firstError = firstError || lastError(result.err);
	}
	return { ok, firstError };
}

/**
 * Measures YouTube from inside this container, config by config, and then downloads for real with
 * whichever one won. Everything is logged, because the numbers are the point.
 */
export async function probeYoutube({ configs = CONFIGS, searches = 10, extracts = 5, downloads = 10 } = {}) {
	const version = await run(['--version'], 20_000);
	log.info(`[probe] yt-dlp ${version.out.trim()} on node ${process.version}`);
	const summary = [];
	for (const config of configs) {
		const search = await measureSearch(config.args, searches);
		const extract = await measureExtract(config.args, extracts);
		const row = {
			config: config.name,
			search: `${search.ok}/${searches}`,
			extract: `${extract.ok}/${extracts}`,
			searchError: search.firstError,
			extractError: extract.firstError,
		};
		summary.push(row);
		log.info(`[probe] ${config.name}: search ${row.search}, extract ${row.extract}${extract.firstError ? ` (${extract.firstError})` : ''}`);
	}

	const winner = summary
		.map((row, index) => ({ row, index, score: Number(row.extract.split('/')[0]) * 10 + Number(row.search.split('/')[0]) }))
		.sort((a, b) => b.score - a.score)[0];
	if (winner && winner.score > 0) {
		const config = configs[winner.index];
		const dir = process.env.MEDIA_DIR || '/tmp';
		const real = await measureDownload(config.args, downloads, dir);
		winner.row.downloads = `${real.ok}/${downloads}`;
		if (real.firstError) winner.row.downloadError = real.firstError;
		log.info(`[probe] real downloads with ${config.name}: ${winner.row.downloads}${real.firstError ? ` (${real.firstError})` : ''}`);
	}
	log.info(`[probe] done ${JSON.stringify(summary)}`);
	return summary;
}
