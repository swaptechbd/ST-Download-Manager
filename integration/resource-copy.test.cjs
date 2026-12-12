const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { copyIfChanged } = require('../desktop/resource-copy.cjs');
test('cold start does not overwrite an identical running connector', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'connector-copy-'));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const source=path.join(root,'source.exe'), target=path.join(root,'target.exe');
  await fs.writeFile(source,'connector-v1');
  assert.equal(await copyIfChanged(source,target),true);
  await fs.writeFile(target,'connector-v1');
  assert.equal(await copyIfChanged(source,target),false);
  await fs.writeFile(source,'connector-v2');
  assert.equal(await copyIfChanged(source,target),true);
  assert.equal(await copyIfChanged(root,path.join(root,'new')),true);
});

test('extension folder is updated in place to the new desktop version',async t=>{
  const { updateExtensionFolder }=require('../desktop/resource-copy.cjs');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'extension-update-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const shipped=path.join(root,'shipped'),installed=path.join(root,'BrowserIntegration','extension');
  await fs.mkdir(shipped,{recursive:true}); await fs.mkdir(installed,{recursive:true});
  await fs.writeFile(path.join(installed,'manifest.json'),JSON.stringify({name:'ST Download Manager Integration',version:'0.1.7'}));
  await fs.writeFile(path.join(installed,'background.js'),'old');
  await fs.writeFile(path.join(shipped,'manifest.json'),JSON.stringify({name:'ST Download Manager Integration',version:'0.1.8'}));
  await fs.writeFile(path.join(shipped,'background.js'),'new');
  await updateExtensionFolder(shipped,installed);
  assert.equal(JSON.parse(await fs.readFile(path.join(installed,'manifest.json'),'utf8')).version,'0.1.8');
  assert.equal(await fs.readFile(path.join(installed,'background.js'),'utf8'),'new');
});
