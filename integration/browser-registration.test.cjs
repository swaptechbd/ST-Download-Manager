const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {BROWSERS,browserSpec,connectInstalledBrowsers,FIREFOX_ADDON_ID}=require('../desktop/browser-registration.cjs');
const summary=results=>results.map(({browser,connected,profiles,setupState})=>setupState?{browser,connected,profiles,setupState}:{browser,connected,profiles});

test('supported browsers use distinct native-host roots except Opera Chrome compatibility',()=>{
  assert.equal(browserSpec('Chrome').registry,'Google\\Chrome');
  assert.equal(browserSpec('Opera').registry,'Google\\Chrome');
  assert.equal(browserSpec('Edge').registry,'Microsoft\\Edge');
  assert.equal(browserSpec('Brave').registry,'BraveSoftware\\Brave-Browser');
  assert.equal(browserSpec('Firefox').firefox,true);
  assert.throws(()=>browserSpec('Unknown'),/Choose Chrome, Edge, Brave, Opera, Opera GX, or Firefox/);
});

test('automatic discovery connects every installed Chromium browser and profile',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-browsers-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const local=path.join(root,'local'),roaming=path.join(root,'roaming'),integrationRoot=path.join(root,'app');
  const extension=path.join(integrationRoot,'extension');
  await fs.mkdir(extension,{recursive:true});
  const ids={Chrome:'a'.repeat(32),Edge:'b'.repeat(32),Brave:'c'.repeat(32),Opera:'d'.repeat(32)};
  for(const browser of ['Chrome','Edge','Brave']){
    const folder=path.join(local,BROWSERS[browser].data,'Default');await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(path.join(folder,'Preferences'),JSON.stringify({extensions:{settings:{[ids[browser]]:{path:extension}}}}));
  }
  const opera=path.join(roaming,BROWSERS.Opera.data);await fs.mkdir(opera,{recursive:true});
  await fs.writeFile(path.join(opera,'Preferences'),JSON.stringify({extensions:{settings:{[ids.Opera]:{path:extension}}}}));
  const calls=[];
  const result=await connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local,roamingAppData:roaming},{register:async input=>{calls.push(input);return {manifestPath:'unused'};}});
  assert.deepEqual(result.map(value=>value.browser),['Chrome','Edge','Brave','Opera']);
  assert.deepEqual(Object.fromEntries(calls.map(value=>[value.browser,value.extensionId])),ids);
});

test('published extension is discovered with relative Chrome paths but disabled entries are excluded',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-store-profile-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  const profile=path.join(local,BROWSERS.Chrome.data,'Default');
  await fs.mkdir(profile,{recursive:true});
  const {EXTENSION_ID}=require('../desktop/extension-store.cjs');
  const calls=[];
  const scan=()=>connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local},{register:async input=>calls.push(input)});
  const write=entry=>fs.writeFile(path.join(profile,'Preferences'),JSON.stringify({extensions:{settings:{[EXTENSION_ID]:entry}}}));
  await write({path:EXTENSION_ID+'/0.1.1_0',state:1});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:true,profiles:1}]);
  assert.deepEqual(calls,[{browser:'Chrome',extensionId:EXTENSION_ID}]);
  for(const entry of [{path:EXTENSION_ID+'/0.1.1_0',state:0},{path:EXTENSION_ID+'/0.1.1_0',state:1,disable_reasons:[1]},{path:path.join(integrationRoot,'extension'),state:0},{path:EXTENSION_ID+'/0.1.1_0',state:1,disable_reasons:1}]){
    await write(entry);assert.deepEqual(await scan(),[]);
  }
});

test('Firefox add-on discovery registers its fixed native messaging identity',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-firefox-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'), extension=path.join(integrationRoot,'extension');
  await fs.mkdir(extension,{recursive:true});
  const profile=path.join(root,'roaming',BROWSERS.Firefox.data,'profile.default');
  await fs.mkdir(profile,{recursive:true});
  await fs.writeFile(path.join(profile,'extensions.json'),JSON.stringify({addons:[{id:FIREFOX_ADDON_ID,active:true,appDisabled:false}]}));
  const calls=[];
  const result=await connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:path.join(root,'local'),roamingAppData:path.join(root,'roaming')},{register:async input=>{calls.push(input);return {manifestPath:'unused'};}});
  assert.deepEqual(summary(result),[{browser:'Firefox',connected:true,profiles:1}]);
  assert.deepEqual(calls,[{browser:'Firefox',extensionId:FIREFOX_ADDON_ID}]);
});

test('rescan keeps allow-listed IDs without proof of uninstall (no forbidden by pruning)',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-prune-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local'),dataDirectory=path.join(root,'data');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  const {EXTENSION_ID}=require('../desktop/extension-store.cjs');
  const profile=path.join(local,BROWSERS.Chrome.data,'Default');
  await fs.mkdir(profile,{recursive:true});
  await fs.writeFile(path.join(profile,'Preferences'),JSON.stringify({extensions:{settings:{[EXTENSION_ID]:{path:EXTENSION_ID+'/0.1.1_0',state:1}}}}));
  const folder=path.join(dataDirectory,'NativeMessaging');
  await fs.mkdir(folder,{recursive:true});
  const stale='e'.repeat(32);
  await fs.writeFile(path.join(folder,'Chrome.json'),JSON.stringify({name:'com.swaptech.stdownloadmanager',allowed_origins:[`chrome-extension://${stale}/`,`chrome-extension://${EXTENSION_ID}/`]},null,2));
  const calls=[];
  const result=await connectInstalledBrowsers({dataDirectory,integrationRoot,localAppData:local},{register:async input=>calls.push(input)});
  assert.deepEqual(summary(result),[{browser:'Chrome',connected:true,profiles:1}]);
  const manifest=JSON.parse(await fs.readFile(path.join(folder,'Chrome.json'),'utf8'));
  // The stale ID has no uninstall tombstone, so it is kept: removing IDs on
  // an inconclusive scan is what caused "native messaging host is forbidden".
  assert.ok(manifest.allowed_origins.includes(`chrome-extension://${EXTENSION_ID}/`));
  assert.ok(manifest.allowed_origins.includes(`chrome-extension://${stale}/`));
  assert.equal(result[0].extensionId,EXTENSION_ID);
});

test('unpacked extension connects on ST identity, not byte-identical files',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-fingerprint-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local');
  const shipped=path.join(integrationRoot,'extension');
  await fs.mkdir(shipped,{recursive:true});
  const shippedBackground=`const HOST = 'com.swaptech.stdownloadmanager';\n`;
  await fs.writeFile(path.join(shipped,'background.js'),shippedBackground);
  const profile=path.join(local,BROWSERS.Chrome.data,'Default');
  await fs.mkdir(profile,{recursive:true});
  const calls=[];
  const scan=()=>connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local},{register:async input=>calls.push(input)});
  const writeUnpacked=async background=>{
    const dir=path.join(root,'unpacked');
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'manifest.json'),JSON.stringify({name:'ST Download Manager Integration',version:'0.1.1',description:'Send links to ST Download Manager for Windows.',permissions:['nativeMessaging'],background:{service_worker:'background.js'}}));
    await fs.writeFile(path.join(dir,'background.js'),background);
    const id='f'.repeat(32);
    await fs.writeFile(path.join(profile,'Preferences'),JSON.stringify({extensions:{settings:{[id]:{path:dir}}}}));
    return id;
  };
  await writeUnpacked(`const HOST = 'com.awesome.downloader';\n`);
  assert.deepEqual(await scan(),[]);
  assert.deepEqual(calls,[]);
  const goodId=await writeUnpacked(shippedBackground);
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:true,profiles:1}]);
  assert.deepEqual(calls,[{browser:'Chrome',extensionId:goodId}]);
});

test('modern store installs connect without a legacy state field and one connected browser is enough',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-modern-store-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  const {EXTENSION_ID}=require('../desktop/extension-store.cjs');
  for(const [browser,reasons] of [['Chrome',[]],['Edge',[8192]],['Brave',[1]]]) {
    const profile=path.join(local,BROWSERS[browser].data,'Default');
    await fs.mkdir(profile,{recursive:true});
    await fs.writeFile(path.join(profile,'Secure Preferences'),JSON.stringify({extensions:{settings:{[EXTENSION_ID]:{path:EXTENSION_ID+'/0.1.1_0',manifest:{version:'0.1.1'},disable_reasons:reasons}}}}));
  }
  const calls=[];
  const result=await connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local},{register:async input=>calls.push(input),includeSetupState:true});
  assert.deepEqual(summary(result),[{browser:'Chrome',connected:true,profiles:1},{browser:'Edge',connected:false,profiles:0,setupState:'approval'},{browser:'Brave',connected:false,profiles:0,setupState:'disabled'}]);
  assert.deepEqual(calls,[{browser:'Chrome',extensionId:EXTENSION_ID}]);
});

test('removed extension tombstone overrides stale enabled preferences without modifying browser files',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'awesome-removed-store-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  const profile=path.join(local,BROWSERS.Chrome.data,'Default');await fs.mkdir(profile,{recursive:true});
  const {EXTENSION_ID}=require('../desktop/extension-store.cjs');
  const regular=JSON.stringify({extensions:{settings:{[EXTENSION_ID]:{state:1,path:EXTENSION_ID+'/0.1.1_0'}},external_uninstalls:[EXTENSION_ID]}});
  const secure=JSON.stringify({extensions:{settings:{[EXTENSION_ID]:{}}}});
  await fs.writeFile(path.join(profile,'Preferences'),regular);
  await fs.writeFile(path.join(profile,'Secure Preferences'),secure);
  const calls=[];
  const result=await connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local},{register:async input=>calls.push(input),includeSetupState:true});
  assert.deepEqual(summary(result),[{browser:'Chrome',connected:false,profiles:0,setupState:'removed'}]);
  assert.deepEqual(calls,[]);
  assert.equal(await fs.readFile(path.join(profile,'Preferences'),'utf8'),regular);
  assert.equal(await fs.readFile(path.join(profile,'Secure Preferences'),'utf8'),secure);
});

test('native host source hash passes for LF, CRLF and CR copies but not tampered source',async()=>{
  const {verifyNativeHostSource,nativeHostSourceHash,NATIVE_HOST_SOURCE_SHA256}=require('../desktop/browser-registration.cjs');
  const source=await fs.readFile(path.join(__dirname,'NativeHostLauncher.cs'));
  assert.equal(verifyNativeHostSource(source),true);
  const lf=source.toString('utf8').replace(/\r\n?/g,'\n');
  assert.equal(verifyNativeHostSource(Buffer.from(lf.replace(/\n/g,'\r\n'),'utf8')),true);
  assert.equal(verifyNativeHostSource(Buffer.from(lf.replace(/\n/g,'\r'),'utf8')),true);
  assert.equal(verifyNativeHostSource(Buffer.from('\uFEFF'+lf.replace(/\n/g,'\r\n'),'utf8')),true);
  assert.equal(nativeHostSourceHash(lf),NATIVE_HOST_SOURCE_SHA256);
  assert.equal(verifyNativeHostSource(Buffer.from(lf+'\n// tampered\n','utf8')),false);
});

test('integration setup failure degrades instead of blocking app startup',async()=>{
  const {attemptIntegrationSetup}=require('../desktop/browser-registration.cjs');
  assert.deepEqual(await attemptIntegrationSetup(async()=>{}),{ok:true,error:''});
  const failed=await attemptIntegrationSetup(async()=>{throw new Error('hash mismatch');});
  assert.equal(failed.ok,false);
  assert.match(failed.error,/hash mismatch/);
  // main.cjs must route packaged copy + prepareNativeHost through the guard.
  const main=await fs.readFile(path.join(__dirname,'..','desktop','main.cjs'),'utf8');
  assert.match(main,/attemptIntegrationSetup\(async \(\) => \{/);
  const guard=main.indexOf('attemptIntegrationSetup(async () => {');
  const prepare=main.indexOf('prepareNativeHost(integrationRoot');
  const guardEnd=main.indexOf('if (!integrationSetup.ok)');
  assert.ok(guard<prepare&&prepare<guardEnd,'prepareNativeHost must run inside the startup guard');
});

test('extension manifests carry the ST Download Manager name and package version',async()=>{
  const pkg=JSON.parse(await fs.readFile(path.join(__dirname,'..','package.json'),'utf8'));
  for(const file of ['manifest.json','manifest.firefox.json']){
    const manifest=JSON.parse(await fs.readFile(path.join(__dirname,'..','extension',file),'utf8'));
    assert.equal(manifest.name,'ST Download Manager Integration',file);
    assert.equal(manifest.version,pkg.version,file);
    assert.match(manifest.description,/ST Download Manager/);
    assert.doesNotMatch(JSON.stringify(manifest),/Awesome/);
  }
  const attributes=await fs.readFile(path.join(__dirname,'..','.gitattributes'),'utf8');
  assert.match(attributes,/^\*\.cs text eol=lf$/m);
});

test('already-installed ST extension auto-matches at any version or folder; old-name extension never does',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'st-automatch-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  await fs.writeFile(path.join(integrationRoot,'extension','background.js'),`const HOST='com.swaptech.stdownloadmanager'; // shipped v-next\n`);
  const profile=path.join(local,BROWSERS.Chrome.data,'Default');
  await fs.mkdir(profile,{recursive:true});
  const {EXTENSION_ID}=require('../desktop/extension-store.cjs');
  const calls=[];
  const scan=()=>connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local},{register:async input=>calls.push(input),includeSetupState:true});
  const writeSettings=settings=>fs.writeFile(path.join(profile,'Secure Preferences'),JSON.stringify({extensions:{settings}}));
  const stManifest={name:'ST Download Manager Integration',version:'0.1.1',description:'Send links and detected direct video downloads to ST Download Manager for Windows.',permissions:['nativeMessaging','storage'],background:{service_worker:'background.js'}};

  // Old version, different folder, different background content: still ours.
  const elsewhere=path.join(root,'somewhere-else','extension');
  await fs.mkdir(elsewhere,{recursive:true});
  await fs.writeFile(path.join(elsewhere,'manifest.json'),JSON.stringify(stManifest));
  await fs.writeFile(path.join(elsewhere,'background.js'),`// older build\nchrome.runtime.connectNative('com.swaptech.stdownloadmanager');\n`);
  const oldId='g'.repeat(32);
  await writeSettings({[oldId]:{path:elsewhere,state:1}});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:true,profiles:1}]);
  assert.deepEqual(calls,[{browser:'Chrome',extensionId:oldId}]);

  // Store install already present under the ST name (profile manifest only).
  calls.length=0;
  await writeSettings({[EXTENSION_ID]:{path:EXTENSION_ID+'/0.1.1_0',manifest:stManifest}});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:true,profiles:1}]);
  assert.deepEqual(calls,[{browser:'Chrome',extensionId:EXTENSION_ID}]);

  // Old pre-rename extension: never auto-matched, setup stays 'missing' so
  // the load/remove guidance is shown instead of a false "connected".
  calls.length=0;
  const oldNameManifest={...stManifest,name:'Awesome Downloader Integration',description:'Send links to Awesome Downloader for Windows.'};
  await writeSettings({[EXTENSION_ID]:{path:EXTENSION_ID+'/0.1.1_0',manifest:oldNameManifest}});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:false,profiles:0,setupState:'missing'}]);
  assert.deepEqual(calls,[]);
  const legacy=path.join(root,'legacy');
  await fs.mkdir(legacy,{recursive:true});
  await fs.writeFile(path.join(legacy,'manifest.json'),JSON.stringify(oldNameManifest));
  await fs.writeFile(path.join(legacy,'background.js'),`chrome.runtime.connectNative('com.swaptech.stdownloadmanager');\n`);
  await writeSettings({['h'.repeat(32)]:{path:legacy,state:1}});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:false,profiles:0,setupState:'missing'}]);
  assert.deepEqual(calls,[]);

  // Same name but missing the known markers: not trusted.
  const impostor=path.join(root,'impostor');
  await fs.mkdir(impostor,{recursive:true});
  await fs.writeFile(path.join(impostor,'manifest.json'),JSON.stringify({name:'ST Download Manager Integration',version:'9.9.9',background:{service_worker:'background.js'}}));
  await fs.writeFile(path.join(impostor,'background.js'),`chrome.runtime.connectNative('com.swaptech.stdownloadmanager');\n`);
  await writeSettings({['i'.repeat(32)]:{path:impostor,state:1}});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:false,profiles:0,setupState:'missing'}]);
  assert.deepEqual(calls,[]);

  // Nothing installed: previous guidance state.
  await writeSettings({});
  assert.deepEqual(summary(await scan()),[{browser:'Chrome',connected:false,profiles:0,setupState:'missing'}]);
});

test('already-installed Firefox add-on auto-matches by ID at any version',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'st-firefox-automatch-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  const profile=path.join(root,'roaming',BROWSERS.Firefox.data,'profile.default');
  await fs.mkdir(profile,{recursive:true});
  await fs.writeFile(path.join(profile,'extensions.json'),JSON.stringify({addons:[{id:FIREFOX_ADDON_ID,version:'0.1.1',active:true,appDisabled:false,defaultLocale:{name:'ST Download Manager Integration'}}]}));
  const calls=[];
  const result=await connectInstalledBrowsers({dataDirectory:path.join(root,'data'),integrationRoot,localAppData:path.join(root,'local'),roamingAppData:path.join(root,'roaming')},{register:async input=>calls.push(input)});
  assert.deepEqual(summary(result),[{browser:'Firefox',connected:true,profiles:1}]);
  assert.deepEqual(calls,[{browser:'Firefox',extensionId:FIREFOX_ADDON_ID}]);
});

async function stProfileFixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'st-shared-manifest-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const integrationRoot=path.join(root,'app'),local=path.join(root,'local'),roaming=path.join(root,'roaming'),dataDirectory=path.join(root,'data');
  await fs.mkdir(path.join(integrationRoot,'extension'),{recursive:true});
  await fs.writeFile(path.join(integrationRoot,'extension','manifest.json'),JSON.stringify({name:'ST Download Manager Integration',version:'0.1.10'}));
  const manifest={name:'ST Download Manager Integration',version:'0.1.9',description:'Send links to ST Download Manager for Windows.',permissions:['nativeMessaging'],background:{service_worker:'background.js'}};
  const writeProfile=async(dir,settings,file='Secure Preferences')=>{
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,file),JSON.stringify({extensions:{settings}}));
  };
  const scan=()=>connectInstalledBrowsers({dataDirectory,integrationRoot,localAppData:local,roamingAppData:roaming},{register:async()=>({manifestPath:'mock'}),includeSetupState:true});
  const chromeManifest=async()=>JSON.parse(await fs.readFile(path.join(dataDirectory,'NativeMessaging','Chrome.json'),'utf8'));
  return {root,integrationRoot,local,roaming,dataDirectory,manifest,writeProfile,scan,chromeManifest};
}

test('Opera folder without the extension does not wipe Chrome allowed_origins (forbidden bug)',async t=>{
  const f=await stProfileFixture(t);
  const chromeId='a'.repeat(32);
  await f.writeProfile(path.join(f.local,BROWSERS.Chrome.data,'Default'),{[chromeId]:{manifest:f.manifest,state:1}});
  // Opera is installed (data folder + Preferences) but has no ST extension.
  await f.writeProfile(path.join(f.roaming,BROWSERS.Opera.data),{},'Preferences');
  const result=await f.scan();
  const chrome=result.find(r=>r.browser==='Chrome');
  assert.equal(chrome.connected,true);
  assert.equal(chrome.extensionId,chromeId);
  assert.equal(chrome.extensionVersion,'0.1.9');
  const host=await f.chromeManifest();
  assert.deepEqual(host.allowed_origins,[`chrome-extension://${chromeId}/`]);
});

test('Chrome and Opera with different extension IDs both stay allow-listed (union)',async t=>{
  const f=await stProfileFixture(t);
  const chromeId='b'.repeat(32),operaId='c'.repeat(32);
  await f.writeProfile(path.join(f.local,BROWSERS.Chrome.data,'Default'),{[chromeId]:{manifest:f.manifest,state:1}});
  await f.writeProfile(path.join(f.roaming,BROWSERS.Opera.data),{[operaId]:{manifest:{...f.manifest,version:'0.1.8'},state:1}},'Preferences');
  const result=await f.scan();
  assert.equal(result.find(r=>r.browser==='Chrome').extensionId,chromeId);
  assert.equal(result.find(r=>r.browser==='Opera').extensionId,operaId);
  const host=await f.chromeManifest();
  assert.deepEqual([...host.allowed_origins].sort(),[`chrome-extension://${chromeId}/`,`chrome-extension://${operaId}/`].sort());
});

test('custom profile folder and truncated profile manifest still auto-match',async t=>{
  const f=await stProfileFixture(t);
  const id='d'.repeat(32);
  // Custom directory name, no entry.path, manifest missing background field.
  const truncated={name:'ST Download Manager Integration',version:'0.1.9',description:'Send links to ST Download Manager for Windows.',permissions:['nativeMessaging']};
  await f.writeProfile(path.join(f.local,BROWSERS.Chrome.data,'My Work Profile'),{[id]:{manifest:truncated,state:1}});
  const result=await f.scan();
  const chrome=result.find(r=>r.browser==='Chrome');
  assert.equal(chrome.connected,true);
  assert.equal(chrome.extensionId,id);
  assert.ok((await f.chromeManifest()).allowed_origins.includes(`chrome-extension://${id}/`));
});

test('only proven removal drops an ID: tombstone and old-name extension',async t=>{
  const f=await stProfileFixture(t);
  const chromeId='e'.repeat(32),staleId='f'.repeat(32);
  await f.writeProfile(path.join(f.local,BROWSERS.Chrome.data,'Default'),{[chromeId]:{manifest:f.manifest,state:1}});
  await f.scan();
  assert.ok((await f.chromeManifest()).allowed_origins.includes(`chrome-extension://${chromeId}/`));
  // Unreadable profile file: inconclusive scan must keep the ID.
  await fs.writeFile(path.join(f.local,BROWSERS.Chrome.data,'Default','Secure Preferences'),'{not json');
  await f.scan();
  assert.ok((await f.chromeManifest()).allowed_origins.includes(`chrome-extension://${chromeId}/`),'unreadable profile must not prune');
  // Tombstone proves uninstall: ID is removed.
  const profile=path.join(f.local,BROWSERS.Chrome.data,'Default');
  await fs.writeFile(path.join(profile,'Secure Preferences'),JSON.stringify({extensions:{settings:{[chromeId]:{}},external_uninstalls:[chromeId]}}));
  const after=await f.scan();
  assert.equal(after.find(r=>r.browser==='Chrome')?.connected,false);
  assert.ok(!(await f.chromeManifest()).allowed_origins.includes(`chrome-extension://${chromeId}/`));
  // Old-name extension positively identified: never allow-listed.
  const awesome={...f.manifest,name:'Awesome Downloader Integration',description:'Send links to Awesome Downloader for Windows.'};
  await f.writeProfile(profile,{[staleId]:{manifest:awesome,state:1}});
  await f.scan();
  assert.ok(!(await f.chromeManifest()).allowed_origins.includes(`chrome-extension://${staleId}/`));
});

test('live install wins over a tombstone for the same ID in a sharing browser',async t=>{
  const {syncAllowedOrigins}=require('../desktop/browser-registration.cjs');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'st-keepwins-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const id='a'.repeat(32), stale='b'.repeat(32);
  const synced=await syncAllowedOrigins({manifestName:'Chrome',dataDirectory:root,integrationRoot:root,
    keepIds:new Set([id]),removeIds:new Set([id,stale])});
  assert.deepEqual(synced.allowedIds,[id]);
});

test('one browser registration failure does not abort the other browsers',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'st-regfail-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const local=path.join(root,'local'),roaming=path.join(root,'roaming'),integrationRoot=path.join(root,'app');
  const extension=path.join(integrationRoot,'extension');
  await fs.mkdir(extension,{recursive:true});
  for(const [browser,id] of [['Chrome','a'.repeat(32)],['Edge','b'.repeat(32)]]){
    const folder=path.join(local,BROWSERS[browser].data,'Default');await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(path.join(folder,'Preferences'),JSON.stringify({extensions:{settings:{[id]:{path:extension}}}}));
  }
  const profile=path.join(roaming,BROWSERS.Firefox.data,'profile.default');
  await fs.mkdir(profile,{recursive:true});
  await fs.writeFile(path.join(profile,'extensions.json'),JSON.stringify({addons:[{id:FIREFOX_ADDON_ID,active:true,appDisabled:false}]}));
  const result=await connectInstalledBrowsers(
    {dataDirectory:path.join(root,'data'),integrationRoot,localAppData:local,roamingAppData:roaming},
    {register:async input=>{ if(input.browser==='Chrome')throw new Error('locked'); return {manifestPath:'unused'}; }});
  assert.deepEqual(result.map(value=>value.browser),['Chrome','Edge','Firefox']);
  assert.equal(result.errors.length,1);
  assert.equal(result.errors[0].browser,'Chrome');
});
