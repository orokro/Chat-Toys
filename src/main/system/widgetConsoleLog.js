/*
	widgetConsoleLog.js
	-------------------

	Server side of widget console capture (see
	src/renderer/scripts/diag/widgetConsoleCapture.js).

	Every widget page (OBS source, browser tab, VTube Studio browser source)
	POSTs its console lines here. We keep the most recent lines per page in
	memory, along with recent failed HTTP requests to the widget server, and
	serve the lot as one plain-text blob:

	  GET  /diag/console           everything
	  GET  /diag/console?errors=1  warnings and errors only
	  POST /diag/console           (used by widget pages)
	  POST /diag/console/clear     forget everything in memory

	The same text is available to the dashboard over IPC
	('widget-console-text' / 'widget-console-clear').

	Lines are also appended to <userData>/logs/widget-console.log so they
	survive an app restart, which is usually the first thing a streamer does
	when something breaks. That file rolls over to widget-console.1.log at
	5 MB.

	This module is a singleton so it survives the widget server restarting.
*/

// node / electron
import { app, ipcMain } from 'electron';
import { join } from 'path';
const fs = require('fs');


/** Lines kept per page. */
const MAX_LINES_PER_PAGE = 500;

/** Pages kept; the longest-idle ones are dropped first. */
const MAX_PAGES = 60;

/** Failed HTTP requests kept. */
const MAX_HTTP_FAILURES = 200;

/** A page that hasn't reported in this long is shown as idle/closed. */
const IDLE_MS = 15000;

/** Size at which widget-console.log rolls over. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Requests that fail all the time for harmless reasons. */
const IGNORED_PATHS = [
	'/favicon.ico',
	'/.well-known/appspecific/com.chrome.devtools.json',
];


/**
 * Pads a number to two (or more) digits.
 * @param {Number} n - number
 * @param {Number} [w=2] - width
 * @returns {String} padded number
 */
function pad(n, w = 2) {
	return String(n).padStart(w, '0');
}


/**
 * Local wall-clock time with milliseconds, e.g. 21:03:12.120.
 * @param {Number} t - epoch ms
 * @returns {String} time
 */
function clock(t) {
	const d = new Date(t);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}


/**
 * Collects widget console output and failed widget-server requests.
 */
class WidgetConsoleLog {

	/**
	 * Sets up empty buffers.
	 */
	constructor() {

		/** @type {Map<String, {meta: Object, lines: Array, firstSeen: Number, lastSeen: Number, closed: Boolean, dropped: Number, counts: Object}>} */
		this.pages = new Map();

		/** @type {Array<{t: Number, status: Number, method: String, url: String, error: String}>} */
		this.httpFailures = [];

		/** When this log was created or last cleared. */
		this.since = Date.now();

		/** Path of the on-disk log, resolved lazily (app may not be ready yet). */
		this.filePath = null;

		/** Guards one-time IPC registration. */
		this.ipcRegistered = false;

		/** @type {String[]} startup warnings shown at the top of the report */
		this.notes = [];
	}


	/**
	 * Appends lines to the on-disk log, rolling it over when it gets big.
	 * Never throws.
	 * @param {String} text - one or more lines, newline-terminated
	 */
	appendToFile(text) {
		try {
			if (!this.filePath) {
				const dir = join(app.getPath('userData'), 'logs');
				fs.mkdirSync(dir, { recursive: true });
				this.filePath = join(dir, 'widget-console.log');
			}
			try {
				if (fs.statSync(this.filePath).size > MAX_FILE_BYTES)
					fs.renameSync(this.filePath, this.filePath.replace(/\.log$/, '.1.log'));
			} catch (_) { /* no file yet */ }
			fs.appendFile(this.filePath, text, () => {});
		} catch (_) { /* never let logging hurt the app */ }
	}


	/**
	 * Short label for a page, e.g. "liveChat (chat) a1b2c3d4".
	 * @param {Object} meta - page metadata from the widget
	 * @returns {String} label
	 */
	label(meta) {
		const what = meta.widget || meta.toy || (meta.path === '/live/' ? 'layout' : meta.path) || 'page';
		const toy = meta.toy && meta.widget ? ` (${meta.toy})` : '';
		return `${what}${toy} ${meta.pageId}`;
	}


	/**
	 * Takes a batch POSTed by a widget page.
	 * @param {Object} payload - { meta, lines: [{t, level, text, repeat?}], dropped }
	 */
	ingest(payload) {

		const meta = payload?.meta;
		if (!meta || typeof meta.pageId !== 'string')
			return;

		const now = Date.now();
		let page = this.pages.get(meta.pageId);
		if (!page) {
			page = { meta, lines: [], firstSeen: now, lastSeen: now, closed: false, dropped: 0, counts: { warn: 0, error: 0 } };
			this.pages.set(meta.pageId, page);
			this.evictPages();
		}
		page.lastSeen = now;

		const lines = Array.isArray(payload.lines) ? payload.lines : [];
		if (payload.dropped > 0)
			lines.push({ t: now, level: 'event', text: `[capture] page dropped ${payload.dropped} lines (queue full)` });

		let fileText = '';
		const label = this.label(meta);
		for (const raw of lines) {
			const line = {
				t: Number(raw.t) || now,
				level: String(raw.level || 'log'),
				text: String(raw.text ?? ''),
				repeat: Number(raw.repeat) || 0,
			};
			page.lines.push(line);
			if (line.level in page.counts)
				page.counts[line.level]++;
			if (line.text === '[page] closed')
				page.closed = true;
			fileText += `${new Date(line.t).toISOString()} [${label}] [${line.level}] ${line.text}${line.repeat > 1 ? ` (x${line.repeat})` : ''}\n`;
		}

		const over = page.lines.length - MAX_LINES_PER_PAGE;
		if (over > 0) {
			page.lines.splice(0, over);
			page.dropped += over;
		}

		if (fileText)
			this.appendToFile(fileText);
	}


	/**
	 * Drops the longest-idle pages once there are too many.
	 */
	evictPages() {
		if (this.pages.size <= MAX_PAGES)
			return;
		const oldest = [...this.pages.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
		for (const [id] of oldest.slice(0, this.pages.size - MAX_PAGES))
			this.pages.delete(id);
	}


	/**
	 * Records a failed widget-server request (status >= 400).
	 * @param {Object} info - { status, method, url, error? }
	 */
	recordHttpFailure(info) {
		const path = String(info.url || '').split('?')[0];
		if (IGNORED_PATHS.includes(path) || path.startsWith('/diag/'))
			return;
		const entry = {
			t: Date.now(),
			status: info.status,
			method: info.method,
			url: info.url,
			error: info.error || '',
		};
		this.httpFailures.push(entry);
		if (this.httpFailures.length > MAX_HTTP_FAILURES)
			this.httpFailures.shift();
		this.appendToFile(`${new Date(entry.t).toISOString()} [server] [http] ${entry.status} ${entry.method} ${entry.url}${entry.error ? ' - ' + entry.error : ''}\n`);
	}


	/**
	 * Adds a warning shown at the top of every report (kept across clear()).
	 * @param {String} text - the warning
	 */
	addNote(text) {
		if (this.notes.includes(text))
			return;
		this.notes.push(text);
		this.appendToFile(`${new Date().toISOString()} [server] [warn] ${text}\n`);
	}


	/**
	 * Forgets everything held in memory (the on-disk log is kept).
	 */
	clear() {
		this.pages.clear();
		this.httpFailures = [];
		this.since = Date.now();
	}


	/**
	 * Builds the copy-pasteable report.
	 * @param {Object} [opts] - options
	 * @param {Boolean} [opts.errorsOnly=false] - only warn / error lines (plus page events)
	 * @returns {String} report
	 */
	toText(opts = {}) {

		const errorsOnly = !!opts.errorsOnly;
		const now = Date.now();
		const out = [];
		let version = '?';
		try { version = app.getVersion(); } catch (_) { /* ignore */ }

		out.push(`ChatToys ${version} widget console report`);
		out.push(`Generated ${new Date(now).toString()}`);
		out.push(`Collecting since ${new Date(this.since).toString()} (app up ${Math.round(process.uptime() / 60)} min)`);
		if (this.filePath)
			out.push(`Full history on disk: ${this.filePath}`);
		if (errorsOnly)
			out.push('Showing warnings and errors only.');
		out.push('');

		if (this.notes.length > 0) {
			out.push(`=== Warnings (${this.notes.length}) ===`);
			for (const note of this.notes)
				out.push(`  ${note}`);
			out.push('');
		}

		// failed requests to the widget server
		out.push(`=== Widget server: failed requests (${this.httpFailures.length}) ===`);
		if (this.httpFailures.length === 0)
			out.push('  (none)');
		for (const f of this.httpFailures)
			out.push(`  ${clock(f.t)} ${f.status} ${f.method} ${f.url}${f.error ? '\n      ' + f.error : ''}`);
		out.push('');

		// pages, most recently active first
		const pages = [...this.pages.values()].sort((a, b) => b.lastSeen - a.lastSeen);
		out.push(`=== Widget pages (${pages.length}) ===`);
		if (pages.length === 0)
			out.push('  (no widget pages have reported yet)');

		for (const page of pages) {
			const state = page.closed ? 'closed' : (now - page.lastSeen > IDLE_MS ? 'not reporting' : 'open');
			out.push('');
			out.push(`--- ${this.label(page.meta)} | ${page.meta.host} | ${state} | opened ${clock(Number(page.meta.openedAt) || page.firstSeen)}, last seen ${clock(page.lastSeen)} | ${page.counts.error} errors, ${page.counts.warn} warnings ---`);
			out.push(`    ${page.meta.url}`);
			if (page.dropped > 0)
				out.push(`    (${page.dropped} older lines not kept in memory; see the log file)`);
			for (const line of page.lines) {
				if (errorsOnly && line.level !== 'warn' && line.level !== 'error' && line.level !== 'event')
					continue;
				const repeat = line.repeat > 1 ? ` (x${line.repeat})` : '';
				const text = line.text.replace(/\n/g, '\n                          ');
				out.push(`  ${clock(line.t)} ${('[' + line.level + ']').padEnd(8)} ${text}${repeat}`);
			}
		}

		return out.join('\n') + '\n';
	}


	/**
	 * Mounts the /diag/console routes and (once) the dashboard IPC handlers.
	 * Call before the widget server starts listening.
	 * @param {import('express').Express} expressApp - widget server app
	 * @param {Function} express - the express module (for its text body parser)
	 */
	mountRoutes(expressApp, express) {

		const textBody = express.text({ type: '*/*', limit: '1mb' });

		expressApp.post('/diag/console', textBody, (req, res) => {
			try {
				this.ingest(JSON.parse(req.body));
				res.status(204).end();
			} catch (e) {
				res.status(400).end();
			}
		});

		expressApp.get('/diag/console', (req, res) => {
			res.type('text/plain; charset=utf-8').send(this.toText({ errorsOnly: req.query.errors === '1' }));
		});

		expressApp.post('/diag/console/clear', (req, res) => {
			this.clear();
			res.status(204).end();
		});

		if (!this.ipcRegistered) {
			this.ipcRegistered = true;
			ipcMain.handle('widget-console-text', (event, opts) => this.toText(opts || {}));
			ipcMain.handle('widget-console-clear', () => this.clear());
		}
	}

}


/** The one shared instance. */
export const widgetConsoleLog = new WidgetConsoleLog();
