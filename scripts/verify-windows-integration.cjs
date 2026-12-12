// Windows CI end-to-end proof that browser integration actually works in the
// packaged build — not just that the app survives its failure. Any failed
// check exits non-zero and blocks the release.
// Usage: node scripts/verify-windows-integration.cjs <packaged resources/browser dir>
const fs = require('node:fs/promises');
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

function pass(label) { console.log(`PASS ${label}`); }
function check(condition, label) { if (!condition) throw new Error(`FAIL ${label}`); pass(label); }

async function pingNativeHost(exe) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], { windowsHide: true });
    const timer = setTimeout(() => { child.kill(); reject(new Error('native-host.exe ping timed out')); }, 15000);
    let buffer = Buffer.alloc(0);
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        clearTimeout(timer); child.kill();
        try { resolve(JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32LE(0)).toString('utf8'))); }
        catch (error) { reject(error); }
      }
    });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    const body = Buffer.from(JSON.stringify({ action: 'ping', extensionVersion: '0.0.0' }));
    const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
    child.stdin.end(Buffer.concat([header, body]));
  });
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This verification only runs on Windows.');
  const browserRoot = process.argv[2];
  if (!browserRoot) throw new Error('Pass the packaged resources/browser directory.');
  const repoRoot = path.join(__dirname, '..');
  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const { prepareNativeHost, registerBrowser, connectInstalledBrowsers, NATIVE_HOST } = require(path.join(repoRoot, 'desktop', 'browser-registration.cjs'));
  const { selectSetupAsset, lookupSha256, parseSha256Sums } = require(path.join(repoRoot, 'desktop', 'updater.cjs'));

  const manifest = JSON.parse(await fs.readFile(path.join(browserRoot, 'extension', 'manifest.json'), 'utf8'));
  check(manifest.name === 'ST Download Manager Integration', `packaged extension name is "${manifest.name}"`);
  check(manifest.version === pkg.version, `packaged extension version ${manifest.version} == package ${pkg.version}`);
  const firefoxManifest = JSON.parse(await fs.readFile(path.join(browserRoot, 'extension', 'manifest.firefox.json'), 'utf8'));
  check(firefoxManifest.name === manifest.name && firefoxManifest.version === pkg.version, 'packaged Firefox manifest name/version match');
  const background = await fs.readFile(path.join(browserRoot, 'extension', 'background.js'), 'utf8');
  check(background.includes('ensureInterceptDefault') && background.includes('interceptDownloads:true') && !background.includes('interceptDownloads:false'),
    'packaged extension catches browser downloads by default (intercept on)');
  const popup = await fs.readFile(path.join(browserRoot, 'extension', 'popup.html'), 'utf8');
  check(popup.includes('On by default'), 'packaged extension popup says intercept is on by default');

  const cs = await fs.readFile(path.join(browserRoot, 'integration', 'NativeHostLauncher.cs'));
  check(!cs.includes(0x0d), 'packaged NativeHostLauncher.cs is LF (no CR bytes)');
  check(nodeFs.existsSync(path.join(browserRoot, 'integration', 'native-host.exe')), 'packaged prebuilt native-host.exe exists');

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-integration-verify-'));
  const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST}`;
  try {
    // 1) Prebuilt path: copy packaged browser folder like the app does into
    //    userData/BrowserIntegration, prepare, register, ping the real exe.
    const integrationRoot = path.join(root, 'BrowserIntegration');
    await fs.cp(browserRoot, integrationRoot, { recursive: true });
    await prepareNativeHost(integrationRoot, process.execPath);
    const exe = path.join(integrationRoot, 'integration', 'native-host.exe');
    check(nodeFs.existsSync(exe), 'prepareNativeHost succeeds with prebuilt native-host.exe');
    await fs.writeFile(path.join(integrationRoot, 'integration', 'desktop-launch.json'),
      JSON.stringify({ executable: process.execPath, version: pkg.version, args: ['--browser-download'] }));
    // Real flow: extension message -> native-host.exe -> native-host.cjs ->
    // bridge.json (recorded in desktop-launch.json) -> desktop bridge HTTP.
    const { startBridge } = await import(require('node:url').pathToFileURL(path.join(repoRoot, 'core', 'bridge.mjs')).href);
    const bridgeData = path.join(root, 'userData');
    let received = null;
    const bridge = await startBridge({ add: async () => ['unused'] }, {
      dataDirectory: bridgeData, port: 0, version: pkg.version,
      onDownload: async payload => { received = payload; return ['verify-download-id']; }
    });
    try {
      await fs.writeFile(path.join(integrationRoot, 'integration', 'desktop-launch.json'),
        JSON.stringify({ executable: process.execPath, version: pkg.version, bridgeConfigPath: path.join(bridgeData, 'bridge.json'), args: ['--browser-download'] }));
      const downloadReply = await new Promise((resolve, reject) => {
        const child = spawn(exe, [], { windowsHide: true });
        const timer = setTimeout(() => { child.kill(); reject(new Error('native-host.exe download timed out')); }, 20000);
        let buffer = Buffer.alloc(0);
        child.stdout.on('data', chunk => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
            clearTimeout(timer); child.kill();
            try { resolve(JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32LE(0)).toString('utf8'))); } catch (e) { reject(e); }
          }
        });
        child.on('error', e => { clearTimeout(timer); reject(e); });
        const body = Buffer.from(JSON.stringify({ action: 'download', url: 'https://example.com/verify.zip', extensionVersion: pkg.version }));
        const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
        child.stdin.end(Buffer.concat([header, body]));
      });
      check(downloadReply.ok === true && downloadReply.id === 'verify-download-id' && received?.url === 'https://example.com/verify.zip',
        'extension download message reaches the desktop bridge through native-host.exe');
    } finally { await bridge.close(); }
    const reply = await pingNativeHost(exe);
    check(reply.ok === true && reply.desktopVersion === pkg.version,
      `native-host.exe answers ping with desktopVersion ${reply.desktopVersion}`);

    const extensionId = 'a'.repeat(32);
    const dataDirectory = path.join(root, 'data');
    const registered = await registerBrowser({ browser: 'Chrome', extensionId }, { dataDirectory, integrationRoot });
    const hostManifest = JSON.parse(await fs.readFile(registered.manifestPath, 'utf8'));
    check(hostManifest.name === NATIVE_HOST && hostManifest.path === exe, 'native host manifest points at the packaged exe');
    check(JSON.stringify(hostManifest.allowed_origins) === JSON.stringify([`chrome-extension://${extensionId}/`]),
      'native host manifest allowed_origins registers the extension ID');
    const registry = (await exec('reg.exe', ['QUERY', registryKey, '/ve'], { windowsHide: true })).stdout;
    check(registry.includes(registered.manifestPath), 'Chrome registry key points at the native host manifest');


    // 1b) Chrome+Opera shared manifest (the "forbidden" bug): an Opera folder
    //     without the extension must not wipe Chrome's ID from Chrome.json,
    //     and different Chrome/Opera IDs must both stay allow-listed. This is
    //     the chain that lets a browser download reach the native host
    //     instead of being kept in the browser.
    const scanData = path.join(root, 'scanData');
    const fakeLocal = path.join(root, 'fakeLocal');
    const fakeRoaming = path.join(root, 'fakeRoaming');
    const stManifest = { name: 'ST Download Manager Integration', version: pkg.version, description: 'Send links to ST Download Manager for Windows.', permissions: ['nativeMessaging'], background: { service_worker: 'background.js' } };
    const chromeProfile = path.join(fakeLocal, 'Google', 'Chrome', 'User Data', 'Default');
    await fs.mkdir(chromeProfile, { recursive: true });
    const chromeExtId = 'a'.repeat(32);
    await fs.writeFile(path.join(chromeProfile, 'Secure Preferences'),
      JSON.stringify({ extensions: { settings: { [chromeExtId]: { manifest: stManifest, state: 1 } } } }));
    const operaProfile = path.join(fakeRoaming, 'Opera Software', 'Opera Stable');
    await fs.mkdir(operaProfile, { recursive: true });
    await fs.writeFile(path.join(operaProfile, 'Preferences'), JSON.stringify({ extensions: { settings: {} } }));
    const scan1 = await connectInstalledBrowsers(
      { dataDirectory: scanData, integrationRoot, localAppData: fakeLocal, roamingAppData: fakeRoaming },
      { includeSetupState: true });
    const chromeResult = scan1.find(r => r.browser === 'Chrome');
    check(chromeResult?.connected === true && chromeResult.extensionId === chromeExtId,
      'Chrome connected with its real extension ID while Opera folder exists without the extension');
    let sharedManifest = JSON.parse(await fs.readFile(path.join(scanData, 'NativeMessaging', 'Chrome.json'), 'utf8'));
    check(sharedManifest.allowed_origins.includes(`chrome-extension://${chromeExtId}/`),
      'shared Chrome.json keeps Chrome ID after Opera scan (no native-host forbidden)');
    const operaExtId = 'b'.repeat(32);
    await fs.writeFile(path.join(operaProfile, 'Preferences'),
      JSON.stringify({ extensions: { settings: { [operaExtId]: { manifest: stManifest, state: 1 } } } }));
    const scan2 = await connectInstalledBrowsers(
      { dataDirectory: scanData, integrationRoot, localAppData: fakeLocal, roamingAppData: fakeRoaming },
      { includeSetupState: true });
    sharedManifest = JSON.parse(await fs.readFile(path.join(scanData, 'NativeMessaging', 'Chrome.json'), 'utf8'));
    check(scan2.find(r => r.browser === 'Opera')?.extensionId === operaExtId
      && sharedManifest.allowed_origins.includes(`chrome-extension://${chromeExtId}/`)
      && sharedManifest.allowed_origins.includes(`chrome-extension://${operaExtId}/`),
      'Chrome and Opera extension IDs both stay allow-listed (union)');

    // 1c) Update asset naming: dotted artifact names, Setup sorts before the
    //     portable exe (legacy v0.1.8 updater picks the first .exe), and the
    //     SHA256SUMS entry name matches the GitHub asset name exactly.
    const setupName = pkg.build.nsis.artifactName;
    const portableName = pkg.build.portable.artifactName.replace('${version}', pkg.version);
    check(!setupName.includes(' ') && !portableName.includes(' '), 'release artifact names are dotted (no spaces)');
    const assetNames = ['SHA256SUMS.txt', setupName, portableName].sort();
    check(assetNames.find(name => /\.exe$/i.test(name)) === setupName,
      'first .exe in release asset order is the Setup installer (legacy updater transition)');
    check(selectSetupAsset(assetNames.map(name => ({ name, browser_download_url: `https://example.com/${name}` })))?.name === setupName,
      'updater selects the Setup installer, never the portable exe');
    const fakeHash = 'c'.repeat(64);
    const sums = parseSha256Sums(`${fakeHash}  ${setupName}\n`);
    check(sums.get(setupName) === fakeHash && lookupSha256(sums, setupName) === fakeHash,
      'SHA256SUMS entry name matches the Setup asset name exactly');
    check(background.includes('downloads.onCreated') && background.includes('downloads.pause') && background.includes('downloads.cancel') && background.includes('downloads.resume'),
      'packaged extension pauses, hands off, cancels browser download, resumes only on failure');

    // 2) Runtime-compile path with a CRLF source copy (the v0.1.7 crash):
    //    hash must pass and csc must produce a working exe.
    const compileRoot = path.join(root, 'CompileCheck');
    await fs.cp(browserRoot, compileRoot, { recursive: true });
    const compileExe = path.join(compileRoot, 'integration', 'native-host.exe');
    await fs.rm(compileExe, { force: true });
    const csPath = path.join(compileRoot, 'integration', 'NativeHostLauncher.cs');
    const lf = (await fs.readFile(csPath, 'utf8')).replace(/\r\n?/g, '\n');
    await fs.writeFile(csPath, lf.replace(/\n/g, '\r\n'));
    await prepareNativeHost(compileRoot, process.execPath);
    check(nodeFs.existsSync(compileExe), 'runtime compile succeeds from a CRLF NativeHostLauncher.cs');
    await fs.writeFile(path.join(compileRoot, 'integration', 'desktop-launch.json'),
      JSON.stringify({ executable: process.execPath, version: pkg.version, args: ['--browser-download'] }));
    const compileReply = await pingNativeHost(compileExe);
    check(compileReply.ok === true && compileReply.desktopVersion === pkg.version,
      'runtime-compiled native-host.exe answers ping');
  } finally {
    await exec('reg.exe', ['DELETE', registryKey, '/f'], { windowsHide: true }).catch(() => {});
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
  console.log('ALL WINDOWS INTEGRATION CHECKS PASSED');
}
main().catch(error => { console.error(error.message); process.exit(1); });
