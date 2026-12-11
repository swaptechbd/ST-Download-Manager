(() => {
  const api=globalThis.browser||chrome;
  const pending=new Set();
  let stopped=false;
  function shutdown(){
    if(stopped)return;stopped=true;
    removeEventListener('message',onPlayer);
    try{api.runtime.onMessage.removeListener(onMessage);}catch{}
    for(const done of pending)done(false);
    pending.clear();
  }
  function connected(){
    if(stopped)return false;
    try{if(api.runtime.id)return true;}catch{}
    shutdown();return false;
  }
  async function onPlayer(event){
    if(!connected())return;
    if(event.source!==window || event.origin!==location.origin || event.data?.type!=='awesome-player-response')return;
    const data=event.data.data;
    if(!data || !/^[\w-]{11}$/.test(data.videoId||'') || !Array.isArray(data.formats) || data.formats.length>150)return;
    try{
      await api.runtime.sendMessage({action:'playerResponse',data});
      for(const done of pending)done();pending.clear();
    }catch(error){if(/extension context invalidated/i.test(error?.message||''))shutdown();}
  }
  addEventListener('message',onPlayer);
  // L11: no fixed 1.5 s window. Keep asking the page for its player data
  // until it answers or 5 s pass — slow pages then work on the first menu
  // open instead of needing a reopen. The reply reports whether data arrived.
  const ASK_INTERVAL_MS=500, ASK_TIMEOUT_MS=5000;
  function onMessage(message,sender,respond){
    if(!connected() || sender.id!==api.runtime.id || message.action!=='refreshPlayer')return;
    let timer,interval;
    const done=(ok=true)=>{clearTimeout(timer);clearInterval(interval);pending.delete(done);try{respond({ok});}catch{}};
    pending.add(done);
    const ask=()=>{if(!connected())return;dispatchEvent(new Event('awesome-request-player'));};
    ask();interval=setInterval(ask,ASK_INTERVAL_MS);timer=setTimeout(()=>done(false),ASK_TIMEOUT_MS);
    return true;
  }
  api.runtime.onMessage.addListener(onMessage);
  dispatchEvent(new Event('awesome-request-player'));
})();
