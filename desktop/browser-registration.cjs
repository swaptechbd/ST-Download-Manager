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
  const matches = entries.filter(name => name.startsWith(prefix) && (name.endsWith('.bak') || name.endsWith('.registry-backup.txt') || name.endsWith('.registry-backup.json'))).sort();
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
  'Opera GX': { registry: 'Google\\Chrome', data: 'Opera Software/Opera GX Stable', dataRoot: 'roaming', rootProfile: true },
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
  // Profile state can carry a truncated manifest (a field missing here or
  // there); the exact name plus any two known markers is still this
  // extension, while a same-name impostor with only one marker is not.
  return [description, nativeMessaging, background].filter(Boolean).length >= 2;
}

function browserSpec(browser) {
  const spec = BROWSERS[browser];
  if (!spec) throw new Error('Choose Chrome, Edge, Brave, Opera, Opera GX, or Firefox.');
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
  const manifestName=(browser==='Opera'||browser==='Opera GX')?'Chrome':browser;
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
  let extensionPath = path.join(integrationRoot, 'extension');
  if (spec.firefox) {
    // Copy first, registry last: a failed copy must not leave registration
    // pointing at a missing/stale extension folder. Clean the destination
    // so files removed in newer versions do not linger.
    extensionPath = path.join(folder, 'firefox-extension');
    await fs.rm(extensionPath, { recursive: true, force: true });
    await fs.cp(path.join(integrationRoot, 'extension'), extensionPath, { recursive: true });
    await fs.copyFile(path.join(extensionPath, 'manifest.firefox.json'), path.join(extensionPath, 'manifest.json'));
  }
  if (previous !== content) await fs.writeFile(manifestPath, content, 'utf8');
  if (previousPath !== manifestPath) await exec('reg.exe', ['ADD', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { windowsHide: true });
  return { ok: true, manifestPath, extensionPath };
}
// Read only extension registrations, never browser history, cookies, or page data.
//
// Allowed-origins policy (v0.1.10, the "forbidden" bug): Chrome and Opera
// share one native-host manifest (Chrome.json). Pruning it after each
// browser's scan meant an Opera folder without the extension wiped Chrome's
// extension ID, and Chrome then answered "Access to the specified native
// messaging host is forbidden" even though the dialog said "connected".
// So: the shared manifest is synced once, after every sharing browser has
// been scanned, to the UNION of their extension IDs. An ID is only removed
// on positive proof — an external_uninstalls tombstone for that ID, or a
// scan that positively identifies that ID as a different (old-name)
// extension. "Not found in this scan" (missing/unreadable profile, custom
// profile folder, marker miss) never removes access; the tradeoff is that
// a truly uninstalled extension's ID can stay allow-listed until a tombstone
// proves removal, which is harmless next to breaking a live install.
const NON_PROFILE_DIRS = new Set([
  'System Profile', 'Guest Profile', 'CertificateRevocation', 'OriginTrials',
  'SSLErrorAssistant', 'FileTypePolicies', 'MEIPreload', 'ZxcvbnData',
  'Crowd Deny', 'SafetyTips', 'Subresource Filter', 'OnDeviceHeadSuggestModel',
  'OptimizationHints', 'PKIModel', 'TrustTokenKeyCommitments',
  'FirstPartySetsPreloaded', 'PrivacySandboxAttestationsPreloaded',
  'AmountExtractionHeuristicRegexes', 'TpcdMetadata', 'WasmTtsEngine',
  'segmentation_platform', 'component_crx_cache', 'extensions_crx_cache',
  'GraphiteDawnCache', 'ShaderCache', 'GrShaderCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'GPUCache', 'BrowserMetrics', 'Crashpad', 'Safe Browsing',
  'CertificateTransparency', 'RecoveryImproved', 'hyphen-data'
]);
function manifestNameFor(browser) { return (browser === 'Opera' || browser === 'Opera GX') ? 'Chrome' : browser; }

async function syncAllowedOrigins({ manifestName, dataDirectory, integrationRoot, keepIds, removeIds }) {
  const folder = path.join(dataDirectory, 'NativeMessaging');
  const manifestPath = path.join(folder, `${manifestName}.json`);
  let previous = null, previousRaw = null;
  try {
    previousRaw = await fs.readFile(manifestPath, 'utf8');
    previous = JSON.parse(previousRaw);
  } catch { /* missing or invalid: rebuilt below if there is anything to allow */ }
  const existing = Array.isArray(previous?.allowed_origins)
    ? previous.allowed_origins.filter(value => /^chrome-extension:\/\/[a-p]{32}\/$/.test(value))
      .map(value => value.slice('chrome-extension://'.length, -1))
    : [];
  const finalIds = [...new Set([...existing, ...keepIds])].filter(id => keepIds.has(id) || !removeIds.has(id)).sort();
  if (!previous && !finalIds.length) return { manifestPath, allowedIds: [] };
  const manifest = {
    ...(previous && typeof previous === 'object' ? previous : {}),
    name: NATIVE_HOST,
    description: 'ST Download Manager browser bridge',
    path: path.join(integrationRoot, 'integration', 'native-host.exe'),
    type: 'stdio',
    allowed_origins: finalIds.map(id => `chrome-extension://${id}/`)
  };
  const content = JSON.stringify(manifest, null, 2);
  if (previousRaw !== content) {
    await fs.mkdir(folder, { recursive: true });
    if (previousRaw) {
      const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
      await fs.writeFile(`${manifestPath}.${stamp}.bak`, previousRaw);
      await pruneBackups(folder, `${manifestName}.json.`);
    }
    await fs.writeFile(manifestPath, content, 'utf8');
  }
  // Read back: "connected" is only claimed for IDs really in the final file.
  let allowedIds = [];
  try {
    const written = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (Array.isArray(written.allowed_origins)) {
      allowedIds = written.allowed_origins
        .filter(value => /^chrome-extension:\/\/[a-p]{32}\/$/.test(value))
        .map(value => value.slice('chrome-extension://'.length, -1));
    }
  } catch { allowedIds = []; }
  return { manifestPath, allowedIds };
}

async function scanChromiumBrowser(browser, spec, { integrationRoot, expected, shippedVersion, localAppData, roamingAppData }) {
  const scan = {
    browser, connected: new Map(), keepIds: new Set(), removeIds: new Set(),
    matchedProfiles: new Set(), setupStates: [], rootFound: false, complete: true
  };
  const base = spec.dataRoot === 'roaming' ? roamingAppData : localAppData;
  if (!base) { scan.complete = false; return scan; }
  const root = path.join(base, spec.data);
  let entries;
  try { entries = await fs.readdir(root, { withFileTypes: true }); }
  catch { scan.complete = false; return scan; }
  scan.rootFound = true;
  const candidates = [];
  if (spec.rootProfile) candidates.push({ name: '.', dir: root });
  for (const entry of entries) {
    if (!entry.isDirectory() || NON_PROFILE_DIRS.has(entry.name)) continue;
    candidates.push({ name: entry.name, dir: path.join(root, entry.name) });
  }
  for (const profile of candidates) {
    const inspected = await require('./browser-extension-state.cjs').readProfile(profile.dir);
    if (!inspected.found) continue; // not a profile folder at all
    if (!inspected.complete) scan.complete = false;
    scan.setupStates.push(inspected.state);
    for (const id of inspected.removed || []) {
      if (/^[a-p]{32}$/.test(id)) scan.removeIds.add(id);
    }
    try {
      for (const [id, entry] of Object.entries(inspected.settings)) {
        if (!/^[a-p]{32}$/.test(id) || !entry || typeof entry !== 'object') continue;
        if (scan.removeIds.has(id) && !entry.path && !entry.manifest) continue;
        let extensionDir = null;
        if (entry.path && path.isAbsolute(entry.path)) extensionDir = await fs.realpath(entry.path).catch(() => entry.path);
        else if (entry.path) extensionDir = path.join(profile.dir, 'Extensions', entry.path);
        const isDisabled = require('./browser-extension-state.cjs').disabled(entry);
        // The shipped folder itself is ours by definition.
        if (extensionDir && extensionDir.toLowerCase() === expected.toLowerCase()) {
          scan.keepIds.add(id);
          if (!isDisabled) { scan.connected.set(id, shippedVersion || entry.manifest?.version || ''); scan.matchedProfiles.add(profile.name); }
          continue;
        }
        // Folder manifest is authoritative when readable (profile state can
        // be truncated); otherwise fall back to the profile manifest.
        let manifest = entry.manifest || null;
        if (extensionDir) {
          const fromFolder = await fs.readFile(path.join(extensionDir, 'manifest.json'), 'utf8')
            .then(raw => JSON.parse(raw)).catch(() => null);
          if (fromFolder) manifest = { ...(manifest || {}), ...fromFolder };
        }
        if (manifest?.name) {
          if (!isStExtensionManifest(manifest)) {
            // Positively a different extension (e.g. the old pre-rename
            // one): it must never keep native-host access under this ID.
            if (manifest.name !== EXTENSION_NAME) scan.removeIds.add(id);
            continue;
          }
          if (extensionDir) {
            const background = await fs.readFile(path.join(extensionDir, 'background.js'), 'utf8').catch(() => null);
            if (background !== null && !background.includes(NATIVE_HOST)) continue;
          }
          scan.keepIds.add(id);
          if (!isDisabled) {
            scan.connected.set(id, manifest.version || entry.manifest?.version || '');
            scan.matchedProfiles.add(profile.name);
          }
          continue;
        }
        // No name anywhere: legacy profile entries for the published
        // extension carry only a path/version. The store ID is the
        // identity in that case (a named old copy is handled above).
        if (id === require('./extension-store.cjs').EXTENSION_ID && inspected.state === 'connected' && !isDisabled) {
          const version = entry.manifest?.version
            || String(entry.path || '').match(/(\d+\.\d+\.\d+)/)?.[1] || '';
          scan.keepIds.add(id);
          scan.connected.set(id, version);
          scan.matchedProfiles.add(profile.name);
        }
      }
    } catch { scan.complete = false; }
  }
  return scan;
}

async function connectInstalledBrowsers({ dataDirectory, integrationRoot, localAppData = process.env.LOCALAPPDATA, roamingAppData = process.env.APPDATA }, { register = registerBrowser, includeSetupState = false } = {}) {
  const expected = await fs.realpath(path.join(integrationRoot, 'extension'));
  const shippedVersion = await fs.readFile(path.join(integrationRoot, 'extension', 'manifest.json'), 'utf8')
    .then(raw => JSON.parse(raw).version || '').catch(() => '');
  const scans = [];
  for (const [browser, spec] of Object.entries(BROWSERS).filter(([, value]) => !value.firefox)) {
    scans.push(await scanChromiumBrowser(browser, spec, { integrationRoot, expected, shippedVersion, localAppData, roamingAppData }));
  }
  // Register every connected ID first (registry + manifest), then sync each
  // manifest once to the union of the browsers sharing it.
  const registrationErrors = [];
  for (const scan of scans) {
    for (const extensionId of scan.connected.keys()) {
      try { await register({ browser: scan.browser, extensionId }, { dataDirectory, integrationRoot }); }
      catch (error) { registrationErrors.push({ browser: scan.browser, error: error?.message || String(error) }); }
    }
  }
  const groups = new Map();
  for (const scan of scans) {
    const name = manifestNameFor(scan.browser);
    if (!groups.has(name)) groups.set(name, { keepIds: new Set(), removeIds: new Set() });
    const group = groups.get(name);
    for (const id of scan.keepIds) group.keepIds.add(id);
    for (const id of scan.removeIds) group.removeIds.add(id);
  }
  const allowedByManifest = new Map();
  for (const [name, group] of groups) {
    try {
      const synced = await syncAllowedOrigins({ manifestName: name, dataDirectory, integrationRoot, keepIds: group.keepIds, removeIds: group.removeIds });
      allowedByManifest.set(name, new Set(synced.allowedIds));
    } catch (error) {
      registrationErrors.push({ browser: name, error: error?.message || String(error) });
      allowedByManifest.set(name, new Set());
    }
  }
  const results = [];
  for (const scan of scans) {
    const allowed = allowedByManifest.get(manifestNameFor(scan.browser)) || new Set();
    const extensions = [...scan.connected.entries()]
      .filter(([id]) => allowed.has(id))
      .map(([id, version]) => ({ id, version: version || '' }));
    if (extensions.length) {
      results.push({
        browser: scan.browser, connected: true, profiles: scan.matchedProfiles.size,
        extensionId: extensions[0].id, extensionVersion: extensions[0].version,
        extensionIds: extensions.map(e => e.id), extensions
      });
    } else if (includeSetupState && scan.rootFound) {
      const setupState = ['approval', 'disabled', 'removed'].find(value => scan.setupStates.includes(value)) || 'missing';
      results.push({ browser: scan.browser, connected: false, profiles: 0, setupState, extensions: [] });
    }
  }
  const firefoxRoot = roamingAppData && path.join(roamingAppData, BROWSERS.Firefox.data);
  if (firefoxRoot) {
    const matchedProfiles = [];
    let firefoxVersion = '';
    let profiles = [];
    try { profiles = await fs.readdir(firefoxRoot, { withFileTypes: true }); } catch { /* Firefox is not installed or has no profile yet. */ }
    for (const profile of profiles.filter(entry => entry.isDirectory())) {
      try {
        const extensions = JSON.parse(await fs.readFile(path.join(firefoxRoot, profile.name, 'extensions.json'), 'utf8')).addons || [];
        const addon = extensions.find(a => a.id === FIREFOX_ADDON_ID && a.active !== false && a.appDisabled !== true);
        if (addon) { matchedProfiles.push(profile.name); firefoxVersion = addon.version || firefoxVersion; }
      } catch { /* A running browser can temporarily replace its add-on database. */ }
    }
    if (matchedProfiles.length) {
      try { await register({ browser: 'Firefox', extensionId: FIREFOX_ADDON_ID }, { dataDirectory, integrationRoot }); }
      catch (error) { registrationErrors.push({ browser: 'Firefox', error: error?.message || String(error) }); }
      // Verify against the final manifest, creating/syncing it if the
      // register step did not leave one behind.
      const folder = path.join(dataDirectory, 'NativeMessaging');
      const manifestPath = path.join(folder, 'Firefox.json');
      let allowed = [];
      try {
        const written = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        if (Array.isArray(written.allowed_extensions)) allowed = written.allowed_extensions;
      } catch { /* synced below */ }
      if (!allowed.includes(FIREFOX_ADDON_ID)) {
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(manifestPath, JSON.stringify({
          name: NATIVE_HOST, description: 'ST Download Manager browser bridge',
          path: path.join(integrationRoot, 'integration', 'native-host.exe'), type: 'stdio',
          allowed_extensions: [FIREFOX_ADDON_ID]
        }, null, 2), 'utf8');
        allowed = [FIREFOX_ADDON_ID];
      }
      if (allowed.includes(FIREFOX_ADDON_ID)) {
        results.push({
          browser: 'Firefox', connected: true, profiles: matchedProfiles.length,
          extensionId: FIREFOX_ADDON_ID, extensionVersion: firefoxVersion,
          extensionIds: [FIREFOX_ADDON_ID],
          extensions: [{ id: FIREFOX_ADDON_ID, version: firefoxVersion }]
        });
      }
    }
  }
  if (registrationErrors.length) results.errors = registrationErrors;
  return results;
}
async function prepareNativeHost(integrationRoot, executable) {
  requireWindows('Native host setup');
  const folder = path.join(integrationRoot, 'integration');
  const target = path.join(folder, 'native-host.exe');
  let targetUsable = false;
  try {
    const handle = await fs.open(target, 'r');
    try {
      const header = Buffer.alloc(2);
      const { bytesRead } = await handle.read(header, 0, 2, 0);
      const stat = await handle.stat();
      targetUsable = bytesRead === 2 && header[0] === 0x4d && header[1] === 0x5a && stat.size > 1024;
    } finally { await handle.close(); }
  } catch { targetUsable = false; }
  if (!targetUsable) {
    // H11: fail-closed. A prebuilt signed native-host.exe is preferred; if
    // none exists, compile only a source file whose hash matches the shipped
    // one. A changed or missing source/compiler aborts instead of compiling
    // something unverified.
    const sourcePath = path.join(folder, 'NativeHostLauncher.cs');
    let source;
    try { source = await fs.readFile(sourcePath); }
    catch { throw new Error('native-host.exe is missing and its source (NativeHostLauncher.cs) was not found. Install a prebuilt native-host.exe instead of compiling.'); }
    if (!verifyNativeHostSource(source)) throw new Error('NativeHostLauncher.cs does not match its expected hash, so it will not be compiled. Install a prebuilt native-host.exe.');
    const windir = process.env.WINDIR || 'C:\\Windows';
    let compiler = null;
    for (const framework of ['Framework64', 'Framework']) {
      const candidate = path.join(windir, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
      try { await fs.access(candidate); compiler = candidate; break; } catch { /* try next */ }
    }
    if (!compiler) throw new Error('native-host.exe is missing or invalid and csc.exe was not found. Install a prebuilt native-host.exe.');
    await exec(compiler, ['/nologo', '/target:exe', `/out:${target}`, sourcePath], { windowsHide: true });
  }
  await fs.writeFile(path.join(folder, 'runtime-path.txt'), executable, 'utf8');
}
module.exports = { BROWSERS, EXTENSION_NAME, isStExtensionManifest, browserSpec, registerBrowser, connectInstalledBrowsers, syncAllowedOrigins, prepareNativeHost, attemptIntegrationSetup, nativeHostSourceHash, verifyNativeHostSource, NATIVE_HOST, FIREFOX_ADDON_ID, NATIVE_HOST_SOURCE_SHA256 };
