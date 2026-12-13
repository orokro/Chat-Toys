/*
	ChatResumeMarks: restarting ChatToys must not re-run YouTube backlog commands.
	Run: node --test tests/chat/chatResumeMarks.test.mjs
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatResumeMarks } from '../../src/renderer/scripts/ChatResumeMarks.js';

const NOW_MS = Date.UTC(2026, 11, 12, 20, 0, 0);
const US = (ms) => ms * 1000;

/**
 * In-memory Storage stand-in that counts writes.
 * @param {String|null} initial - initial raw value
 * @returns {Object} storage
 */
function memStorage(initial = null) {
	const data = new Map();
	if (initial !== null)
		data.set('k', initial);
	return {
		writes: 0,
		getItem: (k) => (data.has(k) ? data.get(k) : null),
		setItem(k, v) { this.writes++; data.set(k, String(v)); },
		raw: () => data.get('k'),
	};
}

/**
 * Builds a ChatResumeMarks on the given storage ("one app session").
 * @param {Object} storage - storage
 * @param {Object} [extra] - extra options
 * @returns {ChatResumeMarks} marks
 */
function session(storage, extra = {}) {
	return new ChatResumeMarks({ storage, key: 'k', saveDelayMs: 60000, now: () => NOW_MS, ...extra });
}

test('first run ever: nothing is skipped', () => {
	const m = session(memStorage());
	assert.equal(m.isAlreadyHandled('vidA', US(NOW_MS)), false);
});

test('after a restart, the backlog up to the mark is skipped and newer messages run', () => {
	const storage = memStorage();
	const before = session(storage);
	before.noteHandled('vidA', US(NOW_MS - 5000));
	before.noteHandled('vidA', US(NOW_MS - 1000));
	before.flush();

	const after = session(storage);
	assert.equal(after.isAlreadyHandled('vidA', US(NOW_MS - 5000)), true, 'old backlog message');
	assert.equal(after.isAlreadyHandled('vidA', US(NOW_MS - 1000)), true, 'the last handled message');
	assert.equal(after.isAlreadyHandled('vidA', US(NOW_MS - 1000) + 1), false, 'sent while ChatToys was closed');
});

test('marks are per stream', () => {
	const storage = memStorage();
	const before = session(storage);
	before.noteHandled('vidA', US(NOW_MS));
	before.flush();

	const after = session(storage);
	assert.equal(after.isAlreadyHandled('vidB', US(NOW_MS - 60000)), false);
});

test('within a session, only the startup marks are used (late, older messages still run)', () => {
	const m = session(memStorage());
	m.noteHandled('vidA', US(NOW_MS));
	assert.equal(m.isAlreadyHandled('vidA', US(NOW_MS - 30000)), false);
});

test('missing stream id or timestamp never skips and is never saved', () => {
	const storage = memStorage();
	const m = session(storage);
	m.noteHandled(undefined, US(NOW_MS));
	m.noteHandled('vidA', undefined);
	m.noteHandled('vidA', NaN);
	m.flush();
	assert.equal(storage.writes, 0);
	assert.equal(m.isAlreadyHandled(undefined, US(NOW_MS)), false);
	assert.equal(m.isAlreadyHandled('vidA', undefined), false);
});

test('saves are batched: many messages, one write', () => {
	const storage = memStorage();
	const m = session(storage);
	for (let i = 0; i < 500; i++)
		m.noteHandled('vidA', US(NOW_MS) + i);
	m.flush();
	m.flush();
	assert.equal(storage.writes, 1);
	assert.deepEqual(JSON.parse(storage.raw()), { vidA: US(NOW_MS) + 499 });
});

test('the timer writes on its own', async () => {
	const storage = memStorage();
	const m = session(storage, { saveDelayMs: 10 });
	m.noteHandled('vidA', US(NOW_MS));
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(storage.writes, 1);
});

test('stale marks are dropped so storage cannot grow', () => {
	const old = US(NOW_MS - 3 * 24 * 60 * 60 * 1000);
	const storage = memStorage(JSON.stringify({ oldVid: old, vidA: US(NOW_MS - 1000) }));
	const m = session(storage);
	assert.equal(m.isAlreadyHandled('oldVid', old), false);
	m.noteHandled('vidB', US(NOW_MS));
	m.flush();
	assert.deepEqual(Object.keys(JSON.parse(storage.raw())).sort(), ['vidA', 'vidB']);
});

test('corrupt or missing storage never throws', () => {
	for (const bad of ['not json', '[1,2]', 'null', '{"vidA":"x"}']) {
		const m = session(memStorage(bad));
		assert.equal(m.isAlreadyHandled('vidA', US(NOW_MS)), false);
	}
	const none = new ChatResumeMarks({ storage: null });
	none.noteHandled('vidA', 1);
	none.flush();
	const throwing = session({ getItem() { throw new Error('nope'); }, setItem() { throw new Error('nope'); } });
	throwing.noteHandled('vidA', US(NOW_MS));
	throwing.flush();
});
