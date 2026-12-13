/*
	appPaths.js
	-----------

	Where the renderer files (live.html, the widget bundles, built-in
	assets) live on disk.

	In a packaged build they must come from app.asar.unpacked, NOT from
	inside app.asar. Electron can't open a file inside an asar directly: it
	copies it to a temp file in %TEMP% once and reuses that path for the
	rest of the session. If anything cleans %TEMP% while the app runs
	(Storage Sense, CCleaner, antivirus), every new widget page 404s with
	"ENOENT ... AppData\Local\Temp\<guid>.tmp.html" until the app restarts.

	electron-builder.json unpacks them with "asarUnpack": ["build/renderer/**"]
	(the pattern matches SOURCE paths, so "renderer/**" silently does
	nothing). scripts/verifyPackage.js fails the build if that breaks.
*/

// node / electron
import { app } from 'electron';
import { join } from 'path';
const fs = require('fs');


/**
 * Resolves the renderer folder to serve from.
 * @returns {{dir: String, unpacked: Boolean}} dir to serve from, and false when
 *	the files are only available inside app.asar (the temp-file problem above)
 */
export function rendererDir() {
	const appPath = app.getAppPath();

	// dev / unpackaged: plain files on disk
	if (!appPath.toLowerCase().endsWith('.asar'))
		return { dir: join(appPath, 'renderer'), unpacked: true };

	// packaged: use the unpacked copy directly, so no asar path is ever involved
	const unpackedDir = join(appPath + '.unpacked', 'renderer');
	try {
		if (fs.existsSync(join(unpackedDir, 'live.html')))
			return { dir: unpackedDir, unpacked: true };
	} catch (_) { /* fall through */ }

	return { dir: join(appPath, 'renderer'), unpacked: false };
}
