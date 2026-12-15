import { readdir } from 'node:fs/promises';
import path from 'node:path';

export const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.m4b', '.aac', '.ogg', '.opus', '.wav', '.flac']);

/** Lower-cased, diacritic-free, letter-unified text, so Arabic names match however they are typed. */
export function normalizeArabic(value) {
	return String(value ?? '')
		.replace(/[\u064B-\u0652\u0670\u0640]/g, '')
		.replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
		.replace(/\u0649/g, '\u064A')
		.replace(/\u0629/g, '\u0647')
		.replace(/\u0624/g, '\u0648')
		.replace(/\u0626/g, '\u064A')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
}

/** A short name for a queued track: a file name, or the label of a link. */
export function trackLabel(track) {
	if (!track) return 'nothing';
	if (typeof track === 'string') return path.basename(track);
	return track.label || track.url || 'stream';
}

/** A plain first-in-first-out list of tracks: file paths or `{ yt }` links. */
export class TrackQueue {
	#items;

	constructor(items = []) {
		this.#items = items.filter(Boolean);
	}

	get length() {
		return this.#items.length;
	}

	add(tracks) {
		const list = Array.isArray(tracks) ? tracks : [tracks];
		this.#items.push(...list.filter(Boolean));
		return this.#items.length;
	}

	next() {
		return this.#items.shift();
	}

	clear() {
		const count = this.#items.length;
		this.#items.length = 0;
		return count;
	}

	toArray() {
		return [...this.#items];
	}
}

/** The audio files in `dir`, sorted by name. A missing folder gives an empty list. */
export async function listTracks(dir) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter((entry) => entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((entry) => entry.name);
}

/**
 * Files whose name contains every word of `query`, ignoring case.
 * An empty query matches every file.
 */
export async function matchTracks(dir, query = '') {
	const names = await listTracks(dir);
	const words = normalizeArabic(query).split(' ').filter(Boolean);
	const hits = words.length === 0 ? names : names.filter((name) => {
		const lower = normalizeArabic(name);
		return words.every((word) => lower.includes(word));
	});
	return hits.map((name) => path.join(dir, name));
}
