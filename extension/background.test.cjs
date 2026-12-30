const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
function harness({initialData={},webRequest={},nativeFormats,extensionVersion='0.1.9',desktopVersion,nativeError,cancelError}={}) {
  const events={},specs={},nativeRequests=[],downloadCalls=[],badgeCalls=[],reloadCalls=[];
  const clock={now:Date.now()};
  const event=name=>({addListener(fn,filter,spec){events[name]=fn;specs[name]=spec;}});
  const data=structuredClone(initialData),downloads=new Map();
  const storage={async get(key){if(Array.isArray(key))return structuredClone(Object.fromEntries(key.map(k=>[k,data[k]])));return structuredClone({[key]:data[key]});},async set(value){Object.assign(data,structuredClone(value));},async remove(key){delete data[key];}};
  const browser={runtime:{id:'extension-id',getManifest:()=>({version:extensionVersion}),onMessage:event('message'),onInstalled:event('installed'),onStartup:event('startup'),reload(){reloadCalls.push(true);},async sendNativeMessage(host,payload){nativeRequests.push(structuredClone(payload));if(nativeError)return {ok:false,error:nativeError};if(payload.action==='formats'&&nativeFormats!==undefined)return structuredClone(nativeFormats);return desktopVersion?{ok:true,desktopVersion}:{ok:true};}},storage:{session:storage,local:storage},webRequest:{...webRequest,onHeadersReceived:event('response'),onBeforeRequest:event('beforeRequest'),onBeforeSendHeaders:event('requestHeaders')},tabs:{onRemoved:event('removed'),onUpdated:event('updated')},contextMenus:{onClicked:event('context'),async removeAll(){},create(){}},downloads:{onCreated:event('download')},action:{async setBadgeText(opts){badgeCalls.push(opts);}}};
  Object.assign(browser.downloads,{
    async pause(id){downloadCalls.push(['pause',id]);downloads.get(id).state='paused';},
    async resume(id){downloadCalls.push(['resume',id]);downloads.get(id).state='in_progress';},
    async cancel(id){downloadCalls.push(['cancel',id]);if(cancelError)throw new Error(cancelError);downloads.delete(id);}
  });
  browser.tabs.sendMessage=async()=>({ok:true});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'background.js'),'utf8'),{browser,URL,URLSearchParams,Uint8Array,setTimeout,setInterval:()=>0,Date:{now:()=>clock.now},btoa:value=>Buffer.from(value,'binary').toString('base64'),youtubeMedia:require('./youtube-media.js')});
  return {events,specs,data,clock,nativeRequests,downloadCalls,badgeCalls,reloadCalls,createDownload(item){const value={state:'in_progress',tabId:-1,filename:'',referrer:'',...item};downloads.set(value.id,value);return structuredClone(value);},download:id=>downloads.get(id),request(message,sender){return new Promise(resolve=>{const accepted=events.message(message,sender,resolve);if(accepted!==true)resolve(undefined);});}};
}
test('video selection forwards explicit one-click download intent and the extension version',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:3}};
  await h.request({action:'download',item:{url:'https://example.com/video.mp4',startNow:true}},sender);
  assert.equal(h.nativeRequests[0].startNow,true);
  assert.equal(h.nativeRequests[0].extensionVersion,'0.1.9');
  await h.request({action:'download',item:{url:'https://example.com/video.mp4'}},sender);
  assert.equal(h.nativeRequests[1].startNow,false);
});
test('YouTube menu uses captured player formats without a desktop discovery request',async()=>{
 const h=harness(),sender={id:'extension-id',tab:{id:7,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}};
 const base='https://r1.googlevideo.com/videoplayback?id=asset&expire=9999999999&itag=';
 await h.request({action:'playerResponse',data:{videoId:'wLdZWyLOJCI',title:'Captured',formats:[{itag:137,url:base+137,mimeType:'video/mp4',height:1080},{itag:140,url:base+140,mimeType:'audio/mp4'}]}},sender);
 const result=await h.request({action:'listForFrame'},sender);
 assert.equal(result.items[0].audioUrl,base+140);assert.equal(h.nativeRequests.length,0);
 await h.request({action:'download',item:{...result.items[0],startNow:true}},sender);
 assert.equal(h.nativeRequests[0].url,base+137);assert.equal(h.nativeRequests[0].audioUrl,base+140);
 const other=await h.request({action:'listForFrame'},{...sender,tab:{...sender.tab,url:'https://www.youtube.com/watch?v=abcdefghijk'}});
 assert.equal(other.items.length,0);
});
test('captured SABR request context is handed to the desktop with the selected tracks',async()=>{
 const h=harness(),sender={id:'extension-id',tab:{id:8,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}};
 const stream='https://r1.googlevideo.com/videoplayback?id=asset&sabr=1&expire=9999999999';
 await h.request({action:'playerResponse',data:{videoId:'wLdZWyLOJCI',title:'Captured',sabr:true,sabrUrl:stream,ustreamerConfig:'AQID',clientName:1,clientVersion:'2.20261022.00.00',formats:[
  {itag:137,mimeType:'video/mp4; codecs="avc1"',height:1080,qualityLabel:'1080p',bitrate:3000000,lastModified:'1',approxDurationMs:'10000'},
  {itag:140,mimeType:'audio/mp4; codecs="mp4a.40.2"',audioQuality:'AUDIO_QUALITY_MEDIUM',bitrate:128000,lastModified:'1',approxDurationMs:'10000'}
 ]}},sender);
 h.events.beforeRequest({requestId:'success',tabId:8,url:stream,requestBody:{raw:[{bytes:Uint8Array.from([1,2,3]).buffer}]}});
 h.events.response({requestId:'success',tabId:8,url:stream,statusCode:200,type:'xmlhttprequest',responseHeaders:[{name:'Content-Type',value:'application/vnd.yt-ump'}]});
 // A later in-flight or rejected request must not replace the successful body.
 h.events.beforeRequest({requestId:'pending',tabId:8,url:stream+'&seq=2',requestBody:{raw:[{bytes:Uint8Array.from([4,5,6]).buffer}]}});
 const item=(await h.request({action:'listForFrame'},sender)).items.find(value=>value.quality==='1080p');assert.ok(item);
 await h.request({action:'download',item:{...item,startNow:true}},sender);
 assert.equal(h.nativeRequests[0].sabr.videoItag,137);assert.equal(h.nativeRequests[0].sabr.audioItag,140);assert.equal(h.nativeRequests[0].sabr.requestBody,'AQID');
 assert.deepEqual(h.nativeRequests[0].sabr.formats.map(value=>value.itag),[137,140]);
 assert.ok(Buffer.byteLength(JSON.stringify(h.nativeRequests[0]))<1048576);
 assert.equal(h.nativeRequests[0].sabr.serverAbrStreamingUrl,stream);
 h.events.response({requestId:'pending',tabId:8,url:stream+'&seq=2',statusCode:403});
 await h.request({action:'download',item:{...item,startNow:true}},sender);
 assert.equal(h.nativeRequests[1].sabr.requestBody,'AQID');
 h.events.updated(8,{status:'loading'});
 const rejected=await h.request({action:'download',item:{...item,startNow:true}},sender);
 assert.equal(rejected.ok,false);assert.equal(h.nativeRequests.length,2);
});
test('large YouTube format catalogs stay below the native messaging limit',async()=>{
 const h=harness(),sender={id:'extension-id',tab:{id:18,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}};
 const stream='https://r1.googlevideo.com/videoplayback?id=asset&sabr=1&expire=9999999999';
 const formats=Array.from({length:148},(_,index)=>({itag:2000+index,mimeType:'video/mp4; codecs="avc1"',height:144,qualityLabel:'144p',bitrate:100000,lastModified:'1',approxDurationMs:'10000',sourceUrl:'https://example.com/'+('x'.repeat(12000))+index}));
 formats.push({itag:137,mimeType:'video/mp4; codecs="avc1"',height:1080,qualityLabel:'1080p',bitrate:3000000,lastModified:'1',approxDurationMs:'10000'},{itag:140,mimeType:'audio/mp4; codecs="mp4a.40.2"',audioQuality:'AUDIO_QUALITY_MEDIUM',bitrate:128000,lastModified:'1',approxDurationMs:'10000'});
 await h.request({action:'playerResponse',data:{videoId:'wLdZWyLOJCI',title:'Captured',sabr:true,ustreamerConfig:'AQID',clientName:1,clientVersion:'2.20261022.00.00',formats}},sender);
 h.events.beforeRequest({requestId:'large',tabId:18,url:stream,requestBody:{raw:[{bytes:new Uint8Array(200000).buffer}]}});
 h.events.response({requestId:'large',tabId:18,url:stream,statusCode:200,type:'xmlhttprequest',responseHeaders:[]});
 const item=(await h.request({action:'listForFrame'},sender)).items.find(value=>value.quality==='1080p');
 await h.request({action:'download',item:{...item,startNow:true}},sender);
 assert.deepEqual(h.nativeRequests[0].sabr.formats.map(value=>value.itag),[137,140]);
 assert.ok(Buffer.byteLength(JSON.stringify(h.nativeRequests[0]))<1048576);
});
test('captured YouTube session survives a service worker restart',async()=>{
 const sender={id:'extension-id',tab:{id:28,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}},stream='https://r1.googlevideo.com/videoplayback?id=asset&sabr=1&expire=9999999999';
 const player={videoId:'wLdZWyLOJCI',title:'Captured',sabr:true,ustreamerConfig:'AQID',clientName:1,clientVersion:'2.20261022.00.00',formats:[{itag:137,mimeType:'video/mp4; codecs="avc1"',height:1080,qualityLabel:'1080p',bitrate:3000000,lastModified:'1',approxDurationMs:'10000'},{itag:140,mimeType:'audio/mp4; codecs="mp4a.40.2"',audioQuality:'AUDIO_QUALITY_MEDIUM',bitrate:128000,lastModified:'1',approxDurationMs:'10000'}]};
 const first=harness();await first.request({action:'playerResponse',data:player},sender);
 first.events.beforeRequest({requestId:'persist',tabId:28,url:stream,requestBody:{raw:[{bytes:Uint8Array.from([1,2,3]).buffer}]}});
 first.events.response({requestId:'persist',tabId:28,url:stream,statusCode:200,type:'xmlhttprequest',responseHeaders:[]});
 await new Promise(resolve=>setImmediate(resolve));
 const restarted=harness({initialData:first.data});await restarted.request({action:'playerResponse',data:player},sender);
 const item=(await restarted.request({action:'listForFrame'},sender)).items.find(value=>value.quality==='1080p');assert.ok(item);
 await restarted.request({action:'download',item:{...item,startNow:true}},sender);
 assert.equal(restarted.nativeRequests[0].sabr.requestBody,'AQID');
});
test('SABR choices are hidden until the browser captures a usable session',async()=>{
 const h=harness(),sender={id:'extension-id',tab:{id:29,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}};
 await h.request({action:'playerResponse',data:{videoId:'wLdZWyLOJCI',title:'Captured',sabr:true,sabrUrl:'https://r1.googlevideo.com/videoplayback?id=asset&sabr=1&expire=9999999999',ustreamerConfig:'AQID',clientName:1,clientVersion:'2.20261022.00.00',formats:[{itag:137,mimeType:'video/mp4',height:1080,qualityLabel:'1080p',bitrate:3000000},{itag:140,mimeType:'audio/mp4',bitrate:128000}]}},sender);
 const result=await h.request({action:'listForFrame'},sender);assert.equal(result.items.length,0);assert.match(result.notice,/captured/i);
});
test('fresh installs catch browser downloads by default',async()=>{
 const h=harness();
 await h.events.installed();
 assert.equal(h.data.interceptDownloads,true);
});
test('legacy auto-written intercept false migrates to on',async()=>{
 // Older builds wrote false on install without the user choosing it.
 const h=harness({initialData:{interceptDownloads:false}});
 await h.events.installed();
 assert.equal(h.data.interceptDownloads,true);
 // Even before migration storage settles, a download is still caught.
 const item=h.createDownload({id:11,url:'https://example.com/movie.mkv',filename:'C:\\Downloads\\movie.mkv'});
 await h.events.download(item);
 assert.equal(h.nativeRequests.filter(r=>r.action==='download').length,1);
 assert.deepEqual(h.downloadCalls,[['pause',11],['cancel',11]]);
});
test('explicit user opt-out stays off and downloads stay in the browser',async()=>{
 const h=harness({initialData:{interceptDownloads:false,interceptDownloadsUserSet:true}});
 await h.events.installed();
 assert.equal(h.data.interceptDownloads,false);
 const item=h.createDownload({id:12,url:'https://example.com/movie.mkv'});
 await h.events.download(item);
 assert.equal(h.nativeRequests.filter(r=>r.action==='download').length,0);
 assert.deepEqual(h.downloadCalls,[]);
 assert.ok(h.download(12));
});
test('intercepted large download hands off finalUrl, filename and referrer, then cancels',async()=>{
 const h=harness();
 const item=h.createDownload({id:13,tabId:-1,url:'https://example.com/get?id=1',finalUrl:'https://cdn.example.com/Bouma.2026.1080p.mkv?token=x',filename:'C:\\Users\\me\\Downloads\\Bouma.2026.1080p.mkv',referrer:'https://example.com/movie-page'});
 await h.events.download(item);
 assert.equal(h.nativeRequests.length,1);
 assert.equal(h.nativeRequests[0].url,'https://cdn.example.com/Bouma.2026.1080p.mkv?token=x');
 assert.equal(h.nativeRequests[0].filename,'Bouma.2026.1080p.mkv');
 assert.equal(h.nativeRequests[0].referer,'https://example.com/movie-page');
 assert.deepEqual(h.downloadCalls,[['pause',13],['cancel',13]]);
 assert.equal(h.download(13),undefined);
});
test('desktop rejection resumes the browser download instead of canceling',async()=>{
 const h=harness({nativeError:'Desktop rejected download.'});
 const item=h.createDownload({id:14,url:'https://example.com/movie.mkv',filename:'C:\\Downloads\\movie.mkv'});
 await h.events.download(item);
 assert.equal(h.nativeRequests.length,1);
 assert.deepEqual(h.downloadCalls,[['pause',14],['resume',14]]);
 assert.ok(h.download(14));
 assert.match(h.data.lastError,/Browser download was kept/);
});
test('0.1.8 extension auto-updates to 0.1.9 and intercept turns on',async()=>{
 const old=harness({extensionVersion:'0.1.8',desktopVersion:'0.1.9',initialData:{interceptDownloads:false}});
 await old.events.startup();
 await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(old.reloadCalls.length,1);
 // After reload the new files run with the same storage: migration applies.
 const updated=harness({extensionVersion:'0.1.9',desktopVersion:'0.1.9',initialData:old.data});
 await updated.events.installed();
 assert.equal(updated.data.interceptDownloads,true);
 const item=updated.createDownload({id:15,url:'https://example.com/movie.mkv',filename:'C:\\Downloads\\movie.mkv'});
 await updated.events.download(item);
 assert.equal(updated.nativeRequests.at(-1).extensionVersion,'0.1.9');
 assert.deepEqual(updated.downloadCalls,[['pause',15],['cancel',15]]);
});
test('duplicate browser downloads share one native handoff',async()=>{
 const h=harness();h.data.interceptDownloads=true;
 const first=h.createDownload({id:1,url:'https://example.com/file.bin',filename:'C:\\Downloads\\file.bin'}),second=h.createDownload({id:2,url:first.url,filename:first.filename});
 await Promise.all([h.events.download(first),h.events.download(second)]);
 assert.equal(h.nativeRequests.length,1);assert.equal(h.download(1),undefined);assert.equal(h.download(2),undefined);
 assert.deepEqual(h.downloadCalls.filter(([name])=>name==='pause').length,2);assert.deepEqual(h.downloadCalls.filter(([name])=>name==='cancel').length,2);
});
test('identical URLs from different tabs do not share a credential-bearing handoff',async()=>{
 const h=harness();h.data.interceptDownloads=true;
 const url='https://example.com/file.bin';
 for(const tabId of [3,4])h.events.requestHeaders({tabId,url,requestHeaders:[{name:'Cookie',value:'session='+tabId}]});
 await Promise.all([3,4].map(tabId=>h.events.download(h.createDownload({id:tabId,tabId,url}))));
 assert.equal(h.nativeRequests.length,2);
 assert.deepEqual(h.nativeRequests.map(r=>r.requestHeaders.cookie).sort(),['session=3','session=4']);
});

test('observing a video-only leaf never erases its master audio pairing',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:3}};
  const url='https://example.com/video.m3u8';
  await h.request({action:'remember',items:[{url,format:'HLS',quality:'720p',audioUrl:'https://example.com/audio.m3u8',masterUrl:'https://example.com/master.m3u8',codecs:'avc1,mp4a'}]},sender);
  await h.request({action:'remember',items:[{url,format:'HLS'}]},sender);
  const item=(await h.request({action:'listForFrame'},sender)).items[0];
  assert.equal(item.audioUrl,'https://example.com/audio.m3u8');
  assert.equal(item.masterUrl,'https://example.com/master.m3u8');
});
test('frame list is restricted to its sender tab and excludes non-media links',async()=>{
  const h=harness();
  await h.request({action:'remember',items:[{url:'https://example.com/a.mp4'},{url:'https://example.com/page'},{url:'https://example.com/a.mpd'}]},{id:'extension-id',tab:{id:3}});
  await h.request({action:'remember',items:[{url:'https://private.example/other.mp4'}]},{id:'extension-id',tab:{id:4}});
  const result=await h.request({action:'listForFrame',tabId:4},{id:'extension-id',tab:{id:3}});
  assert.equal(result.items.length,2); assert.equal(result.items[0].url,'https://example.com/a.mp4'); assert.equal(result.items[1].unsupported,true);
  assert.equal(await h.request({action:'listForFrame'},{id:'foreign',tab:{id:3}}),undefined);
  assert.equal((await h.request({action:'listForFrame'},{id:'extension-id'})).ok,false);
});

test('request credentials stay out of storage and cannot cross tab or URL boundaries',async()=>{
  const h=harness(),url='https://example.com/video.mp4';
  h.events.requestHeaders({tabId:3,url,requestHeaders:[{name:'Cookie',value:'session=test-only'}]});
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:3}});
  assert.equal(h.nativeRequests[0].requestHeaders.cookie,'session=test-only');
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:4}});
  assert.equal(h.nativeRequests[1].requestHeaders,undefined);
  assert.equal(JSON.stringify(h.data).includes('session=test-only'),false);
  h.events.updated(3,{status:'loading'});
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:3}});
  assert.equal(h.nativeRequests[2].requestHeaders,undefined);
});
test('Chromium is asked for extraHeaders so the captured cookie reaches the desktop',async()=>{
  // Like Chromium: `browser` is defined, and Cookie is only visible when extraHeaders was requested.
  const h=harness({webRequest:{OnBeforeSendHeadersOptions:{EXTRA_HEADERS:'extraHeaders'}}}),url='https://example.com/private.mp4';
  const visible=h.specs.requestHeaders.includes('extraHeaders')?[{name:'Cookie',value:'session=test-only'}]:[];
  h.events.requestHeaders({tabId:3,url,requestHeaders:[{name:'User-Agent',value:'Test'},...visible]});
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:3}});
  assert.equal(h.nativeRequests[0].requestHeaders.cookie,'session=test-only');
  assert.deepEqual([...harness().specs.requestHeaders],['requestHeaders']);
});

test('individual HLS media fragments are not listed as complete videos',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:3}};
  await h.request({action:'remember',items:['a.m4s','a.ts','init.mp4','movie.mp4'].map(name=>({url:'https://example.com/'+name}))},sender);
  const result=await h.request({action:'listForFrame'},sender);
  assert.equal(result.items.length,1);assert.equal(result.items[0].url,'https://example.com/movie.mp4');
});
test('media cache is bounded, deduplicated, and cleared on navigation',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:9}};
  const items=Array.from({length:120},(_,i)=>({url:`https://example.com/${i}.mp4`}));
  await h.request({action:'remember',items:items.slice(0,80)},sender);
  await h.request({action:'remember',items:items.slice(60)},sender);
  let result=await h.request({action:'listForFrame'},sender);
  assert.equal(result.items.length,100); assert.equal(new Set(result.items.map(i=>i.url)).size,100);
  h.events.updated(9,{status:'loading'});
  result=await h.request({action:'listForFrame'},sender); assert.equal(result.items.length,0);
});

test('headers for non-media URLs are not retained for downloads',async()=>{
  const h=harness(),url='https://example.com/page.html';
  h.events.requestHeaders({tabId:3,url,requestHeaders:[{name:'Cookie',value:'session=private'},{name:'Authorization',value:'Bearer secret'}]});
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:3}});
  assert.equal(h.nativeRequests[0].requestHeaders,undefined);
});

test('retained authorization expires after a minute and the whole entry after five',async()=>{
  const h=harness(),url='https://example.com/video.mp4';
  h.events.requestHeaders({tabId:3,url,requestHeaders:[{name:'Cookie',value:'session=test-only'},{name:'Authorization',value:'Bearer secret'}]});
  h.clock.now+=61000;
  // Any later request triggers the expiry sweep.
  h.events.requestHeaders({tabId:3,url:'https://example.com/other.mp4',requestHeaders:[{name:'Cookie',value:'x=1'}]});
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:3}});
  assert.equal(h.nativeRequests[0].requestHeaders.cookie,'session=test-only');
  assert.equal(h.nativeRequests[0].requestHeaders.authorization,undefined);
  h.clock.now+=5*60*1000;
  await h.request({action:'download',item:{url}},{id:'extension-id',tab:{id:3}});
  assert.equal(h.nativeRequests[1].requestHeaders,undefined);
});

test('an expired stored SABR capture is ignored',async()=>{
  const stream='https://r1.googlevideo.com/videoplayback?id=asset&sabr=1&expire=9999999999';
  const player={videoId:'wLdZWyLOJCI',title:'Captured',sabr:true,sabrUrl:stream,ustreamerConfig:'AQID',clientName:1,clientVersion:'2.20261022.00.00',formats:[
    {itag:137,mimeType:'video/mp4; codecs="avc1"',height:1080,qualityLabel:'1080p',bitrate:3000000,lastModified:'1',approxDurationMs:'10000'},
    {itag:140,mimeType:'audio/mp4; codecs="mp4a.40.2"',audioQuality:'AUDIO_QUALITY_MEDIUM',bitrate:128000,lastModified:'1',approxDurationMs:'10000'}]};
  const h=harness({initialData:{sabrByTab:{8:{url:stream,requestBody:'AQID',capturedAt:Date.now()-16*60*1000}}}});
  const sender={id:'extension-id',tab:{id:8,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}};
  await h.request({action:'playerResponse',data:player},sender);
  const result=await h.request({action:'listForFrame'},sender);
  assert.equal(result.items.length,0);assert.match(result.notice,/captured/i);
});

test('frame list shows only the clicked video, not the whole tab',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:3}};
  await h.request({action:'remember',items:[{url:'https://example.com/a.mp4'},{url:'https://example.com/b.mp4'}]},sender);
  const result=await h.request({action:'listForFrame',urls:['https://example.com/b.mp4'],url:'https://example.com/b.mp4'},sender);
  assert.equal(result.items.length,1);assert.equal(result.items[0].url,'https://example.com/b.mp4');
});

test('popup YouTube list shows labelled SABR choices, not raw stream URLs',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:7,url:'https://www.youtube.com/watch?v=wLdZWyLOJCI'}};
  const stream='https://r1.googlevideo.com/videoplayback?id=asset&sabr=1&expire=9999999999';
  await h.request({action:'playerResponse',data:{videoId:'wLdZWyLOJCI',title:'Captured',sabr:true,sabrUrl:stream,ustreamerConfig:'AQID',clientName:1,clientVersion:'2.20261022.00.00',formats:[
    {itag:137,mimeType:'video/mp4; codecs="avc1"',height:1080,qualityLabel:'1080p',bitrate:3000000,lastModified:'1',approxDurationMs:'10000'},
    {itag:140,mimeType:'audio/mp4; codecs="mp4a.40.2"',audioQuality:'AUDIO_QUALITY_MEDIUM',bitrate:128000,lastModified:'1',approxDurationMs:'10000'}]}},sender);
  h.events.beforeRequest({requestId:'popup-sabr',tabId:7,url:stream,requestBody:{raw:[{bytes:Uint8Array.from([1,2,3]).buffer}]}});
  h.events.response({requestId:'popup-sabr',tabId:7,url:stream,statusCode:200,type:'xmlhttprequest',responseHeaders:[{name:'Content-Type',value:'application/vnd.yt-ump'}]});
  const result=await h.request({action:'listForTab',tabId:7,tabUrl:'https://www.youtube.com/watch?v=wLdZWyLOJCI'},{id:'extension-id'});
  const item=result.items.find(value=>value.quality==='1080p');assert.ok(item);
  assert.deepEqual(item.sabrSelection,{videoItag:137,audioItag:140});
});

test('popup YouTube list falls back to the desktop formats list when nothing was captured',async()=>{
  const h=harness({nativeFormats:{ok:true,items:[{url:'https://www.youtube.com/watch?v=wLdZWyLOJCI',youtubeFormat:'137+140',format:'MP4',quality:'1080p',audioState:'Video + audio',title:'Desktop formats',outputFormat:'mp4'}]}});
  const result=await h.request({action:'listForTab',tabId:9,tabUrl:'https://www.youtube.com/watch?v=wLdZWyLOJCI'},{id:'extension-id'});
  assert.equal(result.items.length,1);assert.equal(result.items[0].quality,'1080p');assert.equal(result.items[0].youtubeFormat,'137+140');
  assert.equal(h.nativeRequests[0].action,'ping'); // proactive desktop-version check on popup list
  assert.equal(h.nativeRequests[1].action,'formats');assert.equal(h.nativeRequests[1].extensionVersion,'0.1.9');
});

test('an invalid separate audio URL warns instead of silently dropping audio',async()=>{
  const h=harness(),sender={id:'extension-id',tab:{id:3}};
  await h.request({action:'remember',items:[{url:'https://example.com/video.mp4',audioUrl:'not a url'}]},sender);
  const item=(await h.request({action:'listForFrame'},sender)).items[0];
  assert.equal(item.audioUrl,undefined);assert.match(item.audioWarning,/invalid/i);
});

test('navigation clears the download badge',async()=>{
  const h=harness();
  await h.events.context({menuItemId:'st-download-link',linkUrl:'https://example.com/video.mp4'},{id:3});
  assert.equal(h.badgeCalls.at(-1).tabId,3);assert.equal(h.badgeCalls.at(-1).text,'OK');
  h.events.updated(3,{status:'loading'});
  assert.equal(h.badgeCalls.at(-1).tabId,3);assert.equal(h.badgeCalls.at(-1).text,'');
});

test('older installed extension reloads itself once when the desktop is newer',async()=>{
  const h=harness({extensionVersion:'0.1.8',desktopVersion:'0.1.9'});
  await h.events.startup();
  // checkDesktopVersion is fire-and-forget from the event; let it settle.
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(h.nativeRequests[0].action,'ping');
  assert.equal(h.reloadCalls.length,1);
  assert.equal(h.data.extensionReloadAttemptedFor,'0.1.9');
  // Files did not change (still 0.1.8): never reload-loop for the same desktop.
  await h.events.startup();
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(h.reloadCalls.length,1);
});

test('same-version extension does not reload',async()=>{
  const h=harness({extensionVersion:'0.1.9',desktopVersion:'0.1.9',initialData:{extensionReloadAttemptedFor:'0.1.9'}});
  await h.events.startup();
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(h.reloadCalls.length,0);
  assert.equal(h.data.extensionReloadAttemptedFor,undefined);
});

test('a download response from a newer desktop also triggers the one-time reload',async()=>{
  const h=harness({extensionVersion:'0.1.8',desktopVersion:'0.1.9'});
  await h.request({action:'download',item:{url:'https://example.com/video.mp4'}},{id:'extension-id',tab:{id:3}});
  // Reload is deferred so a browser-download cancel can finish first.
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(h.reloadCalls.length,0);
  await new Promise(resolve=>setTimeout(resolve,1600));
  assert.equal(h.reloadCalls.length,1);
});

test('incognito and .crx downloads are never intercepted',async()=>{
  const h=harness();
  await h.events.download(h.createDownload({id:41,url:'https://example.com/secret.zip',incognito:true}));
  await h.events.download(h.createDownload({id:42,url:'https://example.com/ext.crx'}));
  assert.equal(h.nativeRequests.length,0);
  assert.deepEqual(h.downloadCalls,[]);
});

test('same URL with different filenames hands off twice',async()=>{
  const h=harness();
  const a=h.createDownload({id:51,url:'https://example.com/report',filename:'C:\\Downloads\\report-2025.pdf',tabId:3});
  const b=h.createDownload({id:52,url:'https://example.com/report',filename:'C:\\Downloads\\report-2026.pdf',tabId:3});
  await Promise.all([h.events.download(a),h.events.download(b)]);
  assert.equal(h.nativeRequests.filter(r=>r.action==='download').length,2);
  assert.deepEqual(h.nativeRequests.map(r=>r.filename).sort(),['report-2025.pdf','report-2026.pdf']);
});

test('cancel failure after desktop acceptance resumes instead of stranding paused',async()=>{
  const h=harness({cancelError:'cancel failed'});
  await h.events.download(h.createDownload({id:61,url:'https://example.com/file.zip'}));
  assert.deepEqual(h.downloadCalls,[['pause',61],['cancel',61],['cancel',61],['resume',61]]);
  assert.equal(h.download(61).state,'in_progress');
});
test('drive download forwards captured sign-in headers when finalUrl differs',async()=>{
 const h=harness();
 const requested='https://drive.usercontent.google.com/download?id=1dfvZFyZ3W8-2tUkSH4Vuak2erJEta2RE&export=download&authuser=0';
 h.events.requestHeaders({tabId:21,url:requested,requestHeaders:[{name:'Cookie',value:'session=drive-ok'},{name:'Referer',value:'https://drive.google.com/'}]});
 const item=h.createDownload({id:21,tabId:21,url:requested,finalUrl:'https://doc-0g-7s-docs.googleusercontent.com/docs/securesc/token/download',filename:'C:\\Downloads\\RexPlayer-Setup.7z.001',referrer:'https://drive.google.com/'});
 await h.events.download(item);
 assert.equal(h.nativeRequests.length,1);
 assert.equal(h.nativeRequests[0].requestHeaders.cookie,'session=drive-ok');
 assert.deepEqual(h.downloadCalls,[['pause',21],['cancel',21]]);
});
