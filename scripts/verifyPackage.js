/*
	verifyPackage.js
	----------------

	Runs after electron-builder. Fails the build if:

	  - the widget pages would be served from inside app.asar instead of
	    app.asar.unpacked (see below), or
	  - app.asar holds anything besides the app itself. 0.6.1 shipped the
	    whole repo (.git, .claude, src, node_modules_backup, ...) because
	    a "files" list made only of "!" exclusions makes electron-builder
	    add a match-everything pattern in front.

	Usage: node scripts/verifyPackage.js [distDir]   (default: ./dist)

	Why: files served out of app.asar go through Electron's temp-file copy,
	and a %TEMP% cleanup mid-stream then 404s every new widget page until
	ChatToys restarts. 0.6.1 shipped like that because the asarUnpack
	pattern silently matched nothing. See src/main/system/appPaths.js.
*/

const fs = require('fs');
const path = require('path');

/** Files that must be unpacked, relative to the app root inside the asar. */
const MUST_BE_UNPACKED = ['renderer/live.html', 'renderer/obsTestPage.html'];

/** The only top-level entries app.asar may contain. */
const ALLOWED_TOP_LEVEL = ['main', 'renderer', 'shared', 'static', 'node_modules', 'package.json'];


/**
 * Finds every app.asar under a folder (a few levels deep).
 * @param {String} dir - folder to search
 * @param {Number} depth - levels left to search
 * @returns {String[]} app.asar paths
 */
function findAsars(dir, depth) {
	let out = [];
	let entries = [];
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
	for (const e of entries) {
		const full = path.join(dir, e.name);
		if (e.isFile() && e.name === 'app.asar')
			out.push(full);
		else if (e.isDirectory() && depth > 0 && !e.name.endsWith('.unpacked'))
			out = out.concat(findAsars(full, depth - 1));
	}
	return out;
}


/**
 * Reads an asar's JSON header.
 * @param {String} file - app.asar path
 * @returns {Object} header
 */
function readHeader(file) {
	const fd = fs.openSync(file, 'r');
	try {
		const size = Buffer.alloc(16);
		fs.readSync(fd, size, 0, 16, 0);
		const len = size.readUInt32LE(12);
		const buf = Buffer.alloc(len);
		fs.readSync(fd, buf, 0, len, 16);
		return JSON.parse(buf.toString('utf8'));
	} finally {
		fs.closeSync(fd);
	}
}


/**
 * Looks up a file entry in an asar header.
 * @param {Object} header - asar header
 * @param {String} rel - path like renderer/live.html
 * @returns {Object|null} entry
 */
function lookup(header, rel) {
	let node = header;
	for (const part of rel.split('/')) {
		node = node?.files?.[part];
		if (!node)
			return null;
	}
	return node;
}


const distDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'dist'));
const asars = findAsars(distDir, 5);
let failed = false;

if (asars.length === 0) {
	console.error(`[verifyPackage] no app.asar found under ${distDir}`);
	process.exit(1);
}

for (const asar of asars) {
	const header = readHeader(asar);

	const extra = Object.keys(header.files).filter((name) => !ALLOWED_TOP_LEVEL.includes(name));
	if (extra.length > 0) {
		console.error(`[verifyPackage] FAIL ${asar}: unexpected files shipped: ${extra.join(', ')} (check "files" in electron-builder.json)`);
		failed = true;
	} else {
		console.log(`[verifyPackage] ok   ${path.relative(distDir, asar)}: contains only ${Object.keys(header.files).join(', ')}`);
	}
	for (const rel of MUST_BE_UNPACKED) {
		const entry = lookup(header, rel);
		const onDisk = path.join(asar + '.unpacked', ...rel.split('/'));
		if (!entry) {
			console.error(`[verifyPackage] FAIL ${asar}: ${rel} is missing from the package`);
			failed = true;
		} else if (!entry.unpacked || !fs.existsSync(onDisk)) {
			console.error(`[verifyPackage] FAIL ${asar}: ${rel} is packed inside the asar (check "asarUnpack" in electron-builder.json)`);
			failed = true;
		} else {
			console.log(`[verifyPackage] ok   ${path.relative(distDir, asar)}: ${rel} is unpacked`);
		}
	}
}

process.exit(failed ? 1 : 0);
