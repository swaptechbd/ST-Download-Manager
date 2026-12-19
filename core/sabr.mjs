import { promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { SabrStream } from 'googlevideo/sabr-stream';
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils';
import { VideoPlaybackAbrRequest } from 'googlevideo/protos';
import { assertPublicUrl, INACTIVITY_TIMEOUT_MS } from './http.mjs';

const googleVideoSabr=value=>{
  const url=new URL(value);
  if(url.protocol!=='https:'||!(url.hostname==='googlevideo.com'||url.hostname.endsWith('.googlevideo.com'))||url.pathname!=='/videoplayback'||url.searchParams.get('sabr')!=='1'||url.username||url.password)throw new Error('Invalid YouTube SABR URL.');
  return url.href;
};
export function normalizeSabrSession(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||!/^[\w-]{11}$/.test(value.videoId||''))throw new Error('Invalid YouTube SABR session.');
  const serverAbrStreamingUrl=googleVideoSabr(value.serverAbrStreamingUrl);
  if(typeof value.videoPlaybackUstreamerConfig!=='string'||!value.videoPlaybackUstreamerConfig||value.videoPlaybackUstreamerConfig.length>131072)throw new Error('Missing YouTube streaming configuration.');
  if(!Array.isArray(value.formats)||!value.formats.length||value.formats.length>150)throw new Error('Missing YouTube SABR formats.');
  const audioItag=Number(value.audioItag), videoItag=value.videoItag===undefined?undefined:Number(value.videoItag);
  // An itag is shared by dubbed languages, DRC and voice-boost variants.
  // Keep precisely the chosen default audio and video, not every matching itag.
  const audioCandidates=value.formats.filter(f=>f.itag===audioItag&&/^audio\/mp4/i.test(f.mimeType)&&!f.isDrc&&!f.isVb);
  const audioRaw=audioCandidates.find(f=>f.audioTrack?.audioIsDefault)||audioCandidates.find(f=>!f.audioTrack)||audioCandidates[0];
  const videoRaw=videoItag===undefined?undefined:value.formats.find(f=>f.itag===videoItag&&/^video\/mp4/i.test(f.mimeType));
  const formats=[videoRaw,audioRaw].filter(Boolean).map(f=>({...f,...buildSabrFormat(f),audioTrack:f.audioTrack}));
  if(!Number.isSafeInteger(audioItag)||!formats.some(f=>f.itag===audioItag&&f.hasAudio))throw new Error('The selected YouTube audio track is unavailable.');
  if(videoItag!==undefined&&(!Number.isSafeInteger(videoItag)||!formats.some(f=>f.itag===videoItag&&f.hasVideo)))throw new Error('The selected YouTube video track is unavailable.');
  let seed,requestBody;
  if(value.requestBody!==undefined){
    if(typeof value.requestBody!=='string'||value.requestBody.length>350000||!/^[A-Za-z0-9+/]*={0,2}$/.test(value.requestBody))throw new Error('Invalid YouTube SABR request context.');
    requestBody=Buffer.from(value.requestBody,'base64');if(!requestBody.length||requestBody.length>262144)throw new Error('Invalid YouTube SABR request context.');
    try{seed=VideoPlaybackAbrRequest.decode(requestBody);}catch{throw new Error('The captured YouTube SABR request context is unreadable.');}
  }
  const capturedClient=seed?.streamerContext?.clientInfo;
  const clientInfo={clientName:Number(capturedClient?.clientName||value.clientInfo?.clientName)||1,clientVersion:String(capturedClient?.clientVersion||value.clientInfo?.clientVersion||''),hl:capturedClient?.hl,deviceMake:capturedClient?.deviceMake,deviceModel:capturedClient?.deviceModel,osName:capturedClient?.osName,osVersion:capturedClient?.osVersion};
  const poToken=seed?.streamerContext?.poToken?.length?Buffer.from(seed.streamerContext.poToken).toString('base64'):undefined;
  return {videoId:value.videoId,serverAbrStreamingUrl,videoPlaybackUstreamerConfig:value.videoPlaybackUstreamerConfig,clientInfo,formats,videoItag,audioItag,requestBody:value.requestBody,poToken};
}
// H3: FileHandle.write() appends at the current offset; writeFile()
// replaces the whole file, so writing it once per chunk kept only the
// last chunk. M5: a stalled stream fails instead of hanging forever.
// throttle (M1) is awaited per chunk so the global speed limit applies.
export async function writeReadable(readable, file, signal, onChunk, { throttle, timeoutMs = INACTIVITY_TIMEOUT_MS } = {}) {
  const output = await fs.open(file, 'w');
  const reader = readable.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      let timer;
      const timeout = new Promise((_, reject) => {
        // Must stay ref'd — see watchedChunks in core/http.mjs: an unref'd
        // stall timer lets the event loop drain before it can fire, so a
        // stalled SABR stream would hang (or cancel its test) instead of
        // failing. Cleared on every chunk, so it never leaks.
        timer = setTimeout(() => reject(Object.assign(new Error(`SABR transfer stalled: no data received for ${Math.round(timeoutMs / 1000)} seconds.`), { retryable: false })), timeoutMs);
      });
      let result;
      try {
        result = await Promise.race([reader.read(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      const { done, value } = result;
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (throttle) await throttle(chunk.length, signal);
      await output.write(chunk);
      onChunk(chunk.length);
    }
    await output.sync();
  } finally { try { reader.releaseLock(); } catch { /* a pending read may still be outstanding after a stall */ } await output.close(); }
}
export async function downloadSabr({ session, headers = {}, videoPath, audioPath, signal, onProgress = () => {}, throttle } = {}) {
  const selected=normalizeSabrSession(session);
  let networkDownloaded=0,downloaded=0;
  const tracks={};
  let total=null;
  const report=()=>onProgress({downloaded,total,networkDownloaded,tracks:{...tracks}});
  const commonHeaders={};
  for(const [name,value] of Object.entries(headers||{}))if(typeof value==='string'&&value)commonHeaders[name]=value;
  const fetchFunction=async(input,init={})=>{
    // H1: the SABR library must only ever talk to YouTube's video servers.
    // A captured session must not be able to redirect fetches at localhost
    // or private hosts, and every fetch target is re-validated.
    const target = new URL(String(input));
    if (target.protocol !== 'https:' || !(target.hostname === 'googlevideo.com' || target.hostname.endsWith('.googlevideo.com'))) {
      throw new Error('SABR fetch refused: only googlevideo.com hosts are allowed.');
    }
    await assertPublicUrl(target.href, { signal });
    const merged=new Headers(init.headers||{});
    for(const [name,value] of Object.entries(commonHeaders))if(!merged.has(name))merged.set(name,value);
    // Manual redirects: every hop must stay on googlevideo.com and pass
    // the SSRF check; fetch redirect:'follow' would happily chase a 302
    // to 127.0.0.1 with our headers attached.
    let response, current = String(input);
    for (let hop = 0; hop <= 5; hop++) {
      const hopUrl = new URL(current);
      if (hopUrl.protocol !== 'https:' || !(hopUrl.hostname === 'googlevideo.com' || hopUrl.hostname.endsWith('.googlevideo.com'))) {
        throw new Error('SABR fetch refused: redirect left googlevideo.com.');
      }
      await assertPublicUrl(hopUrl.href, { signal });
      response = await fetch(current, { ...init, headers: merged, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      if (!location || hop === 5) throw new Error('SABR fetch refused: bad or excessive redirects.');
      await response.body?.cancel().catch(() => {});
      current = new URL(location, current).href;
    }
    if(!response.body||!response.ok)return response;
    const body=response.body.pipeThrough(new TransformStream({transform(chunk,controller){networkDownloaded+=chunk.byteLength;report();controller.enqueue(chunk);}}));
    return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
  };
  const sabr=new SabrStream({
    videoId:selected.videoId,serverAbrStreamingUrl:selected.serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig:selected.videoPlaybackUstreamerConfig,clientInfo:selected.clientInfo,
    formats:selected.formats,fetchFunction,poToken:selected.poToken
  });
  const audioFormat=selected.formats.find(f=>f.itag===selected.audioItag);
  const videoFormat=selected.videoItag===undefined?undefined:selected.formats.find(f=>f.itag===selected.videoItag);
  const selectedTracks=[videoFormat,audioFormat].filter(Boolean);
  total=selectedTracks.every(f=>Number(f.contentLength)>0)?selectedTracks.reduce((sum,f)=>sum+Number(f.contentLength),0):null;
  const progress=itag=>bytes=>{downloaded+=bytes;tracks[itag]=(tracks[itag]||0)+bytes;report();};
  const abort=()=>{void sabr.abort().catch(()=>{});};
  signal.addEventListener('abort',abort,{once:true});
  try {
    const streams=sabr.start({audioFormat:selected.audioItag,videoFormat:selected.videoItag,enabledTrackTypes:selected.videoItag===undefined?EnabledTrackTypes.AUDIO_ONLY:EnabledTrackTypes.VIDEO_AND_AUDIO,isPostLiveDvr:false});
    const writes=[writeReadable(streams.audioStream,audioPath,signal,progress(selected.audioItag),{throttle})];
    if(selected.videoItag!==undefined)writes.push(writeReadable(streams.videoStream,videoPath,signal,progress(selected.videoItag),{throttle}));
    try {await Promise.all(writes);} catch(error){await sabr.abort().catch(()=>{});throw error;}
    return {downloaded,total,audioPath,videoPath:selected.videoItag===undefined?undefined:videoPath,duration:Math.max(Number(audioFormat.approxDurationMs)||0,Number(videoFormat?.approxDurationMs)||0)/1000};
  } finally {signal.removeEventListener('abort',abort);}
}
