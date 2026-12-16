/*
	afterPack-mac.js
	----------------

	electron-builder "afterPack" hook. Runs after each platform/arch is
	packaged, before the installer (.dmg) is made.

	macOS only: ad-hoc signs the .app with Apple's codesign ("-" identity,
	no Apple Developer certificate needed). Apple Silicon Macs refuse to run
	unsigned code, and electron-builder 25 skips signing entirely when no
	real certificate is installed. Ad-hoc signing is not notarization, so
	Gatekeeper still asks the user to "Open Anyway" the first time.

	On Windows/Linux this does nothing.
*/

const path = require('path');
const { execFileSync } = require('child_process');


/**
 * Ad-hoc signs the packaged macOS app.
 * @param {Object} context - electron-builder AfterPackContext
 * @returns {Promise<void>}
 */
exports.default = async function afterPack(context) {

	// only macOS builds need this
	if (context.electronPlatformName !== 'darwin')
		return;

	const appName = context.packager.appInfo.productFilename + '.app';
	const appPath = path.join(context.appOutDir, appName);

	console.log(`  • ad-hoc signing  app=${appPath}`);
	execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
	execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
};
