/*
	SystemTray.js
	-------------

	In this file we'll encapsulate the logic for creating the system tray icon
*/

// node imports
import { app, Menu, Tray, nativeImage } from 'electron';
import { join, resolve, dirname } from 'path'; // ✅ added resolve here
import { fileURLToPath } from 'url';

// true if we're in dev mode
const isDev = !app.isPackaged;

/**
 * Class to create the system tray icon.
 * 
 * @param {BrowserWindow} mainWindow - The main window for the app.
 * @param {function} destroyAllWindows - Function to destroy all windows.
 */
function createSystemTray(mainWindow, destroyAllWindows) {

	// pick the icon path based on if we're in dev mode
	const trayIconPath = isDev
	? resolve(__dirname, '../../../src/main/main_assets/buddy_icon_128.png')
	: join(process.resourcesPath, 'main_assets', 'buddy_icon_128.png');


	// create the tray
	const tray = new Tray(getTrayImage(trayIconPath));

	// create the context menu
	const contextMenu = Menu.buildFromTemplate([
		{
			label: 'Show App',
			click: () => {
				mainWindow.show();
			}
		},
		{
			label: 'Quit',
			click: () => {
				destroyAllWindows();
				app.quit();
			}
		}
	]);

	// set the context menu
	tray.setContextMenu(contextMenu);

	// return the tray
	return tray;
}

/**
 * Loads the tray icon. macOS draws tray images at their real pixel size in the
 * menu bar, so the 128px icon is scaled to 18pt (with a 36px Retina copy).
 * Other platforms use the file as-is.
 *
 * @param {String} iconPath - path to the source PNG
 * @returns {Electron.NativeImage|String} image (macOS) or the path unchanged
 */
function getTrayImage(iconPath) {

	if (process.platform !== 'darwin')
		return iconPath;

	const source = nativeImage.createFromPath(iconPath);
	const image = nativeImage.createEmpty();
	image.addRepresentation({ scaleFactor: 1, dataURL: source.resize({ width: 18, height: 18, quality: 'best' }).toDataURL() });
	image.addRepresentation({ scaleFactor: 2, dataURL: source.resize({ width: 36, height: 36, quality: 'best' }).toDataURL() });
	return image;
}

// stupid dumb module.exports
module.exports = { createSystemTray };
