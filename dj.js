import { basename } from 'node:path';
import { AudioPlayerStatus, CallStatus, createAudioPlayer, createAudioResource, entersState } from 'baileys-voip';
import { log } from './logger.js';

function describeEnd(reason) {
	if (!reason) return '';
	if (reason.by === 'peer') return `ended by the other side${reason.reason ? `: ${reason.reason}` : ''}`;
	if (reason.by === 'media') return `media failed: ${reason.reason}${reason.detail ? ` (${reason.detail})` : ''}`;
	if (reason.by === 'connection') return 'the WhatsApp connection closed';
	return 'ended here';
}

/**
 * Owns one call and one audio player.
 *
 * `play()` makes sure a call is up, then plays the queue one file at a time; when a
 * file finishes the next one starts by itself.
 */
export class DJ {
	constructor({ calls, targetJid, queue, autoHangupWhenQueueEmpty = true, activeTimeoutMs = 45_000 }) {
		this.calls = calls;
		this.targetJid = targetJid;
		this.queue = queue;
		this.autoHangup = autoHangupWhenQueueEmpty;
		this.activeTimeoutMs = activeTimeoutMs;
		this.call = null;
		this.currentTrack = null;
		this.connecting = null;

		this.player = createAudioPlayer();
		this.player.on('stateChange', (oldState, newState) => {
			const track = this.currentTrack ? basename(this.currentTrack) : 'nothing';
			log.info(`[player] ${oldState.status} -> ${newState.status} (${track})`);
			if (oldState.status !== AudioPlayerStatus.Idle && newState.status === AudioPlayerStatus.Idle) {
				// A file finished or was stopped. Let the call that asked for it settle first.
				setImmediate(() => this.advance());
			}
		});
		this.player.on('error', (error) => log.error('[player] error:', error?.message ?? error));
	}

	/** Adds tracks and makes sure a call is up and something is playing. Returns the queue length. */
	async play(tracks) {
		const list = Array.isArray(tracks) ? tracks : [tracks];
		this.queue.add(list);
		await this.ensureCall();
		if (this.player.state.status === AudioPlayerStatus.Idle) this.advance();
		return this.queue.length;
	}

	async ensureCall() {
		if (this.call && this.call.status !== CallStatus.Ended) return this.call;
		if (this.connecting) return this.connecting;
		this.connecting = this.placeCall().finally(() => {
			this.connecting = null;
		});
		return this.connecting;
	}

	async placeCall() {
		log.info(`[call] calling ${this.targetJid}`);
		const call = await this.calls.place(this.targetJid);
		this.call = call;
		call.on('stateChange', (oldState, newState) => {
			const why = newState.endReason ? ` (${describeEnd(newState.endReason)})` : '';
			log.info(`[call] ${oldState.status} -> ${newState.status}${why}`);
			if (newState.status === CallStatus.Ended) this.onCallEnded(newState.endReason);
		});
		try {
			await entersState(call, CallStatus.Active, this.activeTimeoutMs);
		} catch {
			log.warn(`[call] not answered within ${Math.round(this.activeTimeoutMs / 1000)}s, hanging up`);
			await call.hangup().catch(() => {});
			if (this.call === call) this.call = null;
			throw new Error('The call was not answered.');
		}
		call.subscribe(this.player);
		log.info('[call] active: audio is going into the call now');
		return call;
	}

	/** Starts the next queued file if the player is free. */
	advance() {
		if (this.player.state.status !== AudioPlayerStatus.Idle) return;
		const track = this.queue.next();
		if (!track) {
			this.currentTrack = null;
			if (this.autoHangup && this.call) {
				log.info('[queue] empty, hanging up');
				void this.stop();
			}
			return;
		}
		this.currentTrack = track;
		try {
			this.player.play(createAudioResource(track, { metadata: { track } }));
			log.info(`[queue] playing ${basename(track)} (${this.queue.length} waiting)`);
		} catch (error) {
			log.error(`[queue] cannot play ${basename(track)}:`, error?.message ?? error);
			this.currentTrack = null;
			setImmediate(() => this.advance());
		}
	}

	/** Stops the current file and starts the next one. Returns the file that was skipped. */
	skip() {
		const skipped = this.currentTrack;
		this.currentTrack = null;
		if (this.player.state.status !== AudioPlayerStatus.Idle) this.player.stop();
		else this.advance();
		return skipped;
	}

	/** Clears the queue, stops the player and hangs up. Returns how many files were dropped. */
	async stop() {
		const dropped = this.queue.clear();
		this.currentTrack = null;
		if (this.player.state.status !== AudioPlayerStatus.Idle) this.player.stop();
		const call = this.call;
		this.call = null;
		if (call && call.status !== CallStatus.Ended) {
			await call.hangup().catch((error) => log.warn('[call] hangup failed:', error?.message ?? error));
			log.info('[call] hung up');
		}
		return dropped;
	}

	/** The call ended. Our own hangup is already reported by stop(). */
	onCallEnded(reason) {
		const local = reason?.by === 'local';
		this.call = null;
		this.currentTrack = null;
		const dropped = this.queue.clear();
		if (this.player.state.status !== AudioPlayerStatus.Idle) this.player.stop();
		if (!local) log.info(`[call] call over (${describeEnd(reason)}), cleared ${dropped} queued file(s)`);
	}

	/** A short plain-text summary for the chat. */
	describe() {
		const call = this.call;
		const lines = [`Call: ${call ? call.status : 'none'}`];
		if (call?.state?.endReason) lines.push(`Ended: ${describeEnd(call.state.endReason)}`);
		lines.push(`Playing: ${this.currentTrack ? basename(this.currentTrack) : 'nothing'}`);
		lines.push(`Queue: ${this.queue.length}`);
		if (this.queue.length > 0) {
			lines.push(...this.queue.toArray().slice(0, 5).map((track, index) => `${index + 1}. ${basename(track)}`));
		}
		return lines.join('\n');
	}
}
