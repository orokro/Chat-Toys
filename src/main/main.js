/*
	main.ts
	-------

	Main file for kicking off & setting up the Electron side of things.
*/

// node/electron imports
import { app, BrowserWindow, ipcMain, session, dialog, crashReporter } from 'electron';
import { join } from 'path';

// local imports
import { createMainWindow } from './windows/MainWindow.js';
import { createChatTesterWindow } from './windows/ChatTesterWindow.js';
import { OBSViewServer } from './system/OBSViewServer.js';
import { createSystemTray } from './system/SystemTray.js';
import { createAppMenu } from './system/MainAppMenu.js';
import { chatForward } from './system/chatForward.js';
import { pluginForward } from './system/pluginForward.js';
import { startDiagnostics } from './system/diagnostics.js';
import ChatSourceManager from './system/ChatSourceManager.js';
import { TwitchManager } from './system/TwitchManager.js';
import { TwurpleManager } from './system/TwurpleManager.js';
const { DatabaseManager } = require('./system/database');
const { PluginManager } = require('./system/PluginManager');
const { ChatThemeManager } = require('./system/ChatThemeManager');

// load our window tests
const { testURL } = require('./system/WindowTests');

// system to use backend for intervals
import 'electron-interval-system/main.js';

// global vars
let mainWindow = null;
let chatTesterWindow = null;
let obsViewServer = null;
let chatSourceMgr = null;
let twitchMgr = null;
let twurpleMgr = null;
let tray = null;
let pluginMgr = null;
let chatThemeMgr = null;

// Main-process SQLite connection used by the asset-filesystem express
// endpoint (vuefinder backend). better-sqlite3 with WAL mode handles
// multiple connections to the same file just fine; the renderer's
// preload also opens its own connection for direct queries.
let mainDb = null;

// list of our spawned windows
let openedWindows = [];

// true once we've started tearing the app down (see destroyAllWindows / before-quit)
let isQuitting = false;

process.on('uncaughtException', (err) => {
	console.error('[uncaughtException]', err.stack || err);
  });

console.error = (...args) => {
	if (
	  typeof args[0] === 'string' &&
	  args[0].includes("'Autofill.enable' wasn't found")
	) return;
	process.stderr.write(args.join(' ') + '\n');
  };

// for debugging
process.on('uncaughtException', console.error);
process.on('unhandledRejection', console.error);

// --- crash + memory diagnostics --------------------------------------------
// The app previously shipped with NO crash logging, so an OOM death (Windows
// RADAR_PRE_LEAK_64) left nothing behind. crashReporter captures native crash
// minidumps locally; the process-gone handlers record renderer / child deaths
// WITH their reason ('oom', 'crashed', 'killed', ...); and a slow sampler logs
// total memory footprint so a climb is visible after the fact. All writes are
// wrapped so logging can never itself crash the app.
try { crashReporter.start({ uploadToServer: false, compress: true }); } catch (e) { console.error('crashReporter start failed', e); }

function diagLog(line) {
	try {
		const fs = require('fs');
		const dir = join(app.getPath('userData'), 'logs');
		try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
		fs.appendFile(join(dir, 'diag.log'), `${new Date().toISOString()} ${line}\n`, () => {});
	} catch (_) { /* never let logging crash the app */ }
}

function startMemorySampler() {
	const sample = () => {
		try {
			const metrics = app.getAppMetrics();
			let totalMB = 0;
			const parts = [];
			for (const m of metrics) {
				const kb = (m.memory && m.memory.workingSetSize) || 0;
				totalMB += kb / 1024;
				parts.push(`${m.type}:${Math.round(kb / 1024)}MB`);
			}
			diagLog(`mem total=${Math.round(totalMB)}MB [${parts.join(' ')}]`);
		} catch (e) {
			diagLog(`mem sample error ${e && e.message}`);
		}
	};
	sample();
	const id = setInterval(sample, 60000);
	if (typeof id.unref === 'function') id.unref();
}

app.on('render-process-gone', (event, webContents, details) => {
	diagLog(`render-process-gone reason=${details && details.reason} exitCode=${details && details.exitCode}`);
	console.error('[render-process-gone]', details);
});
app.on('child-process-gone', (event, details) => {
	diagLog(`child-process-gone type=${details && details.type} reason=${details && details.reason} exitCode=${details && details.exitCode}`);
	console.error('[child-process-gone]', details);
});

// function to destroy all windows
function destroyAllWindows_old() {
	openedWindows.forEach((win) => {
		win.destroy();
	});
	openedWindows = [];
}


// nuclear option: destroy all windows and kill the app cleanly
function destroyAllWindows() {

	// only tear down once, even if several quit paths fire
	if (isQuitting)
		return;
	isQuitting = true;

	try {
		// Get every BrowserWindow that exists (even if not tracked)
		const allWindows = BrowserWindow.getAllWindows();

		// Attempt to close/destroy each one forcibly
		for (const win of allWindows) {
			try {
				if (!win.isDestroyed()) {
					win.removeAllListeners(); // prevent reentry / crashes
					win.destroy(); // bypass close handlers
				}
			} catch (err) {
				console.error('Error destroying window:', err);
			}
		}

		// Extra safety: clear any references you’re tracking
		if (global.openedWindows && Array.isArray(global.openedWindows)) {
			global.openedWindows.length = 0;
		}

		// Give the event loop a tick to finish destruction, then quit
		setTimeout(() => {
			try {
				app.exit(0); // immediate exit, bypass graceful shutdown
			} catch {
				process.exit(0); // absolute fallback
			}
		}, 200);

	} catch (err) {
		console.error('Critical failure during destroyAllWindows:', err);
		// As a last resort, hard kill Node
		process.exit(1);
	}
}



// When the app is ready, create the window. 
app.whenReady().then(() => {

	// Create the window.
	mainWindow = createMainWindow();
	openedWindows.push(mainWindow);

	// begin sampling process memory (writes to userData/logs/diag.log)
	startMemorySampler();

	// Ensure new windows (like Karaoke Manager) have the correct preload and settings.
	// Also: deny any popup pointed at our own widget server / API. The vuefinder
	// download button triggers an anchor with a target that Electron interprets
	// as a window.open() - the file DOES download via Electron's native flow,
	// but a blank popup window appears alongside it. Denying these URLs as
	// popup targets stops the popup without breaking the download.
	mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
		if (frameName === 'KaraokeQueueManager') {
			const dbPath = join(app.getPath('userData'), 'ytct.db');
			return {
				action: 'allow',
				overrideBrowserWindowOptions: {
					width: 1000,
					height: 900,
					webPreferences: {
						preload: join(__dirname, 'windows', 'preload.js'),
						additionalArguments: [`--dbPath=${dbPath}`],
						nodeIntegration: false,
						contextIsolation: true,
						sandbox: false
					}
				}
			}
		}

		// Deny popups targeting localhost - these are our own widget-server
		// URLs (asset preview / download endpoints) and should never spawn
		// a new BrowserWindow.
		try {
			const u = new URL(url);
			if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
				return { action: 'deny' };
			}
		} catch (e) {
			// Non-URL targets (rare): fall through to default allow
		}

		return { action: 'allow' };
	});

	// build a chat tester window
	chatTesterWindow = createChatTesterWindow();
	openedWindows.push(chatTesterWindow);

	// Create the app menu.
	createAppMenu(mainWindow, chatTesterWindow, destroyAllWindows);

	// make system tray icon so our main window can be hidden and shown
	tray = createSystemTray(mainWindow, destroyAllWindows);

	// Open a main-process connection to the same SQLite DB the preload uses.
	// The constructor runs setupSchema() and the asset_paths migration -
	// idempotent on later boots. Path matches MainWindow.js's dbPath.
	const dbPath = join(app.getPath('userData'), 'ytct.db');
	mainDb = new DatabaseManager(dbPath);

	// Plugin manager: scans %appdata%/<app>/plugins for installed plugins and
	// serves their files. Scan kicks off in the constructor; the renderer reads
	// the manifest list over the 'get-installed-plugins' IPC below, and the
	// live page over /plugins/installed.json.
	pluginMgr = new PluginManager(app, { log: (m) => console.log(m) });
	ipcMain.handle('get-installed-plugins', async () => {
		await pluginMgr.ready();
		return pluginMgr.getManifests();
	});
	ipcMain.handle('rescan-plugins', async () => {
		await pluginMgr.scan();
		return pluginMgr.getManifests();
	});
	// remote shop: fetch catalog + download/install a remote plugin
	ipcMain.handle('get-remote-plugins', async (event, args) => {
		await pluginMgr.ready();
		return pluginMgr.getRemoteIndex(!!(args && args.force));
	});
	ipcMain.handle('install-remote-plugin', async (event, args) => {
		const { url, filename, zipHash } = args || {};
		return pluginMgr.installRemotePlugin(url, filename, zipHash);
	});
	// import a local .zip from disk into the plugins folder (private plugins)
	ipcMain.handle('import-plugin-zip', async () => {
		const r = await dialog.showOpenDialog(mainWindow, {
			title: 'Import a plugin (.zip)',
			filters: [{ name: 'Plugin', extensions: ['zip'] }],
			properties: ['openFile'],
		});
		if (r.canceled || !r.filePaths || !r.filePaths[0])
			return { canceled: true };
		return pluginMgr.importLocalZip(r.filePaths[0]);
	});

	// Chat theme manager (Mode 3 / Streamlabs compatibility): imports a theme
	// from a folder or .zip into %appdata%/<app>/chat-themes and serves a
	// generated harness page over /chat-themes/<id>/index.html.
	chatThemeMgr = new ChatThemeManager(app, { log: (m) => console.log(m) });

	// import a Streamlabs theme from a folder or a .zip. `mode` picks the
	// native dialog kind ('folder' | 'zip') since Windows can't offer both at once.
	ipcMain.handle('import-chat-theme', async (event, args) => {
		const mode = (args && args.mode) === 'folder' ? 'folder' : 'zip';
		const opts = (mode === 'folder')
			? { title: 'Pick a Streamlabs theme folder', properties: ['openDirectory'] }
			: { title: 'Import a Streamlabs theme (.zip)', properties: ['openFile'], filters: [{ name: 'Theme', extensions: ['zip'] }] };
		const r = await dialog.showOpenDialog(mainWindow, opts);
		if (r.canceled || !r.filePaths || !r.filePaths[0])
			return { canceled: true };
		try {
			const theme = await chatThemeMgr.importLocal(r.filePaths[0]);
			return { canceled: false, theme, themes: chatThemeMgr.list() };
		} catch (e) {
			return { canceled: false, error: e.message || String(e), themes: chatThemeMgr.list() };
		}
	});

	// list imported chat themes
	ipcMain.handle('list-chat-themes', async () => {
		return chatThemeMgr.list();
	});

	// remove an imported chat theme by id
	ipcMain.handle('remove-chat-theme', async (event, args) => {
		const id = args && args.id;
		const removed = chatThemeMgr.remove(id);
		return { removed, themes: chatThemeMgr.list() };
	});

	// Create the OBSViewServer with the db so the asset-filesystem API
	// can be mounted on the widget-server express app, plus the plugin manager
	// so /plugins/* routes are served, and the chat-theme manager for
	// /chat-themes/* routes.
	obsViewServer = new OBSViewServer(mainWindow, { db: mainDb, pluginManager: pluginMgr, chatThemeManager: chatThemeMgr });


	// --- Legacy TMI Twitch path: DISABLED at cutover (Phase 4 / Task #20) ---
	// The Twurple manager below is now the sole Twitch integration. We
	// deliberately do NOT instantiate TwitchManager here: its TwitchChatReader
	// auto-connects from stored 'twitch' creds in its own constructor, so
	// simply not constructing the manager is what stops a previously
	// TMI-authenticated user from double-posting every chat message once they
	// connect via Twurple. The legacy files stay in the tree as a fallback -
	// to roll back, uncomment the block below and re-show the legacy tab in
	// SettingsPage.vue.
	//
	// twitchMgr = new TwitchManager(mainWindow, obsViewServer);
	// twitchMgr.setClientConfig({
	// 	clientId: 'x4po2in358dfq7c2jeuek5uh85qhoh',
	// 	scopes: ['chat:read', 'chat:edit'],
	// });

	// Twurple-based manager - the app's Twitch integration (chat + EventSub
	// for redeems/bits/subs/follows/raids) over a single auth session.
	// Pulls credentials from src/main/secrets.js. Hooks its own
	// /auth/twurple/callback route + twurple-* IPC channels.
	twurpleMgr = new TwurpleManager(mainWindow, obsViewServer);

	// start servers after twitch has added it's routes
	obsViewServer.startServers();

	// set up system to forward chat messages from websocket to the main window
	chatForward(obsViewServer.socketServer, mainWindow);

	// set up the plugin RPC relay so OBS/live-page widgets can reach the
	// dashboard PluginToy broker (capabilities + command acks).
	pluginForward(obsViewServer.socketServer, mainWindow);

	// socket stats for the Debug page, plus (with --diag) a per-second
	// diag.log and a watchdog thread that logs main-thread freezes
	startDiagnostics({ socketServer: obsViewServer.socketServer });

	// set up the chat source manager to manage list of chats to read
	chatSourceMgr = new ChatSourceManager(mainWindow, testURL);

	// I had to turn off CSP because YouTube embeds don't work with it on, and every
	// permutation I tried didn't work. So, for now, it's off.

	// Set up the CSP all windows
	// session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
	// 	callback({
	// 		responseHeaders: {
	// 			...details.responseHeaders,
	// 			'Content-Security-Policy': [
	// 				"default-src 'self' https://www.youtube.com https://www.youtube-nocookie.com; " +
	// 				"script-src 'self' https://www.youtube.com https://www.youtube-nocookie.com; " +
	// 				"frame-src youtube.com www.youtube.com; " +
	// 				"child-src https://www.youtube.com https://www.youtube-nocookie.com; " +
	// 				"style-src 'self' 'unsafe-inline'; " + // needed by some embeds
	// 				"img-src 'self' https://* data: blob:; " + // YouTube thumbnails etc.
	// 				"font-src 'self' https://fonts.gstatic.com;"
	// 			]
	// 		}
	// 	});
	// })

	// session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
	// 	callback({
	// 		responseHeaders: {
	// 			...details.responseHeaders,
	// 			'Content-Security-Policy': ["script-src 'self' 'https://youtube.com'; default-src * 'unsafe-inline' data: blob:;"]
	// 		}
	// 	});
	// });

});


// handle the app activating
app.on('activate', function () {

	// On macOS clicking the Dock icon should bring the app back. Our main window
	// is hidden (not closed) when the user closes it, so just show it again.
	if (mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.show();
		return;
	}

	// otherwise, re-create a window if there are none (standard macOS behavior)
	if (BrowserWindow.getAllWindows().length === 0) {
		mainWindow = createMainWindow();
	}
});


/**
 * macOS: Cmd+Q from the app menu, Quit from the Dock, and logout/shutdown all
 * call app.quit() directly. Our windows cancel their own 'close' events (they
 * hide instead), which would stop the quit, so route those through
 * destroyAllWindows() which removes the handlers and exits.
 * Windows/Linux only quit through our own menu/tray items, which already do this.
 */
app.on('before-quit', (event) => {
	if (process.platform !== 'darwin' || isQuitting)
		return;
	event.preventDefault();
	destroyAllWindows();
});


// Quit when all windows are closed, except on macOS. There, it's common for applications and their menu bar to stay active until the user quits explicitly with Cmd + Q.
app.on('window-all-closed', function () {
	if (process.platform !== 'darwin') app.quit()
});


// Handle IPC messages
ipcMain.on('message', (event, message) => {
	console.log(message);
});
