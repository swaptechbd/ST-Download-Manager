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
          for (const [id, entry] of Object.entries(settings)) {
            if (id === require('./extension-store.cjs').EXTENSION_ID) {
              if (inspected.state === 'connected') {
                ids.add(id); matchedProfiles.add(profile.name);
              }
              continue;
            }
            if (require('./browser-extension-state.cjs').disabled(entry)) continue;
            if (!/^[a-p]{32}$/.test(id) || !entry.path || !path.isAbsolute(entry.path)) continue;
            const installed = await fs.realpath(entry.path).catch(() => null);
            let ownExtension=installed?.toLowerCase()===expected.toLowerCase();
            if(installed&&!ownExtension){
              const manifest=JSON.parse(await fs.readFile(path.join(installed,'manifest.json'),'utf8'));
              const background=await fs.readFile(path.join(installed,'background.js'),'utf8');
              // H15: a name + a host string is trivially spoofed, so an
              // unpacked copy only counts when its background script is
              // byte-identical to the shipped one.
              const shippedBackground=await fs.readFile(path.join(expected,'background.js'),'utf8').catch(()=>null);
              ownExtension=shippedBackground!==null&&background===shippedBackground&&manifest.name==='ST Download Manager Integration'&&manifest.background?.service_worker==='background.js';
            }
            if (ownExtension) { ids.add(id); matchedProfiles.add(profile.name); }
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
    const actual = crypto.createHash('sha256').update(source).digest('hex');
    if (actual !== NATIVE_HOST_SOURCE_SHA256) throw new Error('NativeHostLauncher.cs does not match its expected hash, so it will not be compiled. Install a prebuilt native-host.exe.');
    const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    try { await fs.access(compiler); }
    catch { throw new Error('native-host.exe is missing and csc.exe was not found. Install a prebuilt native-host.exe.'); }
    await exec(compiler, ['/nologo', '/target:exe', `/out:${target}`, sourcePath], { windowsHide: true });
  }
  await fs.writeFile(path.join(folder, 'runtime-path.txt'), executable, 'utf8');
}
module.exports = { BROWSERS, browserSpec, registerBrowser, connectInstalledBrowsers, prepareNativeHost, NATIVE_HOST, FIREFOX_ADDON_ID, NATIVE_HOST_SOURCE_SHA256 };
