import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger.js';

/**
 * The people the owner has promoted, per group: a promotion in one group means nothing in another.
 * The owner himself is not stored here; he is the controller everywhere.
 *
 * Stored as `{ groups: { "<group jid>": ["<id>", ...] } }` on the volume, so a restart keeps them.
 */
export class Permissions {
	constructor(file) {
		this.file = file;
		this.groups = new Map();
		this.ready = this.load();
	}

	async load() {
		try {
			const text = await readFile(this.file, 'utf8');
			const data = JSON.parse(text);
			for (const [group, ids] of Object.entries(data?.groups ?? {})) {
				const clean = [].concat(ids ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
				if (clean.length > 0) this.groups.set(String(group), new Set(clean));
			}
			const total = [...this.groups.values()].reduce((sum, set) => sum + set.size, 0);
			log.info(`[perms] ${total} promoted id(s) in ${this.groups.size} group(s) loaded from ${this.file}`);
		} catch (error) {
			if (error?.code !== 'ENOENT') log.warn(`[perms] could not read ${this.file}: ${error?.message ?? error}`);
		}
	}

	async save() {
		const groups = {};
		for (const [group, ids] of this.groups) {
			if (ids.size > 0) groups[group] = [...ids].sort();
		}
		const data = { groups, updatedAt: new Date().toISOString() };
		await mkdir(path.dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
		await rename(tmp, this.file);
	}

	/** True when this id may command the bot in this group. */
	has(groupJid, id) {
		const ids = this.groups.get(String(groupJid ?? ''));
		return Boolean(ids?.has(String(id ?? '').trim()));
	}

	list(groupJid) {
		return [...(this.groups.get(String(groupJid ?? '')) ?? [])].sort();
	}

	/** Adds ids to one group; returns the ones that were new. */
	async add(groupJid, ids) {
		await this.ready;
		const group = String(groupJid ?? '');
		if (!group) return [];
		const set = this.groups.get(group) ?? new Set();
		const added = [];
		for (const id of [].concat(ids ?? [])) {
			const clean = String(id ?? '').trim();
			if (!clean || set.has(clean)) continue;
			set.add(clean);
			added.push(clean);
		}
		if (added.length > 0) {
			this.groups.set(group, set);
			await this.save();
			log.info(`[perms] promoted ${added.join(', ')} in ${group}`);
		}
		return added;
	}

	/** Removes ids from one group; returns the ones that were there. */
	async remove(groupJid, ids) {
		await this.ready;
		const group = String(groupJid ?? '');
		const set = this.groups.get(group);
		if (!set) return [];
		const removed = [];
		for (const id of [].concat(ids ?? [])) {
			const clean = String(id ?? '').trim();
			if (!clean || !set.has(clean)) continue;
			set.delete(clean);
			removed.push(clean);
		}
		if (removed.length > 0) {
			if (set.size === 0) this.groups.delete(group);
			else this.groups.set(group, set);
			await this.save();
			log.info(`[perms] removed ${removed.join(', ')} from ${group}`);
		}
		return removed;
	}

	/** Forgets every promotion everywhere; returns how many ids were dropped. */
	async clearAll() {
		await this.ready;
		let dropped = 0;
		for (const ids of this.groups.values()) dropped += ids.size;
		this.groups.clear();
		await this.save();
		if (dropped > 0) log.info(`[perms] cleared ${dropped} promoted id(s) in every group`);
		return dropped;
	}

	/** True when this id was promoted in any group at all. */
	hasAnywhere(id) {
		const clean = String(id ?? '').trim();
		if (!clean) return false;
		for (const ids of this.groups.values()) if (ids.has(clean)) return true;
		return false;
	}

	/** Every group with at least one promoted id. */
	groupCount() {
		return this.groups.size;
	}
}
