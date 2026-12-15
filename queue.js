import { readdir } from 'node:fs/promises';
import path from 'node:path';

export const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.m4b', '.aac', '.ogg', '.opus', '.wav', '.flac']);

/** A plain first-in-first-out list of file paths. */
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
	const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
	const hits = words.length === 0 ? names : names.filter((name) => {
		const lower = name.toLowerCase();
		return words.every((word) => lower.includes(word));
	});
	return hits.map((name) => path.join(dir, name));
}
