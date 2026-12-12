const fs = require('node:fs/promises');
const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

// Canonical identity: native-messaging host name and Firefox add-on ID.
// (The extension manifest + background.js carry the same values; the
// extension worker owns those files.)
const NATIVE_HOST = 'com.swaptech.stdownloadmanager';
const FIREFOX_ADDON_ID = 'st-download-manager@swaptechbd.com';
// SHA-256 of integration/NativeHostLauncher.cs as shipped in this repo.
// prepareNativeHost refuses to compile a source file that does not match.
const NATIVE_HOST_SOURCE_SHA256 = 'cdf14f46a0febee4e9c7ef4c5d385737e6c0472ab54bcf2485bf9b167fc08a01';
const MAX_BACKUPS_KEPT = 3;

// Line endings must not change the verdict: a Windows checkout/copy can turn
// the shipped LF source into CRLF (that mismatch crashed v0.1.7 on startup).
// Normalize CRLF/CR to LF (and drop a BOM) before hashing, so the same source
// passes however it was checked out, while any real change still fails.
function nativeHostSourceHash(source) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}
function verifyNativeHostSource(source) {
  return nativeHostSourceHash(source) === NATIVE_HOST_SOURCE_SHA256;
}
// Browser integration is optional: a setup failure must degrade integration,
// never stop the app from starting. Returns {ok} / {ok:false,error} instead
// of throwing, so startup can warn and continue.
async function attemptIntegrationSetup(setup) {
  try { await setup(); return { ok: true, error: '' }; }
  catch (error) { return { ok: false, error: error?.message || String(error) }; }
}

function requireWindows(feature) {
  if (process.platform !== 'win32') throw new Error(`${feature} is only available on Windows.`);
}

// H10: keep only the newest backups for a manifest/registry file.
async function pruneBackups(folder, prefix) {
  let entries;
  try { entries = await fs.readdir(folder); } catch { return; }
  const matches = entries.filter(name => name.startsWith(prefix) && (name.endsWith('.bak') || name.endsWith('.registry-backup.txt'))).sort();
  for (const stale of matches.slice(0, Math.max(0, matches.length - MAX_BACKUPS_KEPT))) {
    await fs.rm(path.join(folder, stale), { force: true }).catch(() => {});
  }
}

const BROWSERS = {
  Chrome: { registry: 'Google\\Chrome', data: 'Google/Chrome/User Data', dataRoot: 'local' },
  Edge: { registry: 'Microsoft\\Edge', data: 'Microsoft/Edge/User Data', dataRoot: 'local' },
  Brave: { registry: 'BraveSoftware\\Brave-Browser', data: 'BraveSoftware/Brave-Browser/User Data', dataRoot: 'local' },
  // Opera documents that its Windows native host is registered under Chrome.
  Opera: { registry: 'Google\\Chrome', data: 'Opera Software/Opera Stable', dataRoot: 'roaming', rootProfile: true },
  Firefox: { registry: 'Mozilla', data: 'Mozilla/Firefox/Profiles', dataRoot: 'roaming', firefox: true }
};

const EXTENSION_NAME = 'ST Download Manager Integration';
// Identity match for an already-installed extension: an older version or a
// copy loaded from another folder must auto-connect without the user loading
// it again, so files are NOT required to be byte-identical to the shipped
// ones. The name alone is not enough either — the manifest must also carry
// the known markers of this extension (description, nativeMessaging
// permission, background entry). An old extension under a different name
// never matches here; the user is told to remove it instead.
function isStExtensionManifest(manifest) {
  if (!manifest || manifest.name !== EXTENSION_NAME) return false;
  const description = typeof manifest.description === 'string' && manifest.description.includes('ST Download Manager');
  const nativeMessaging = Array.isArray(manifest.permissions) && manifest.permissions.includes('nativeMessaging');
  const background = manifest.background?.service_worker === 'background.js'
    || (Array.isArray(manifest.background?.scripts) && manifest.background.scripts.includes('background.js'));
  return description && nativeMessaging && background;
}

function browserSpec(browser) {
  const spec = BROWSERS[browser];
  if (!spec) throw new Error('Choose Chrome, Edge, Brave, Opera, or Firefox.');
  return spec;
}

async function registerBrowser({ browser, extensionId }, { dataDirectory, integrationRoot }) {
  requireWindows('Browser registration');
  const spec=browserSpec(browser);
  if (typeof extensionId !== 'string' || !(spec.firefox ? /^[A-Za-z0-9@._{}-]{1,128}$/ : /^[a-p]{32}$/).test(extensionId)) throw new Error('Copy the extension ID from your browser’s extensions page.');
  const host = NATIVE_HOST;
  const key = `HKCU\\Software\\${spec.registry}\\NativeMessagingHosts\\${host}`;
  const folder = path.join(dataDirectory, 'NativeMessaging');
  // Opera and Chrome intentionally share the Chrome registry location and
  // therefore one allow-list manifest instead of replacing each other.
  const manifestName=browser==='Opera'?'Chrome':browser;
  const manifestPath = path.join(folder, `${manifestName}.json`);
  const manifest = { name: host, description: 'ST Download Manager browser bridge', path: path.join(integrationRoot, 'integration', 'native-host.exe'), type: 'stdio' };
  if (spec.firefox) manifest.allowed_extensions = [extensionId];
  else manifest.allowed_origins = [`chrome-extension://${extensionId}/`];
  // H10: never leave a half-registered state — the native host and (for
  // Firefox) the extension source must exist before the registry is written.
  await fs.access(manifest.path);
  if (spec.firefox) await fs.access(path.join(integrationRoot, 'extension', 'manifest.firefox.json'));
  await fs.mkdir(folder, { recursive: true });
  let previous;
  try { previous = await fs.readFile(manifestPath, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if(previous&&!spec.firefox){
    try {
      const old=JSON.parse(previous);
      manifest.allowed_origins=[...new Set([...(old.allowed_origins||[]),...manifest.allowed_origins])].filter(value=>/^chrome-extension:\/\/[a-p]{32}\/$/.test(value));
    } catch { /* The invalid file is backed up and replaced below. */ }
  }
  const content = JSON.stringify(manifest, null, 2);
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  if (previous && previous !== content) {
    await fs.writeFile(`${manifestPath}.${stamp}.bak`, previous);
    await pruneBackups(folder, `${manifestName}.json.`);
  }
  let registry = null;
  try { registry = (await exec('reg.exe', ['QUERY', key, '/ve'], { windowsHide: true })).stdout; }
  catch (error) { if (error.code !== 1) throw error; }
  const previousPath = registry?.match(/REG_SZ\s+(.+)\r?\n?/)?.[1]?.trim();
  if (registry && previousPath !== manifestPath) {
    await fs.writeFile(path.join(folder, `${browser}.${stamp}.registry-backup.txt`), registry);
    await pruneBackups(folder, `${browser}.`);
  }
  if (previous !== content) await fs.writeFile(manifestPath, content, 'utf8');
  if (previousPath !== manifestPath) await exec('reg.exe', ['ADD', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { windowsHide: true });
  let extensionPath = path.join(integrationRoot, 'extension');
  if (spec.firefox) {
    extensionPath = path.join(folder, 'firefox-extension');
    await fs.cp(path.join(integrationRoot, 'extension'), extensionPath, { recursive: true });
    await fs.copyFile(path.join(extensionPath, 'manifest.firefox.json'), path.join(extensionPath, 'manifest.json'));
  }
  return { ok: true, manifestPath, extensionPath };
}
// Read only extension registrations, never browser history, cookies, or page data.
// H16: allowed_origins must reflect exactly the extensions installed now —
// an uninstalled extension keeps no access after the next rescan.
async function pruneAllowedOrigins({ browser, dataDirectory, ids }) {
  const manifestName = browser === 'Opera' ? 'Chrome' : browser;
  const folder = path.join(dataDirectory, 'NativeMessaging');
  const manifestPath = path.join(folder, `${manifestName}.json`);
  let previous;
  try { previous = JSON.parse(await fs.readFile(manifestPath, 'utf8')); } catch { return; }
  if (!Array.isArray(previous.allowed_origins)) return;
  const wanted = [...ids].sort().map(id => `chrome-extension://${id}/`);
  if (JSON.stringify([...previous.allowed_origins].sort()) === JSON.stringify(wanted)) return;
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  await fs.writeFile(`${manifestPath}.${stamp}.bak`, JSON.stringify(previous, null, 2));
  await pruneBackups(folder, `${manifestName}.json.`);
  await fs.writeFile(manifestPath, JSON.stringify({ ...previous, allowed_origins: wanted }, null, 2), 'utf8');
}
async function connectInstalledBrowsers({ dataDirectory, integrationRoot, localAppData = process.env.LOCALAPPDATA, roamingAppData = process.env.APPDATA }, { register = registerBrowser, includeSetupState = false } = {}) {
  const results = [];
  const expected = await fs.realpath(path.join(integrationRoot, 'extension'));
  for (const [browser, spec] of Object.entries(BROWSERS).filter(([,value])=>!value.firefox)) {
    const base=spec.dataRoot==='roaming'?roamingAppData:localAppData;
    if(!base)continue;
    const root = path.join(base, spec.data);
    let profiles;
    try { profiles = await fs.readdir(root, { withFileTypes: true }); } catch { continue; }
    if(spec.rootProfile)profiles=[{name:'.',isDirectory:()=>true},...profiles];
    const ids = new Set(), matchedProfiles = new Set(), setupStates = [];
    for (const profile of profiles.filter(p => p.isDirectory() && (p.name==='.'||/^(Default|Profile \d+)$/.test(p.name)))) {
      const inspected = await require('./browser-extension-state.cjs').readProfile(path.join(root, profile.name));
      setupStates.push(inspected.state);
        try {
          const settings = inspected.settings;
          const profileDir = path.join(root, profile.name);
          for (const [id, entry] of Object.entries(settings)) {
            if (!/^[a-p]{32}$/.test(id)) continue;
            if (require('./browser-extension-state.cjs').disabled(entry)) continue;
            // Where the extension files live, when the profile tells us:
            // unpacked copies carry an absolute path, store installs a path
            // relative to the profile's Extensions folder.
            let extensionDir = null;
            if (entry.path && path.isAbsolute(entry.path)) extensionDir = await fs.realpath(entry.path).catch(() => entry.path);
            else if (entry.path) extensionDir = path.join(profileDir, 'Extensions', entry.path);
            // The shipped folder itself is ours by definition.
            if (extensionDir && extensionDir.toLowerCase() === expected.toLowerCase()) {
              ids.add(id); matchedProfiles.add(profile.name); continue;
            }
            // Manifest from profile state first, then from the extension
            // folder itself. Nothing else about the browser is read.
            let manifest = entry.manifest || null;
            if (!manifest?.name && extensionDir) {
              manifest = await fs.readFile(path.join(extensionDir, 'manifest.json'), 'utf8')
                .then(raw => JSON.parse(raw)).catch(() => manifest);
            }
            if (manifest?.name) {
              // A named extension matches only on ST identity (any version,
              // any folder). A different name — including the old pre-rename
              // extension, even under the published store ID — never matches.
              if (!isStExtensionManifest(manifest)) continue;
              // When the background script is readable it must talk to this
              // app's native host; content may differ across versions.
              if (extensionDir) {
                const background = await fs.readFile(path.join(extensionDir, 'background.js'), 'utf8').catch(() => null);
                if (background !== null && !background.includes(NATIVE_HOST)) continue;
              }
              ids.add(id); matchedProfiles.add(profile.name); continue;
            }
            // No name anywhere: legacy profile entries for the published
            // extension carry only a path/version. The store ID is the
            // identity in that case (a named old copy is handled above).
            if (id === require('./extension-store.cjs').EXTENSION_ID && inspected.state === 'connected') {
              ids.add(id); matchedProfiles.add(profile.name);
            }
          }
        } catch { /* A running browser can temporarily replace a preference file. */ }
    }
    if (ids.size) {
      let result;
      for(const extensionId of ids)result=await register({ browser, extensionId }, { dataDirectory, integrationRoot });
      results.push({ browser, connected: true, profiles: matchedProfiles.size });
    } else if (includeSetupState) {
      const setupState = ['approval', 'disabled', 'removed'].find(value => setupStates.includes(value)) || 'missing';
      results.push({ browser, connected: false, profiles: 0, setupState });
    }
    await pruneAllowedOrigins({ browser, dataDirectory, ids });
  }
  const firefoxRoot = roamingAppData && path.join(roamingAppData, BROWSERS.Firefox.data);
  if (firefoxRoot) {
    const matchedProfiles = [];
    let profiles = [];
    try { profiles = await fs.readdir(firefoxRoot, { withFileTypes: true }); } catch { /* Firefox is not installed or has no profile yet. */ }
    for (const profile of profiles.filter(entry => entry.isDirectory())) {
      try {
        const extensions = JSON.parse(await fs.readFile(path.join(firefoxRoot, profile.name, 'extensions.json'), 'utf8')).addons || [];
        if (extensions.some(addon => addon.id === FIREFOX_ADDON_ID && addon.active !== false && addon.appDisabled !== true)) matchedProfiles.push(profile.name);
      } catch { /* A running browser can temporarily replace its add-on database. */ }
    }
    if (matchedProfiles.length) {
      await register({ browser: 'Firefox', extensionId: FIREFOX_ADDON_ID }, { dataDirectory, integrationRoot });
      results.push({ browser: 'Firefox', connected: true, profiles: matchedProfiles.length });
    }
  }
  return results;
}
async function prepareNativeHost(integrationRoot, executable) {
  requireWindows('Native host setup');
  const folder = path.join(integrationRoot, 'integration');
  const target = path.join(folder, 'native-host.exe');
  try { await fs.access(target); }
  catch {
    // H11: fail-closed. A prebuilt signed native-host.exe is preferred; if
    // none exists, compile only a source file whose hash matches the shipped
    // one. A changed or missing source/compiler aborts instead of compiling
    // something unverified.
    const sourcePath = path.join(folder, 'NativeHostLauncher.cs');
    let source;
    try { source = await fs.readFile(sourcePath); }
    catch { throw new Error('native-host.exe is missing and its source (NativeHostLauncher.cs) was not found. Install a prebuilt native-host.exe instead of compiling.'); }
    if (!verifyNativeHostSource(source)) throw new Error('NativeHostLauncher.cs does not match its expected hash, so it will not be compiled. Install a prebuilt native-host.exe.');
    const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    try { await fs.access(compiler); }
    catch { throw new Error('native-host.exe is missing and csc.exe was not found. Install a prebuilt native-host.exe.'); }
    await exec(compiler, ['/nologo', '/target:exe', `/out:${target}`, sourcePath], { windowsHide: true });
  }
  await fs.writeFile(path.join(folder, 'runtime-path.txt'), executable, 'utf8');
}
module.exports = { BROWSERS, EXTENSION_NAME, isStExtensionManifest, browserSpec, registerBrowser, connectInstalledBrowsers, prepareNativeHost, attemptIntegrationSetup, nativeHostSourceHash, verifyNativeHostSource, NATIVE_HOST, FIREFOX_ADDON_ID, NATIVE_HOST_SOURCE_SHA256 };
