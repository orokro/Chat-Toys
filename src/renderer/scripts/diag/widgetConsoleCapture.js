/*
	widgetConsoleCapture.js
	-----------------------

	Collects everything a widget page writes to its console, plus uncaught
	errors, unhandled promise rejections, failed resource loads and OBS
	source visibility changes, and ships it to the ChatToys server. The
	server keeps it per page and serves it as one copy-pasteable text blob
	at /diag/console (also reachable from Settings > OBS in the dashboard).

	Import this FIRST in a page entry (before vue or anything else), so it
	is already listening while the rest of the bundle evaluates:

		import './scripts/diag/widgetConsoleCapture.js';

	Lines go over plain HTTP, not the socket, so they still arrive when the
	socket layer is the thing that's broken. The original console methods
	are still called, so DevTools output is unchanged.

	Never throws: every hook is wrapped so capture can't break a widget.
*/

/** How often queued lines are sent, in ms. */
const FLUSH_MS = 1000;

/** Most lines kept waiting while the server is unreachable. */
const MAX_QUEUE = 1000;

/** Most lines sent in one POST. */
const MAX_BATCH = 300;

/** Longest single line, in characters. */
const MAX_LINE = 4000;

/** Longest JSON rendering of one object argument, in characters. */
const MAX_OBJ = 1000;

/** Console methods we wrap. */
const LEVELS = ['log', 'info', 'warn', 'error', 'debug'];


/**
 * Builds the server base URL the same way live.js picks the socket port:
 * in dev the page is served by Vite (8080), so the real server port comes
 * from ?port=, otherwise it's the page's own origin.
 * @returns {String} e.g. http://localhost:3001
 */
function serverBase() {
	const params = new URL(location.href).searchParams;
	const paramPort = parseInt(params.get('port') || '3001') || 3001;
	const hostPort = parseInt(location.port || '3001');
	const port = (location.port == 8080) ? paramPort : hostPort;
	return `${location.protocol}//${location.hostname}:${port}`;
}


/**
 * Makes a short random id for this page load.
 * @returns {String} id
 */
function makePageId() {
	try {
		if (crypto?.randomUUID)
			return crypto.randomUUID().slice(0, 8);
	} catch (_) { /* fall through */ }
	return Math.random().toString(36).slice(2, 10);
}


/**
 * Describes the page so the server can label it: which widget, which host
 * (OBS, VTube Studio, a normal browser), and the full URL.
 * @param {String} pageId - this page's id
 * @returns {Object} page metadata
 */
function pageMeta(pageId) {
	const params = new URL(location.href).searchParams;
	let host = 'browser';
	try {
		if (window.obsstudio)
			host = `OBS (plugin ${window.obsstudio.pluginVersion || '?'})`;
	} catch (_) { /* ignore */ }
	return {
		pageId,
		path: location.pathname,
		url: location.href,
		widget: params.get('widget') || '',
		toy: params.get('toy') || '',
		host,
		userAgent: navigator.userAgent,
		openedAt: Date.now(),
	};
}


/**
 * JSON.stringify that survives cycles, DOM nodes and huge objects.
 * @param {*} value - value to render
 * @returns {String} rendering, truncated to MAX_OBJ
 */
function safeJson(value) {
	const seen = new WeakSet();
	let out;
	try {
		out = JSON.stringify(value, (key, v) => {
			if (typeof v === 'bigint')
				return `${v}n`;
			if (typeof v === 'function')
				return `[Function ${v.name || 'anonymous'}]`;
			if (v && typeof v === 'object') {
				if (typeof Node !== 'undefined' && v instanceof Node)
					return describeNode(v);
				if (seen.has(v))
					return '[Circular]';
				seen.add(v);
			}
			return v;
		});
	} catch (e) {
		out = `[unserializable ${Object.prototype.toString.call(value)}]`;
	}
	if (out === undefined)
		out = String(value);
	return out.length > MAX_OBJ ? out.slice(0, MAX_OBJ) + '…' : out;
}


/**
 * Short description of a DOM node, e.g. <img#logo.big>.
 * @param {Node} node - node to describe
 * @returns {String} description
 */
function describeNode(node) {
	if (!node || !node.tagName)
		return `[${node?.nodeName || 'node'}]`;
	let s = '<' + node.tagName.toLowerCase();
	if (node.id)
		s += '#' + node.id;
	if (typeof node.className === 'string' && node.className.trim())
		s += '.' + node.className.trim().split(/\s+/).join('.');
	return s + '>';
}


/**
 * Renders one console argument as text.
 * @param {*} arg - console argument
 * @returns {String} text
 */
function formatArg(arg) {
	if (typeof arg === 'string')
		return arg;
	if (arg instanceof Error)
		return arg.stack && arg.stack.includes(arg.message) ? arg.stack : `${arg.name}: ${arg.message}\n${arg.stack || ''}`;
	if (arg === null || arg === undefined || typeof arg !== 'object')
		return String(arg);
	if (typeof Node !== 'undefined' && arg instanceof Node)
		return describeNode(arg);
	return safeJson(arg);
}


/**
 * Installs the capture hooks once per page.
 */
function install() {

	if (window.__ctConsoleCapture)
		return;

	const pageId = makePageId();
	const endpoint = serverBase() + '/diag/console';
	const meta = pageMeta(pageId);

	/** Unmodified console methods, so capture never logs through itself. */
	const original = {};

	/** Lines waiting to be sent. */
	const queue = [];

	/** Lines thrown away because the queue was full. */
	let dropped = 0;

	/** True while a POST is in flight. */
	let sending = false;

	window.__ctConsoleCapture = { pageId, endpoint };

	/**
	 * Queues one line. Identical back-to-back lines are collapsed into one
	 * with a repeat count, so a log in a render loop can't flood the queue.
	 * @param {String} level - log / info / warn / error / debug / event
	 * @param {String} text - the line
	 */
	function push(level, text) {
		try {
			if (text.length > MAX_LINE)
				text = text.slice(0, MAX_LINE) + '…';
			const last = queue[queue.length - 1];
			if (last && last.level === level && last.text === text) {
				last.repeat = (last.repeat || 1) + 1;
				last.lastAt = Date.now();
				return;
			}
			if (queue.length >= MAX_QUEUE) {
				queue.shift();
				dropped++;
			}
			queue.push({ t: Date.now(), level, text });
		} catch (_) { /* never break the page */ }
	}

	/**
	 * Builds the POST body for the next batch, taking lines off the queue.
	 * @returns {String|null} body, or null when there's nothing to send
	 */
	function takeBatch() {
		if (queue.length === 0 && dropped === 0)
			return null;
		const lines = queue.splice(0, MAX_BATCH);
		const body = JSON.stringify({ meta, lines, dropped });
		dropped = 0;
		return body;
	}

	/**
	 * Sends queued lines. On failure the batch goes back on the front of the
	 * queue so it's retried on the next tick.
	 */
	async function flush() {
		if (sending)
			return;
		const lines = queue.slice(0, MAX_BATCH);
		const body = takeBatch();
		if (!body)
			return;
		sending = true;
		try {
			// text/plain keeps it a "simple" request: no CORS preflight in dev
			const res = await fetch(endpoint, {
				method: 'POST',
				headers: { 'Content-Type': 'text/plain' },
				body,
				keepalive: body.length < 60000,
			});
			if (!res.ok)
				throw new Error(`HTTP ${res.status}`);
		} catch (_) {
			queue.unshift(...lines);
			while (queue.length > MAX_QUEUE) {
				queue.shift();
				dropped++;
			}
		} finally {
			sending = false;
		}
	}

	// wrap the console methods
	for (const level of LEVELS) {
		const fn = console[level];
		original[level] = typeof fn === 'function' ? fn.bind(console) : () => {};
		console[level] = function (...args) {
			try {
				push(level, args.map(formatArg).join(' '));
			} catch (_) { /* ignore */ }
			return original[level](...args);
		};
	}

	// uncaught errors, plus failed <img>/<script>/<link> loads (capture phase)
	window.addEventListener('error', (e) => {
		try {
			const target = e.target;
			if (target && target !== window && target.tagName) {
				push('error', `[resource] failed to load ${describeNode(target)} ${target.src || target.href || ''}`);
				return;
			}
			const detail = e.error ? formatArg(e.error) : e.message;
			const where = (e.filename && !detail.includes(e.filename)) ? ` (${e.filename}:${e.lineno}:${e.colno})` : '';
			push('error', `[uncaught] ${detail}${where}`);
		} catch (_) { /* ignore */ }
	}, true);

	// promises nobody caught
	window.addEventListener('unhandledrejection', (e) => {
		try {
			push('error', `[unhandledrejection] ${formatArg(e.reason)}`);
		} catch (_) { /* ignore */ }
	});

	// OBS fires these on the window when the source is shown/hidden or its
	// scene becomes active/inactive. Handy for lining errors up with scene changes.
	window.addEventListener('obsSourceVisibleChanged', (e) => push('event', `[obs] source visible = ${e?.detail?.visible}`));
	window.addEventListener('obsSourceActiveChanged', (e) => push('event', `[obs] source active = ${e?.detail?.active}`));
	document.addEventListener('visibilitychange', () => push('event', `[page] visibility = ${document.visibilityState}`));

	// last-gasp send when OBS or the tab closes the page
	window.addEventListener('pagehide', () => {
		try {
			push('event', '[page] closed');
			const body = takeBatch();
			if (body && navigator.sendBeacon)
				navigator.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }));
		} catch (_) { /* ignore */ }
	});

	push('event', `[page] opened in ${meta.host}`);
	setInterval(flush, FLUSH_MS);
}


try {
	install();
} catch (_) { /* capture must never stop the widget from loading */ }
