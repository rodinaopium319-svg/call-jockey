import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger.js';

/**
 * The switches the owner turns on per group, kept on the volume.
 *
 * Stored as `{ groups: { "<group jid>": { linksBlocked: true, contactsBlocked: true } } }`, so a restart keeps them, the
 * same way promotions are kept.
 */
export class GroupSettings {
	constructor(file) {
		this.file = file;
		this.groups = new Map();
		this.ready = this.load();
	}

	async load() {
		try {
			const text = await readFile(this.file, 'utf8');
			const data = JSON.parse(text);
			for (const [group, settings] of Object.entries(data?.groups ?? {})) {
				if (!settings || typeof settings !== 'object') continue;
				const clean = {};
				if (settings.linksBlocked) clean.linksBlocked = true;
				if (settings.contactsBlocked) clean.contactsBlocked = true;
				const sweepAllowed = [].concat(settings.sweepAllowed ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
				if (sweepAllowed.length > 0) clean.sweepAllowed = sweepAllowed;
				const kicked = [].concat(settings.kicked ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
				if (kicked.length > 0) clean.kicked = kicked;
				if (Object.keys(clean).length > 0) this.groups.set(String(group), clean);
			}
			log.info(`[groups] ${this.groups.size} group setting(s) loaded from ${this.file}`);
		} catch (error) {
			if (error?.code !== 'ENOENT') log.warn(`[groups] could not read ${this.file}: ${error?.message ?? error}`);
		}
	}

	async save() {
		const groups = {};
		for (const [group, settings] of this.groups) {
			if (Object.keys(settings).length > 0) groups[group] = settings;
		}
		const data = { groups, updatedAt: new Date().toISOString() };
		await mkdir(path.dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
		await rename(tmp, this.file);
	}

	/** True when the links blocker is on in this group. */
	linksBlocked(groupJid) {
		return Boolean(this.groups.get(String(groupJid ?? ''))?.linksBlocked);
	}

	/** Turns the links blocker on or off; returns true when the switch actually moved. */
	async setLinksBlocked(groupJid, on) {
		await this.ready;
		const group = String(groupJid ?? '');
		if (!group) return false;
		const current = { ...(this.groups.get(group) ?? {}) };
		if (Boolean(current.linksBlocked) === Boolean(on)) return false;
		if (on) current.linksBlocked = true;
		else delete current.linksBlocked;
		if (Object.keys(current).length === 0) this.groups.delete(group);
		else this.groups.set(group, current);
		await this.save();
		log.info(`[groups] links blocker ${on ? 'on' : 'off'} in ${group}`);
		return true;
	}

	/** True when contact cards are blocked in this group. */
	contactsBlocked(groupJid) {
		return Boolean(this.groups.get(String(groupJid ?? ''))?.contactsBlocked);
	}

	/** Turns the contact-card blocker on or off; returns true when the switch actually moved. */
	async setContactsBlocked(groupJid, on) {
		await this.ready;
		const group = String(groupJid ?? '');
		if (!group) return false;
		const current = { ...(this.groups.get(group) ?? {}) };
		if (Boolean(current.contactsBlocked) === Boolean(on)) return false;
		if (on) current.contactsBlocked = true;
		else delete current.contactsBlocked;
		if (Object.keys(current).length === 0) this.groups.delete(group);
		else this.groups.set(group, current);
		await this.save();
		log.info(`[groups] contacts blocker ${on ? 'on' : 'off'} in ${group}`);
		return true;
	}

	/** The people the owner let use «صفي» in this group, by id. */
	sweepAllowed(groupJid) {
		return [...(this.groups.get(String(groupJid ?? ''))?.sweepAllowed ?? [])];
	}

	isSweepAllowed(groupJid, id) {
		return this.sweepAllowed(groupJid).includes(String(id ?? '').trim());
	}

	/** Adds ids to the sweep list of one group; returns the ones that were new. */
	async addSweepAllowed(groupJid, ids) {
		await this.ready;
		const group = String(groupJid ?? '');
		const clean = [].concat(ids ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
		if (!group || clean.length === 0) return [];
		const current = { ...(this.groups.get(group) ?? {}) };
		const list = new Set(current.sweepAllowed ?? []);
		const added = clean.filter((id) => !list.has(id));
		if (added.length === 0) return [];
		for (const id of added) list.add(id);
		current.sweepAllowed = [...list];
		this.groups.set(group, current);
		await this.save();
		log.info(`[groups] sweep allowed for ${added.length} id(s) in ${group}`);
		return added;
	}

	/** Removes ids from the sweep list, or the whole list when no ids are given. */
	async removeSweepAllowed(groupJid, ids) {
		await this.ready;
		const group = String(groupJid ?? '');
		if (!group) return 0;
		const current = { ...(this.groups.get(group) ?? {}) };
		const list = new Set(current.sweepAllowed ?? []);
		const before = list.size;
		const clean = [].concat(ids ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
		if (clean.length === 0) list.clear();
		else for (const id of clean) list.delete(id);
		const removed = before - list.size;
		if (removed === 0) return 0;
		if (list.size === 0) delete current.sweepAllowed;
		else current.sweepAllowed = [...list];
		if (Object.keys(current).length === 0) this.groups.delete(group);
		else this.groups.set(group, current);
		await this.save();
		log.info(`[groups] sweep removed for ${removed} id(s) in ${group}`);
		return removed;
	}

	/** Everyone the bot removed from this group, so it can remove them again if they come back. */
	kicked(groupJid) {
		return [...(this.groups.get(String(groupJid ?? ''))?.kicked ?? [])];
	}

	isKicked(groupJid, id) {
		const clean = String(id ?? '').trim();
		if (!clean) return false;
		return (this.groups.get(String(groupJid ?? ''))?.kicked ?? []).includes(clean);
	}

	/** Remembers ids the bot removed; returns the ones that were new. */
	async addKicked(groupJid, ids) {
		await this.ready;
		const group = String(groupJid ?? '');
		if (!group) return [];
		const current = { ...(this.groups.get(group) ?? {}) };
		const set = new Set(current.kicked ?? []);
		const added = [];
		for (const id of [].concat(ids ?? [])) {
			const clean = String(id ?? '').trim();
			if (!clean || set.has(clean)) continue;
			set.add(clean);
			added.push(clean);
		}
		if (added.length === 0) return [];
		current.kicked = [...set].sort();
		this.groups.set(group, current);
		await this.save();
		log.info(`[groups] keeping ${added.join(', ')} out of ${group}`);
		return added;
	}

	/** Forgets everyone removed from this group; returns how many were forgotten. */
	async clearKicked(groupJid) {
		await this.ready;
		const group = String(groupJid ?? '');
		const current = { ...(this.groups.get(group) ?? {}) };
		const count = (current.kicked ?? []).length;
		if (count === 0) return 0;
		delete current.kicked;
		if (Object.keys(current).length === 0) this.groups.delete(group);
		else this.groups.set(group, current);
		await this.save();
		log.info(`[groups] cleared ${count} kicked id(s) in ${group}`);
		return count;
	}

	/** Every group with at least one switch on. */
	groupCount() {
		return this.groups.size;
	}
}
