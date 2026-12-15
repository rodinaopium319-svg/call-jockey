import { spawn } from 'node:child_process';
import { log } from './logger.js';

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

/**
 * Runs yt-dlp from inside the server and reports what YouTube actually answered.
 *
 * The question is narrow: does this server get audio from YouTube at all, and does any of yt-dlp's
 * player clients change that answer? Each client is tried on the same video, one at a time, and the
 * bytes that arrive are counted, so "it worked" is a number and not an opinion.
 */
function run(args, timeoutMs) {
	return new Promise((resolve) => {
		const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		let killed = false;
		const timer = setTimeout(() => {
			killed = true;
			child.kill('SIGKILL');
		}, timeoutMs);
		child.stdout.on('data', (chunk) => {
			out += chunk.toString('latin1');
		});
		child.stderr.on('data', (chunk) => {
			err = (err + chunk.toString()).slice(-4000);
		});
		child.once('error', (error) => {
			clearTimeout(timer);
			resolve({ code: null, out, err: String(error?.message ?? error), killed });
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			resolve({ code, out, err, killed });
		});
	});
}

const errorLine = (text) => {
	const line = String(text ?? '').split('\n').map((value) => value.trim()).filter((value) => value.startsWith('ERROR')).pop();
	return line ? line.slice(0, 220) : '';
};

export async function ytProbe({ videoId = 'dQw4w9WgXcQ', query = 'اغنية' } = {}) {
	const results = { at: new Date().toISOString(), videoId, query, search: null, clients: [] };

	const search = await run(['--js-runtimes', 'node', '--flat-playlist', '--no-warnings', '--print', '%(title)s', `ytsearch5:${query}`], 60_000);
	results.search = {
		code: search.code,
		rows: search.out.split('\n').filter(Boolean).length,
		first: search.out.split('\n').filter(Boolean).slice(0, 3),
		error: errorLine(search.err),
	};

	const clients = ['default', 'ios', 'android', 'tv', 'mweb', 'web_embedded', 'tv_embedded'];
	for (const client of clients) {
		const args = ['--js-runtimes', 'node', '--no-warnings', '--no-playlist', '-f', 'bestaudio/best', '-o', '-'];
		if (client !== 'default') args.push('--extractor-args', `youtube:player_client=${client}`);
		args.push(`https://www.youtube.com/watch?v=${videoId}`);
		const startedAt = Date.now();
		const result = await run(args, 75_000);
		const bytes = result.out.length;
		results.clients.push({
			client,
			ok: result.code === 0 && bytes > 100_000,
			code: result.code,
			kb: Math.round(bytes / 1024),
			seconds: Math.round((Date.now() - startedAt) / 1000),
			timedOut: result.killed,
			error: errorLine(result.err),
		});
		log.info(`[ytprobe] ${client}: ${result.code === 0 && bytes > 100_000 ? 'ok' : 'refused'} ${Math.round(bytes / 1024)} KB ${errorLine(result.err)}`);
	}
	return results;
}

/** One probe at a time, so two page loads do not start two rounds of downloads. */
let running = null;
let lastResult = null;
let finished = false;

export function ytProbeState() {
	if (finished) return { done: true, result: lastResult };
	if (!running) running = ytProbe().then((result) => {
		lastResult = result;
		return result;
	}).catch((error) => {
		lastResult = { error: String(error?.message ?? error) };
		return lastResult;
	}).finally(() => {
		running = null;
		finished = true;
	});
	return lastResult ? { done: true, result: lastResult } : { done: false };
}
