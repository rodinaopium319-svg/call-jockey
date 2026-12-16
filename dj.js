import { AudioPlayerStatus, CallStatus, StreamType, createAudioPlayer, createAudioResource, entersState } from 'baileys-voip';
import { transcode } from './audio.js';
import { logMemory } from './memory.js';
import { log } from './logger.js';
import { callJid, config } from './config.js';
import { trackLabel } from './queue.js';
import { openSearchAudio, openYtAudio } from './yt.js';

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
	constructor({ calls, targetJid, targetKind = 'direct', queue, autoHangupWhenQueueEmpty = true, activeTimeoutMs = 45_000, groupActiveTimeoutMs = 120_000, notify = () => {} }) {
		this.calls = calls;
		this.targetJid = targetJid;
		this.targetKind = targetKind;
		this.groupActiveTimeoutMs = groupActiveTimeoutMs;
		this.queue = queue;
		this.autoHangup = autoHangupWhenQueueEmpty;
		this.activeTimeoutMs = activeTimeoutMs;
		this.call = null;
		this.currentTrack = null;
		this.connecting = null;
		this.starting = false;
		this.answered = false;
		this.volume = 1;
		this.currentResource = null;
		this.idleTimer = null;
		this.activeList = null;
		this.notify = notify;

		this.player = createAudioPlayer();
		this.player.on('stateChange', (oldState, newState) => {
			const track = trackLabel(this.currentTrack);
			log.info(`[player] ${oldState.status} -> ${newState.status} (${track})`);
			if (newState.status === AudioPlayerStatus.Idle) this.currentResource = null;
			if (oldState.status !== AudioPlayerStatus.Idle && newState.status === AudioPlayerStatus.Idle) {
				// A file finished or was stopped. Let the call that asked for it settle first.
				setImmediate(() => this.advance());
			}
		});
		this.player.on('error', (error) => {
			// The player stops itself on an error, which used to reach the auto-hangup path.
			log.error('[player] error:', error?.message ?? error);
			this.notify(`في مشكلة في الصوت: ${error?.message ?? error}`);
		});
	}

	/** Adds tracks and makes sure a call is up and something is playing. Returns the queue length. */
	async play(tracks, { target, ownerDirect = false } = {}) {
		const list = Array.isArray(tracks) ? tracks : [tracks];
		this.cancelIdleHangup();
		const liveAnswered = this.answered && this.call && this.call.status !== CallStatus.Ended;
		if (target?.jid && target.jid !== this.targetJid && !liveAnswered) {
			// A command from another chat takes the bot there: one call at a time.
			if (this.call || this.queue.length > 0 || this.player.state.status !== AudioPlayerStatus.Idle) {
				log.info(`[call] moving from ${this.targetJid} to ${target.jid}`);
				await this.stop();
			}
			this.targetJid = target.jid;
			this.targetKind = target.kind === 'group' ? 'group' : 'direct';
		}
		const first = list[0];
		// Open a link before dialing, so a dead link fails in the chat instead of in a live call.
		if (first && typeof first === 'object' && !first.stream && !first.resolve && this.player.state.status === AudioPlayerStatus.Idle && !this.currentTrack) {
			try {
				first.stream = await openYtAudio(first.url);
			} catch (error) {
				this.notify(`مش عارف أشغّل ده: ${error?.message ?? error}`);
				throw error;
			}
		}
		const live = this.call && this.call.status !== CallStatus.Ended;
		if (!live && !this.answered && !config.autoDialOnPlay && !ownerDirect) {
			// Nobody asked for a call: a song on its own never dials anyone. The owner asks for a
			// link, or rings the bot, and the music goes into that call.
			for (const track of list) {
				if (track?.stream) {
					track.stream.destroy();
					track.stream = null;
				}
			}
			// Once every two minutes: repeating it on every command is noise while he sorts the call out.
			if (Date.now() - (this.lastNoCallAt ?? 0) > 120_000) {
				this.lastNoCallAt = Date.now();
				this.notify('مفيش مكالمة شغالة دلوقتي. اكتب «لينك» وأنا أبعتلك رابط تدخل بيه، أو اتصل عليّ وأنا أرد.');
			}
			return 0;
		}
		this.queue.add(list);
		try {
			await this.ensureCall();
		} catch (error) {
			for (const track of list) {
				if (track?.stream) {
					track.stream.destroy();
					track.stream = null;
				}
			}
			this.queue.clear();
			throw error;
		}
		if (this.player.state.status === AudioPlayerStatus.Idle) void this.advance();
		return this.queue.length;
	}

	/**
	 * Queues a numbered list of song names in the order he wrote them.
	 *
	 * Each name is searched when its turn comes, and the next one is opened while the current song
	 * plays, so the list runs back to back instead of stopping between tracks.
	 */
	async playList(songs, { name = '', target, ownerDirect = false } = {}) {
		const total = songs.length;
		const tracks = songs.map((text, index) => ({
			label: text,
			playlist: { index: index + 1, total, name },
			resolve: () => openSearchAudio(text),
		}));
		// The first song is opened before dialing, so the call starts with audio in it instead of silence.
		const first = tracks[0];
		if (first) {
			try {
				const found = await first.resolve();
				first.stream = found.stream;
				first.label = found.title || first.label;
				first.channel = found.channel;
			} catch (error) {
				log.warn(`[list] the first song could not be opened: ${error?.message ?? error}`);
			}
		}
		this.activeList = { name, total, index: 0 };
		const waiting = await this.play(tracks, { target, ownerDirect });
		if (waiting === 0) this.activeList = null;
		return waiting;
	}

	/** True when there is a call this instance is attached to right now. */
	hasLiveCall() {
		return Boolean(this.call && this.call.status !== CallStatus.Ended);
	}

	async ensureCall() {
		if (this.call && this.call.status !== CallStatus.Ended) return this.call;
		if (this.connecting) return this.connecting;
		this.connecting = this.placeCall().finally(() => {
			this.connecting = null;
		});
		return this.connecting;
	}

	/** Watches one call: state changes, and who comes and goes in a group call. */
	attach(call) {
		call.on?.('waitingRoom', (room) => void this.drainWaitingRoom(call, room));
		if (call.waitingRoom) void this.drainWaitingRoom(call, call.waitingRoom);
		call.on?.('participantJoin', (participant) => log.info(`[call] joined: ${participant?.jid ?? 'someone'}`));
		call.on?.('participantLeave', (participant) => log.info(`[call] left: ${participant?.jid ?? 'someone'}`));
		call.on('stateChange', (oldState, newState) => {
			const why = newState.endReason ? ` (${describeEnd(newState.endReason)})` : '';
			log.info(`[call] ${oldState.status} -> ${newState.status}${why}`);
			logMemory(`call ${newState.status}`);
			if (newState.status === CallStatus.Ended) this.onCallEnded(newState.endReason);
		});
	}

	/**
	 * Lets everyone waiting at the door in, immediately. The bot opened the call, so nobody should
	 * sit on "waiting for the link creator's approval".
	 */
	async drainWaitingRoom(call, room) {
		const users = room?.users ?? [];
		if (users.length === 0) return;
		if (!room?.isAdmin) {
			log.warn(`[call] ${users.length} waiting to join, but this device is not allowed to admit them`);
			return;
		}
		for (const user of users) {
			try {
				await call.admit(user.jid);
				log.info(`[call] admitted ${user.jid} from the waiting room`);
			} catch (error) {
				log.warn(`[call] could not admit ${user.jid}: ${error?.message ?? error}`);
			}
		}
	}

	/**
	 * Takes over a call that is already up because someone rang the bot and it answered.
	 * Commands from the chat then play into that call instead of dialing a new one.
	 */
	adopt(call, { kind = 'direct', jid = callJid() } = {}) {
		if (this.call && this.call !== call && this.call.status !== CallStatus.Ended) {
			log.info('[call] one call at a time: hanging up the other one');
			void this.call.hangup().catch(() => {});
		}
		this.call = call;
		this.targetKind = kind === 'group' ? 'group' : 'direct';
		this.targetJid = jid;
		this.answered = true;
		this.attach(call);
		void (async () => {
			try {
				if (call.status !== CallStatus.Active) {
					await entersState(call, CallStatus.Active, this.groupActiveTimeoutMs);
				}
			} catch {
				log.warn('[call] the call we joined never became active');
			}
			call.subscribe(this.player);
			log.info(`[call] joined: ${this.targetKind} ${this.targetJid}`);
			if (this.player.state.status === AudioPlayerStatus.Idle && this.queue.length > 0) void this.advance();
		})();
		return call;
	}

	async placeCall() {
		const group = this.targetKind === 'group';
		log.info(`[call] ${group ? 'group call in' : 'calling'} ${this.targetJid}`);
		const call = group ? await this.calls.placeGroupCall(this.targetJid) : await this.calls.place(this.targetJid);
		this.call = call;
		this.answered = false;
		this.attach(call);
		// A call link the bot made should never park anyone in a waiting room: whoever the owner
		// sends the link to walks straight in.
		try {
			if (typeof call.setApprovalRequired !== 'function') throw new Error('this build has no setApprovalRequired');
			await call.setApprovalRequired(false);
			log.info('[call] waiting room is off: anyone with the link joins without approval');
		} catch (error) {
			log.warn(`[call] could not switch the waiting room off: ${error?.message ?? error}`);
		}
		const waitMs = group ? this.groupActiveTimeoutMs : this.activeTimeoutMs;
		try {
			await entersState(call, CallStatus.Active, waitMs);
		} catch {
			log.warn(`[call] not active within ${Math.round(waitMs / 1000)}s, hanging up`);
			await call.hangup().catch(() => {});
			if (this.call === call) this.call = null;
			throw new Error('The call was not answered.');
		}
		call.subscribe(this.player);
		log.info('[call] active: audio is going into the call now');
		return call;
	}

	/**
	 * Hangs up only after the queue has stayed empty for a moment.
	 *
	 * A skip tears the old resource down before the next one is registered, and the player briefly
	 * reports Idle in between. Hanging up on that first Idle ended calls a few seconds into the next
	 * track, so the decision waits for a quiet second instead.
	 */
	scheduleIdleHangup() {
		if (!this.autoHangup || !this.call || this.answered) return;
		this.cancelIdleHangup();
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (this.queue.length > 0 || this.starting || this.currentTrack) return;
			if (this.player.state.status !== AudioPlayerStatus.Idle) return;
			if (!this.call) return;
			log.info('[queue] empty and nothing playing, hanging up');
			void this.stop();
		}, 1500);
	}

	cancelIdleHangup() {
		if (!this.idleTimer) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = null;
	}

	/** Sets the gain as a percentage, 0 to 200. Applies to the track that is playing, no restart. */
	setVolumePercent(percent) {
		const clamped = Math.max(0, Math.min(200, Math.round(Number(percent) || 0)));
		this.volume = clamped / 100;
		this.currentResource?.volume?.setVolume(this.volume);
		log.info(`[player] volume ${clamped}%`);
		return clamped;
	}

	/** The current gain as a percentage. */
	getVolumePercent() {
		return Math.round(this.volume * 100);
	}

	/** Starts the next queued track if the player is free. */
	async advance() {
		if (this.starting) return;
		if (this.player.state.status !== AudioPlayerStatus.Idle) return;
		const track = this.queue.next();
		if (!track) {
			this.currentTrack = null;
			const finished = this.activeList;
			if (finished) {
				this.activeList = null;
				log.info(`[list] finished ${finished.name || 'the list'} (${finished.total} song(s))`);
				this.notify(`خلصت${finished.name ? ` «${finished.name}»` : ' القائمة'} — ${finished.total}/${finished.total}`);
			}
			this.scheduleIdleHangup();
			return;
		}
		this.cancelIdleHangup();
		this.starting = true;
		this.currentTrack = track;
		try {
			const resource = await this.resourceFor(track);
			if (this.currentTrack !== track) {
				// Skipped or stopped while the stream was opening: drop it and carry on.
				resource.destroy?.();
				setImmediate(() => void this.advance());
				return;
			}
			if (!this.hasLiveCall()) {
				// The call ended while this track was opening: nothing to play into, so stop here
				// instead of running through the rest of the list against a call that is gone.
				resource.destroy?.();
				this.currentTrack = null;
				this.activeList = null;
				this.queue.clear();
				log.info('[queue] the call was gone before the track started, stopping here');
				return;
			}
			this.currentResource = resource;
			resource.volume?.setVolume(this.volume);
			this.player.play(resource);
			log.info(`[queue] playing ${trackLabel(track)} (${this.queue.length} waiting)`);
			if (track.playlist) {
				const { index, total, name } = track.playlist;
				if (this.activeList) this.activeList.index = index;
				log.info(`[list] ${index}/${total} — ${trackLabel(track)}${name ? ` (${name})` : ''}`);
				this.notify(`${index}/${total} — ${trackLabel(track)}`);
			}
			this.prefetchNext();
		} catch (error) {
			log.error(`[queue] cannot play ${trackLabel(track)}:`, error?.message ?? error);
			this.currentTrack = null;
			if (track.playlist) {
				// One song that cannot be found never stops the list: name it and carry on.
				log.warn(`[list] skipped ${track.playlist.index}/${track.playlist.total}: ${track.label}`);
				this.notify(`مش لاقي: ${track.label} — بكمل اللي بعده`);
			} else {
				this.notify(`مقدرتش أشغّل ${trackLabel(track)}: ${error?.message ?? error}`);
			}
		} finally {
			this.starting = false;
		}
		if (this.currentTrack === null) setImmediate(() => void this.advance());
	}

	/**
	 * Opens the next song in the list while this one plays. The search takes a few seconds, and
	 * without this the list would go quiet between tracks.
	 */
	prefetchNext() {
		const next = this.queue.toArray()[0];
		if (!next || !next.resolve || next.stream || next.fetching) return;
		next.fetching = true;
		Promise.resolve()
			.then(() => next.resolve())
			.then((found) => {
				next.stream = found.stream;
				next.label = found.title || next.label;
				next.channel = found.channel;
			})
			.catch((error) => {
				next.fetchError = error;
			})
			.finally(() => {
				next.fetching = false;
			});
	}

	/** Turns a queued track into something the player can read. */
	async resourceFor(track) {
		if (typeof track !== 'string' && track.resolve && !track.stream) {
			if (track.fetchError) throw track.fetchError;
			const found = await track.resolve();
			track.stream = found.stream;
			track.label = found.title || track.label;
			track.channel = found.channel;
		}
		const source = typeof track === 'string' ? track : (track.stream ?? await openYtAudio(track.url));
		if (typeof track !== 'string') track.stream = null;
		// Our own FFmpeg pass normalises the track and limits its peaks; the player only applies gain.
		const pcm = transcode(source);
		return createAudioResource(pcm, { inputType: StreamType.Raw, metadata: { track }, inlineVolume: true });
	}

	/** Stops the current file and starts the next one. Returns the file that was skipped. */
	skip() {
		const skipped = this.currentTrack;
		this.currentTrack = null;
		if (this.player.state.status !== AudioPlayerStatus.Idle) this.player.stop();
		else void this.advance();
		return skipped;
	}

	/** Clears the queue, stops the player and hangs up. Returns how many files were dropped. */
	async stop() {
		this.cancelIdleHangup();
		for (const track of this.queue.toArray()) track?.stream?.destroy?.();
		this.activeList = null;
		const dropped = this.queue.clear();
		this.currentTrack = null;
		this.currentResource = null;
		this.volume = 1;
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
		this.cancelIdleHangup();
		const local = reason?.by === 'local';
		this.call = null;
		this.answered = false;
		this.currentResource = null;
		this.volume = 1;
		this.currentTrack = null;
		this.activeList = null;
		const dropped = this.queue.clear();
		if (this.player.state.status !== AudioPlayerStatus.Idle) this.player.stop();
		if (!local) log.info(`[call] call over (${describeEnd(reason)}), cleared ${dropped} queued file(s)`);
	}

	/** A short plain-text summary for the chat. */
	describe() {
		const call = this.call;
		const lines = [`Call: ${call ? call.status : 'none'}${call ? ` (${this.targetKind} ${this.targetJid})` : ''}`];
		if (call?.state?.endReason) lines.push(`Ended: ${describeEnd(call.state.endReason)}`);
		lines.push(`Playing: ${trackLabel(this.currentTrack)}`);
		lines.push(`Queue: ${this.queue.length}`);
		if (this.queue.length > 0) {
			lines.push(...this.queue.toArray().slice(0, 5).map((track, index) => `${index + 1}. ${trackLabel(track)}`));
		}
		return lines.join('\n');
	}
}
