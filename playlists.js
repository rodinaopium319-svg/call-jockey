import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger.js';
import { normalizeArabic } from './queue.js';

/**
 * The song lists he saves by sending «شغل» and then a numbered list.
 *
 * Kept on the volume next to the permissions, so a restart keeps them: `{ lists: [{ name, songs, at }] }`.
 */
export class Playlists {
	constructor(file) {
		this.file = file;
		this.lists = [];
		this.ready = this.load();
	}

	async load() {
		try {
			const data = JSON.parse(await readFile(this.file, 'utf8'));
			this.lists = (data?.lists ?? [])
				.map((entry) => ({
					name: String(entry?.name ?? '').trim(),
					songs: [].concat(entry?.songs ?? []).map((song) => String(song ?? '').trim()).filter(Boolean),
					at: entry?.at ?? '',
				}))
				.filter((entry) => entry.name && entry.songs.length > 0);
			log.info(`[playlists] ${this.lists.length} saved list(s) loaded from ${this.file}`);
		} catch (error) {
			if (error?.code !== 'ENOENT') log.warn(`[playlists] could not read ${this.file}: ${error?.message ?? error}`);
		}
	}

	async save() {
		await mkdir(path.dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, `${JSON.stringify({ lists: this.lists, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
		await rename(tmp, this.file);
	}

	names() {
		return this.lists.map((entry) => entry.name);
	}

	/** A name nobody has used yet, so a list he did not name is still easy to find later. */
	nextName(now = new Date()) {
		const two = (value) => String(value).padStart(2, '0');
		const stamp = `${two(now.getDate())}/${two(now.getMonth() + 1)} ${two(now.getHours())}:${two(now.getMinutes())}`;
		let name = `قائمة ${stamp}`;
		let extra = 2;
		while (this.find(name)) name = `قائمة ${stamp} (${extra++})`;
		return name;
	}

	/** The list he means: the exact name first, then the closest one that contains what he typed. */
	find(name) {
		const wanted = normalizeArabic(name);
		if (!wanted) return null;
		return this.lists.find((entry) => normalizeArabic(entry.name) === wanted)
			?? this.lists.find((entry) => normalizeArabic(entry.name).includes(wanted))
			?? null;
	}

	/** Saves a list, replacing one with the same name. */
	async add(name, songs) {
		const clean = [].concat(songs ?? []).map((song) => String(song ?? '').trim()).filter(Boolean);
		if (clean.length === 0) return null;
		const typed = String(name ?? '').trim();
		const existing = typed ? this.find(typed) : null;
		const finalName = existing && normalizeArabic(existing.name) === normalizeArabic(typed)
			? existing.name
			: (typed || this.nextName());
		const entry = { name: finalName, songs: clean, at: new Date().toISOString() };
		const index = this.lists.findIndex((item) => normalizeArabic(item.name) === normalizeArabic(finalName));
		if (index >= 0) this.lists[index] = entry;
		else this.lists.push(entry);
		await this.save();
		return entry;
	}

	/** Gives a saved list the name he just typed. */
	async rename(from, to) {
		const entry = this.find(from);
		const name = String(to ?? '').trim();
		if (!entry || !name) return null;
		const clash = this.lists.find((item) => item !== entry && normalizeArabic(item.name) === normalizeArabic(name));
		if (clash) this.lists = this.lists.filter((item) => item !== clash);
		entry.name = name;
		await this.save();
		return entry;
	}

	/** Deletes the list he named. Returns the list that went, or null when there was none. */
	async remove(name) {
		const hit = this.find(name);
		if (!hit) return null;
		this.lists = this.lists.filter((entry) => entry !== hit);
		await this.save();
		return hit;
	}
}
