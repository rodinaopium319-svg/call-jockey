import { basename } from 'node:path';
import { listTracks, matchTracks } from './queue.js';

export function parseCommand(text, prefix = '!') {
	const trimmed = String(text ?? '').trim();
	if (!trimmed || !trimmed.startsWith(prefix)) return null;
	const parts = trimmed.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return null;
	return { name: parts[0].toLowerCase(), args: parts.slice(1), query: parts.slice(1).join(' ') };
}

export function helpText(prefix = '!') {
	return [
		`${prefix}play [words]  - call and play the matching file(s); no words plays everything`,
		`${prefix}skip         - stop this file, start the next one`,
		`${prefix}stop         - clear the queue and hang up`,
		`${prefix}status       - what is playing and what is waiting`,
		`${prefix}list         - the audio files on the bot`,
		`${prefix}help         - this list`,
	].join('\n');
}

function fileList(names, limit = 20) {
	if (names.length === 0) return 'No audio files in the media folder.';
	const shown = names.slice(0, limit).map((name) => `- ${name}`);
	if (names.length > limit) shown.push(`... and ${names.length - limit} more`);
	return shown.join('\n');
}

/** Runs one command and returns the reply text. */
export async function runCommand({ command, dj, mediaDir, prefix = '!' }) {
	switch (command.name) {
		case 'play': {
			const tracks = await matchTracks(mediaDir, command.query);
			if (tracks.length === 0) {
				const names = await listTracks(mediaDir);
				return command.query
					? `Nothing matches "${command.query}".\n${fileList(names)}`
					: `The media folder is empty.\n${fileList(names)}`;
			}
			try {
				const waiting = await dj.play(tracks);
				return `Calling and playing ${tracks.length} file(s):\n${fileList(tracks.map((track) => basename(track)), 5)}\n${waiting} waiting.`;
			} catch (error) {
				return `Could not start: ${error?.message ?? error}`;
			}
		}
		case 'skip': {
			const skipped = dj.skip();
			return skipped ? `Skipped ${basename(skipped)}.` : 'Nothing was playing.';
		}
		case 'stop': {
			const dropped = await dj.stop();
			return `Stopped and hung up (${dropped} queued file(s) dropped).`;
		}
		case 'status':
			return dj.describe();
		case 'list': {
			const names = await listTracks(mediaDir);
			return `${names.length} audio file(s):\n${fileList(names)}`;
		}
		case 'help':
			return helpText(prefix);
		default:
			return `Unknown command "${command.name}".\n${helpText(prefix)}`;
	}
}
