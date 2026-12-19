const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Transform } = require('node:stream');
const MAX_MESSAGE = 1024 * 1024;

class MessageDecoder extends Transform {
  constructor() { super({readableObjectMode:true}); this.pending = Buffer.alloc(0); }
  _transform(chunk, encoding, done) {
    try {
      this.pending = Buffer.concat([this.pending, chunk]);
      while (this.pending.length >= 4) {
        const length = this.pending.readUInt32LE(0);
        if (!length || length > MAX_MESSAGE) throw new Error('Native message size is invalid.');
        if (this.pending.length < length + 4) break;
        const message = JSON.parse(this.pending.subarray(4, length + 4).toString('utf8'));
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Native message must be an object.');
        this.pending = this.pending.subarray(length + 4);
        this.push(message);
      }
      done();
    } catch (error) { done(error); }
  }
  _flush(done) { done(this.pending.length ? new Error('Truncated native message.') : undefined); }
}
function encodeMessage(value) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > MAX_MESSAGE) throw new Error('Response is too large.');
  const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
function validateUrl(value) {
  if (typeof value !== 'string' || value.length > 16384) throw new Error('Invalid download URL.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP(S) URLs without embedded credentials are supported.');
  return url.href;
}
function boundedInteger(value, max = Number.MAX_SAFE_INTEGER) {
  const number=Number(value);
  if(!Number.isSafeInteger(number)||number<0||number>max)throw new Error('Invalid SABR number.');
  return number;
}
function boundedText(value,max,pattern) {
  if(typeof value!=='string'||value.length>max||pattern&&!pattern.test(value))throw new Error('Invalid SABR text.');
  return value;
}
function sanitizeSabr(value,downloadUrl) {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid SABR session.');
  const serverAbrStreamingUrl=validateUrl(value.serverAbrStreamingUrl);
  const stream=new URL(serverAbrStreamingUrl);
  if(stream.href!==downloadUrl||!(stream.hostname==='googlevideo.com'||stream.hostname.endsWith('.googlevideo.com'))||stream.pathname!=='/videoplayback'||stream.searchParams.get('sabr')!=='1')throw new Error('Invalid SABR stream URL.');
  const videoId=boundedText(value.videoId,11,/^[\w-]{11}$/);
  const videoPlaybackUstreamerConfig=boundedText(value.videoPlaybackUstreamerConfig,131072,/^[A-Za-z0-9_+\/=.-]+$/);
  const rawFormats=value.formats;
  if(!Array.isArray(rawFormats)||!rawFormats.length||rawFormats.length>150)throw new Error('Invalid SABR formats.');
  const formats=rawFormats.map(raw=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('Invalid SABR format.');
    const format={itag:boundedInteger(raw.itag,99999),mimeType:boundedText(raw.mimeType,200,/^(?:audio|video)\/(?:mp4|webm)(?:;[^\r\n\0]*)?$/i),bitrate:boundedInteger(raw.bitrate||0)};
    for(const key of ['width','height','fps','averageBitrate','audioChannels'])if(raw[key]!==undefined)format[key]=boundedInteger(raw[key],1000000000);
    for(const [key,max,pattern] of [['lastModified',32,/^\d*$/],['contentLength',32,/^\d*$/],['approxDurationMs',32,/^\d*$/],['xtags',2048,/^[^\r\n\0]*$/],['audioQuality',80,/^[\w.-]*$/],['quality',80,/^[\w .-]*$/],['qualityLabel',80,/^[\w .-]*$/]])if(raw[key]!==undefined)format[key]=boundedText(String(raw[key]),max,pattern);
    if(raw.targetDurationSec!==undefined){const n=Number(raw.targetDurationSec);if(!Number.isFinite(n)||n<0||n>86400)throw new Error('Invalid SABR duration.');format.targetDurationSec=n;}
    if(raw.audioTrack){format.audioTrack={id:boundedText(String(raw.audioTrack.id||''),100,/^[^\r\n\0]*$/),audioIsDefault:raw.audioTrack.audioIsDefault===true};}
    if(raw.colorInfo?.transferCharacteristics)format.colorInfo={transferCharacteristics:boundedText(String(raw.colorInfo.transferCharacteristics),80,/^[\w .-]+$/)};
    format.isDrc=raw.isDrc===true;format.isVb=raw.isVb===true;
    return format;
  });
  const audioItag=boundedInteger(value.audioItag,99999), videoItag=value.videoItag===undefined?undefined:boundedInteger(value.videoItag,99999);
  if(!formats.some(f=>f.itag===audioItag&&/^audio\/mp4/i.test(f.mimeType))||videoItag!==undefined&&!formats.some(f=>f.itag===videoItag&&/^video\/mp4/i.test(f.mimeType)))throw new Error('Selected SABR format is unavailable.');
  const client=value.clientInfo||{};
  const clientInfo={clientName:boundedInteger(client.clientName||1,10000),clientVersion:boundedText(String(client.clientVersion||''),80,/^[\w.-]*$/)};
  let requestBody;
  if(value.requestBody!==undefined){
    requestBody=boundedText(value.requestBody,350000,/^[A-Za-z0-9+/]*={0,2}$/);
    const decoded=Buffer.from(requestBody,'base64');
    if(!decoded.length||decoded.length>262144||decoded.toString('base64').replace(/=+$/,'')!==requestBody.replace(/=+$/,''))throw new Error('Invalid SABR request body.');
  }
  return {videoId,serverAbrStreamingUrl,videoPlaybackUstreamerConfig,clientInfo,formats,videoItag,audioItag,requestBody};
}
function sanitizeExtensionVersion(message) {
  if (message?.extensionVersion === undefined) return undefined;
  if (typeof message.extensionVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(message.extensionVersion)) {
    throw new Error('Invalid extension version.');
  }
  return message.extensionVersion;
}
function sanitizeRequest(message) {
  const extensionVersion = sanitizeExtensionVersion(message);
  if (message?.action === 'ping') return extensionVersion ? { action: 'ping', extensionVersion } : { action: 'ping' };
  if (!message || !['download','formats'].includes(message.action)) throw new Error('Unsupported native action.');
  const result = {url:validateUrl(message.url)};
  if(message.action==='formats') {
    const u=new URL(result.url);
    if(u.protocol!=='https:'||!['www.youtube.com','youtube.com','m.youtube.com'].includes(u.hostname)||u.pathname!=='/watch'||!/^[\w-]{11}$/.test(u.searchParams.get('v')||''))throw new Error('A YouTube watch URL is required.');
    const formats={action:'formats',url:'https://www.youtube.com/watch?v='+u.searchParams.get('v')};if(extensionVersion)formats.extensionVersion=extensionVersion;return formats;
  }
  if(message.youtubeFormat!==undefined){if(typeof message.youtubeFormat!=='string'||message.youtubeFormat.length>80||!/^(?:audio:)?[\w-]+(?:\+[\w-]+)?$/.test(message.youtubeFormat))throw new Error('Invalid YouTube format.');result.youtubeFormat=message.youtubeFormat;}
  if(message.sabr!==undefined)result.sabr=sanitizeSabr(message.sabr,result.url);
  if (message.startNow === true) result.startNow = true;
  if (message.audioUrl) result.audioUrl = validateUrl(message.audioUrl);
  if(message.outputFormat!==undefined){if(!['mp4','mp3'].includes(message.outputFormat))throw new Error('Invalid output format.');result.outputFormat=message.outputFormat;}
  if (/\.mpd(?:[?#]|$)/i.test(result.url)) throw new Error('DASH manifests are not supported.');
  if (message.filename) {
    if (typeof message.filename !== 'string' || message.filename.length > 255 || /[\x00-\x1f<>:"/\\|?*]/.test(message.filename) || ['.', '..'].includes(message.filename)
      || /[. ]$/.test(message.filename) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(message.filename)) throw new Error('Invalid filename.');
    result.filename = message.filename;
  }
  if (message.referer) result.referer = validateUrl(message.referer);
  if(message.requestHeaders && typeof message.requestHeaders==='object' && !Array.isArray(message.requestHeaders)) {
    result.headers={};
    for(const name of ['cookie','authorization','user-agent','origin','referer']) {
      const value=message.requestHeaders[name];
      if(typeof value==='string'&&value.length<=16384&&!/[\r\n\0]/.test(value)) result.headers[name]=value;
    }
  }
  if (extensionVersion) result.extensionVersion = extensionVersion;
  // Unknown headers and filesystem paths are never forwarded.
  return result;
}
// The desktop writes bridge.json in its userData folder
// (%APPDATA%\ST Download Manager on Windows) and records that exact path in
// desktop-launch.json next to this file. Older builds expected it under
// ~/.ST Download Manager, which the app no longer writes — that mismatch
// meant the native host could never reach the running desktop. Try, in
// order: explicit path, desktop-launch.json, %APPDATA%, legacy home folder.
function bridgeConfigCandidates(configPath, launchPath = path.join(__dirname, 'desktop-launch.json')) {
  const candidates = [];
  if (configPath) candidates.push(configPath);
  try {
    const recorded = JSON.parse(fs.readFileSync(launchPath, 'utf8')).bridgeConfigPath;
    if (typeof recorded === 'string' && path.isAbsolute(recorded)) candidates.push(recorded);
  } catch { /* no launch file yet */ }
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'ST Download Manager', 'bridge.json'));
  candidates.push(path.join(require('node:os').homedir(), '.ST Download Manager', 'bridge.json'));
  return [...new Set(candidates)];
}
function readBridge(configPath, launchPath) {
  let lastError;
  for (const file of bridgeConfigCandidates(configPath, launchPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 || typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{20,256}$/.test(config.token)) throw new Error('Desktop bridge configuration is invalid.');
      return config;
    } catch (error) {
      // A present-but-invalid candidate (stale/corrupt bridge.json) must not
      // block a valid later candidate or the desktop auto-launch below.
      lastError = error;
      if (!lastError.code) lastError.code = 'EBRIDGEINVALID';
    }
  }
  throw lastError;
}
function submitDownload(payload, config) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const request = http.request({host:'127.0.0.1',port:config.port,path:payload.action==='formats'?'/formats':'/downloads',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'Authorization':`Bearer ${config.token}`},timeout:payload.action==='formats'?55000:15000}, response => {
      let result='';
      response.on('data', chunk => { result += chunk; if (result.length > MAX_MESSAGE) response.destroy(new Error('Desktop response too large.')); });
      response.on('error',reject);
      response.on('end',()=> {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          let reason='';
          try { const data=JSON.parse(result);if(typeof data.error==='string')reason=data.error.replace(/https?:\/\/\S+/g,'[URL]').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,700); } catch {}
          reject(new Error(reason ? `${reason} (${response.statusCode})` : `Desktop request failed (${response.statusCode}).`)); return;
        }
        try { const data=JSON.parse(result); if (!data || typeof data !== 'object' || data.ok === false) throw new Error(data?.error || 'Desktop rejected download.'); resolve(payload.action==='formats'?{ok:true,items:data.items}:{ok:true,id:data.id || data.download?.id || data.ids?.[0]}); } catch(error) { reject(new Error(`Invalid desktop response: ${error.message}`)); }
      });
    });
    request.on('timeout',()=>request.destroy(new Error('Desktop connection timed out.')));
    request.on('error',reject); request.end(body);
  });
}
// Desktop version for the extension's self-update check: written by the app
// into desktop-launch.json on every start; package.json covers dev layout.
function readDesktopVersion(launchPath = path.join(__dirname, 'desktop-launch.json')) {
  try {
    const version = JSON.parse(fs.readFileSync(launchPath, 'utf8')).version;
    if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)) return version;
  } catch { /* fall through */ }
  try {
    const version = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
    if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)) return version;
  } catch { /* unknown */ }
  return null;
}
function runNativeHost({input=process.stdin,output=process.stdout,configPath,launchPath}={}) {
  const decoder = new MessageDecoder();
  let chain=Promise.resolve(), pendingCount=0;
  const writeResult = (result) => {
    // A >1 MB reply (e.g. a huge formats list) must degrade to a truncated
    // list or a clear error, never throw inside the queue.
    let value = result;
    while (true) {
      try { output.write(encodeMessage(value)); return; }
      catch {
        if (Array.isArray(value?.items) && value.items.length) { value = { ...value, items: value.items.slice(0, Math.floor(value.items.length / 2)) }; continue; }
        output.write(encodeMessage({ ok: false, error: 'Desktop response was too large.' }));
        return;
      }
    }
  };
  decoder.on('data', message => {
    if (message?.action === 'ping') {
      try { sanitizeRequest(message); writeResult({ ok: true, desktopVersion: readDesktopVersion(launchPath) }); }
      catch (error) { writeResult({ ok: false, error: error.message }); }
      return;
    }
    if (pendingCount >= 32) { writeResult({ok:false,error:'Native bridge queue is full. Try again.'}); return; }
    pendingCount++;
    chain=chain.then(async()=> {
      try {
        const payload = sanitizeRequest(message);
        const desktopVersion = readDesktopVersion(launchPath);
        if (payload.extensionVersion && desktopVersion
          && payload.extensionVersion.split('.')[0] !== desktopVersion.split('.')[0]) {
          throw new Error(`Extension v${payload.extensionVersion} is not compatible with ST Download Manager v${desktopVersion}. Update both, then reload the extension.`);
        }
        let result;
        try { result = await submitDownload(payload,readBridge(configPath,launchPath)); }
        catch (error) {
          if (!['ENOENT','ECONNREFUSED','EBRIDGEINVALID'].includes(error.code)) throw error;
          const launch = JSON.parse(fs.readFileSync(path.join(__dirname,'desktop-launch.json'),'utf8'));
          if (!path.isAbsolute(launch.executable) || !Array.isArray(launch.args)) throw new Error('Desktop launch configuration is invalid.');
          const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
          const args=launch.args.includes('--browser-download')?launch.args:[...launch.args,'--browser-download'];
          const child = require('node:child_process').spawn(launch.executable,args,{env,detached:true,windowsHide:true,stdio:'ignore'});
          child.on('error',()=>{}); child.unref();
          for (let i=0;i<40;i++) {
            await new Promise(resolve=>setTimeout(resolve,250));
            try { result=await submitDownload(payload,readBridge(configPath,launchPath)); break; }
            catch (retry) { if (!['ENOENT','ECONNREFUSED','EBRIDGEINVALID'].includes(retry.code)) throw retry; }
          }
          if (!result) throw new Error('The download manager could not start. Open it once and try again.');
        }
        writeResult({ ...result, desktopVersion });
      }
      catch(error) { writeResult({ok:false,error:['ENOENT','ECONNREFUSED','EBRIDGEINVALID'].includes(error.code) ? 'Start ST Download Manager before sending downloads.' : error.message}); }
      finally { pendingCount--; }
    });
  });
  decoder.on('error',error=> {
    // A framing error desynchronises the stream; report it and exit instead
    // of hanging with stdin paused forever.
    input.unpipe(decoder);
    output.write(encodeMessage({ok:false,error:error.message}), () => {
      if (input === process.stdin) process.exit(0);
      else if (typeof input.destroy === 'function') input.destroy();
    });
  });
  input.pipe(decoder);
  return decoder;
}
if (require.main === module) runNativeHost();
module.exports={MessageDecoder,encodeMessage,sanitizeRequest,readBridge,bridgeConfigCandidates,submitDownload,runNativeHost,readDesktopVersion};
