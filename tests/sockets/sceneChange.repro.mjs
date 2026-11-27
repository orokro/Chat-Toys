/*
	sceneChange.repro.mjs
	---------------------

	Reproduction attempts for the "chat goes blank after an OBS scene change"
	report (Nov 2026). Simulates the dashboard (writer) plus Chat Legacy widget
	pages (readers) coming and going the way OBS browser sources do when a
	scene changes, using the real SocketServer and the real socketRef client.

	Run:
		node --expose-gc --experimental-detect-module --test --test-force-exit tests/sockets/sceneChange.repro.mjs
*/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SocketServer } from '../../src/main/system/sockets/SocketServer.js';

let pageSeq = 0;

/**
 * Loads a fresh copy of the client module, i.e. a new browser page.
 *
 * @param {Number} port - server port
 * @returns {Promise<Object>} the page's socketRef module
 */
async function newPage(port) {
	const mod = await import(`../../src/renderer/scripts/sockets/socketRef.js?scene=${++pageSeq}`);
	mod.setGlobalSocketRefPort(port);
	return mod;
}

/**
 * @param {Number} ms
 * @returns {Promise<void>}
 */
function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * Polls until fn() is truthy.
 *
 * @param {Function} fn
 * @param {String} label
 * @param {Number} timeout
 */
async function waitFor(fn, label = 'condition', timeout = 3000) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try { if (await fn()) return; } catch (_) { /* keep waiting */ }
		await wait(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

let S;
before(async () => {
	const httpServer = http.createServer();
	await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
	const server = new SocketServer();
	server.attach(httpServer);
	S = { server, httpServer, port: httpServer.address().port };
});
after(async () => {
	S.server.detach();
	await new Promise(r => S.httpServer.close(r));
});

/**
 * Server-side sockets that weren't there before `fn` ran (i.e. the page's).
 *
 * @param {Function} fn - async fn that opens a page
 * @returns {Promise<Array>} [result, newSockets]
 */
async function trackSockets(fn) {
	const before = new Set(S.server.wss.clients);
	const result = await fn();
	await waitFor(() => S.server.wss.clients.size > before.size, 'page socket');
	const mine = [...S.server.wss.clients].filter(s => !before.has(s));
	return [result, mine];
}

/**
 * Mimics the dashboard's Chat (legacy) toy: settings + chatLog writers.
 *
 * @param {Object} page
 * @returns {Object}
 */
function makeApp(page) {
	const settings = page.socketShallowRef('chat-settings', { enableChatBox: true, chatWidgetBox: { x: 0, y: 0, width: 300, height: 400 } });
	const chatLog = page.socketShallowRef('chat__chatlog', []);
	const frame = page.socketShallowRef('chat__chatframepath', '/frame.png');
	const points = page.socketShallowRef('chat__pointsdata', []);
	const general = page.socketShallowRef('general-settings', { theme: 'x' });
	let n = 0;
	const push = () => {
		const next = [...chatLog.value, { id: ++n, author: 'u' + n, message: 'msg ' + n }];
		while (next.length > 100) next.shift();
		chatLog.value = next;
	};
	return { settings, chatLog, frame, points, general, push, count: () => n };
}

/**
 * Mimics ChatBoxWidget + useToySettings + keepAliveSocket + Live.vue refs.
 *
 * @param {Object} page
 * @returns {Object}
 */
function makeWidget(page) {
	const general = page.socketRef('general-settings', 'foo');            // Live.vue (writable!)
	const settings = page.socketShallowRefReadOnly('chat-settings', 'uninitialized');
	const demoMode = page.socketShallowRefReadOnly('demoMode', false);
	const chatLog = page.socketShallowRefReadOnly('chat__chatlog', '');
	const frame = page.socketShallowRefReadOnly('chat__chatframepath', null);
	const points = page.socketShallowRefReadOnly('chat__pointsdata', null);
	const live = page.socketShallowRef('live-state-chat-liveChat', 'Z_0');
	const obs = page.socketShallowRef('obsStatus', `${Date.now()}:false`);
	const beat = setInterval(() => { live.value = `O_${Date.now()}`; }, 100);
	return {
		general, settings, demoMode, chatLog, frame, points, live, obs,
		ready: () => settings.value !== 'uninitialized',
		lastId: () => Array.isArray(chatLog.value) && chatLog.value.length ? chatLog.value[chatLog.value.length - 1].id : null,
		stop: () => clearInterval(beat),
	};
}

test('scene change: old source closes, new source for the same widget opens', async () => {
	const appPage = await newPage(S.port);
	const app = makeApp(appPage);
	await waitFor(() => S.server.store.get('chat-settings'), 'app seeded settings');
	const ticker = setInterval(app.push, 50);

	const [wA, sockA] = await trackSockets(async () => makeWidget(await newPage(S.port)));
	await waitFor(() => wA.ready() && wA.lastId() === app.count(), 'widget A live');

	// scene change: A goes away, B (another browser source, same URL) loads
	wA.stop();
	sockA.forEach(s => s.terminate());
	const wB = makeWidget(await newPage(S.port));
	await waitFor(() => wB.ready(), 'widget B got settings');
	await waitFor(() => wB.lastId() === app.count(), 'widget B follows chat');
	await wait(300);
	assert.ok(wB.lastId() >= app.count() - 1, 'B still following after a while');
	assert.equal(typeof app.general.value, 'object', 'general-settings not clobbered');

	clearInterval(ticker);
	wB.stop();
});

test('scene change with overlap: new source opens before the old one closes (transition)', async () => {
	const appPage = await newPage(S.port);
	const app = makeApp(appPage);
	await wait(100);
	const ticker = setInterval(app.push, 50);

	const [wA, sockA] = await trackSockets(async () => makeWidget(await newPage(S.port)));
	await waitFor(() => wA.ready(), 'A ready');
	const wB = makeWidget(await newPage(S.port));
	await wait(150);
	wA.stop();
	sockA.forEach(s => s.terminate());
	await waitFor(() => wB.ready() && wB.lastId() === app.count(), 'B live after A closes');

	// and back again: B closes, C opens
	const wC = makeWidget(await newPage(S.port));
	await waitFor(() => wC.ready() && wC.lastId() === app.count(), 'C live');

	clearInterval(ticker);
	wB.stop();
	wC.stop();
});

test('many scene flips in a row do not starve a fresh page', async () => {
	const appPage = await newPage(S.port);
	const app = makeApp(appPage);
	await wait(100);
	const ticker = setInterval(app.push, 20);

	for (let i = 0; i < 10; i++) {
		const [w, socks] = await trackSockets(async () => makeWidget(await newPage(S.port)));
		await waitFor(() => w.ready() && w.lastId() >= app.count() - 2, `flip ${i} live`);
		w.stop();
		socks.forEach(s => s.terminate());
	}

	clearInterval(ticker);
	const st = S.server.stats();
	assert.ok(st.subscribedKeys < 50, 'subscriptions are released when pages close: ' + st.subscribedKeys);
});
