/*
	ChatResumeMarks.js
	------------------

	Stops a ChatToys restart from re-running YouTube chat commands.

	When YouTube chat (re)connects it sends a screenful of recent messages.
	ChatProcessor's seen-ID set catches repeats within a session, but it's
	in memory only, so after a restart that backlog looks brand new and every
	!command in it runs again, out of context.

	So for each YouTube stream we remember the newest message timestamp we've
	handled (YouTube's own timestampUsec, so the PC clock doesn't matter).
	On startup, messages at or before that mark are skipped. Messages sent
	while ChatToys was closed are newer than the mark, so they still run.

	Skipping only compares against the marks LOADED AT STARTUP. Within a
	session the seen-ID set does the de-duping, so a message that arrives
	late with an older timestamp (e.g. held for review, then approved) still
	gets through.

	Cost: one small localStorage entry, a few dozen bytes per stream. Saved
	at most once per saveDelayMs while chat is moving, plus on unload.
	Marks older than maxAgeMs are dropped, so it can't grow.
*/

/** Default localStorage key. */
const DEFAULT_KEY = 'ct-chat-resume-marks';

/** Default: write at most this often (ms). */
const DEFAULT_SAVE_DELAY_MS = 3000;

/** Default: forget a stream's mark after this long (ms). */
const DEFAULT_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;


/**
 * Per-stream "already handled up to" timestamps, persisted across restarts.
 */
export class ChatResumeMarks {

	/**
	 * Loads the marks saved by the previous session.
	 *
	 * @param {Object} [options] - OPTIONAL settings
	 * @param {Storage} [options.storage] - where to persist (default: localStorage)
	 * @param {String} [options.key] - storage key
	 * @param {Number} [options.saveDelayMs] - min ms between writes
	 * @param {Number} [options.maxAgeMs] - drop marks older than this
	 * @param {Function} [options.now] - returns epoch ms (for tests)
	 */
	constructor(options = {}) {

		this.storage = options.storage !== undefined ? options.storage : globalThis.localStorage;
		this.key = options.key || DEFAULT_KEY;
		this.saveDelayMs = options.saveDelayMs ?? DEFAULT_SAVE_DELAY_MS;
		this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
		this.now = options.now || (() => Date.now());

		/** @type {Object<String, Number>} marks from the previous session; never changes */
		this.startupMarks = this._load();

		/** @type {Object<String, Number>} marks as of now; what gets saved */
		this.marks = { ...this.startupMarks };

		/** Pending save timer, if any. */
		this._saveTimer = null;

		/** True when marks changed since the last save. */
		this._dirty = false;
	}


	/**
	 * True when this message was already handled by a previous session.
	 *
	 * @param {String} streamID - YouTube stream / video ID
	 * @param {Number} timeUsec - the message's timestampUsec
	 * @returns {Boolean} true to skip it
	 */
	isAlreadyHandled(streamID, timeUsec) {
		if (!streamID || !Number.isFinite(timeUsec))
			return false;
		const mark = this.startupMarks[streamID];
		return mark !== undefined && timeUsec <= mark;
	}


	/**
	 * Records that a message was handled, and schedules a save.
	 *
	 * @param {String} streamID - YouTube stream / video ID
	 * @param {Number} timeUsec - the message's timestampUsec
	 */
	noteHandled(streamID, timeUsec) {
		if (!streamID || !Number.isFinite(timeUsec))
			return;
		if (this.marks[streamID] !== undefined && timeUsec <= this.marks[streamID])
			return;
		this.marks[streamID] = timeUsec;
		this._dirty = true;
		if (!this._saveTimer) {
			this._saveTimer = setTimeout(() => this.flush(), this.saveDelayMs);
			// Node only (tests): don't let a pending save keep the process alive
			this._saveTimer?.unref?.();
		}
	}


	/**
	 * Writes pending changes now (call on unload).
	 */
	flush() {
		if (this._saveTimer) {
			clearTimeout(this._saveTimer);
			this._saveTimer = null;
		}
		if (!this._dirty || !this.storage)
			return;
		this._dirty = false;
		try {
			this.storage.setItem(this.key, JSON.stringify(this._pruned(this.marks)));
		} catch (e) {
			console.warn('[ChatResumeMarks] could not save:', e);
		}
	}


	/**
	 * Reads saved marks, dropping stale or malformed entries. Never throws.
	 * @returns {Object<String, Number>} marks
	 */
	_load() {
		if (!this.storage)
			return {};
		try {
			const raw = JSON.parse(this.storage.getItem(this.key) || '{}');
			if (!raw || typeof raw !== 'object' || Array.isArray(raw))
				return {};
			const clean = {};
			for (const [id, t] of Object.entries(raw))
				if (typeof id === 'string' && Number.isFinite(t))
					clean[id] = t;
			return this._pruned(clean);
		} catch (e) {
			return {};
		}
	}


	/**
	 * Copy of marks without the ones older than maxAgeMs.
	 * @param {Object<String, Number>} marks - marks to prune
	 * @returns {Object<String, Number>} pruned copy
	 */
	_pruned(marks) {
		const cutoffUsec = (this.now() - this.maxAgeMs) * 1000;
		const out = {};
		for (const [id, t] of Object.entries(marks))
			if (t >= cutoffUsec)
				out[id] = t;
		return out;
	}

}
