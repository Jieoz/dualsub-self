"use strict";
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),path=require('node:path');
const root=process.env.DUALSUB_TRANSPORT_REPO||path.join(__dirname,'..');
const Core=require(path.join(root,'core.js')),source=fs.readFileSync(path.join(root,'background.js'),'utf8');
const site='https://www.youtube.com',canonical='https://service.example/v1/responses';
function environment(fetchImpl,cleanupFails=false){
  let connect;const rules=new Map();
  const chrome={runtime:{id:'ours',getURL:p=>'chrome-extension://ours/'+p,onConnect:{addListener:f=>connect=f}},declarativeNetRequest:{getSessionRules:async()=>[],updateSessionRules:async({addRules=[],removeRuleIds=[]})=>{if(removeRuleIds.length&&cleanupFails)throw Error('injected removal failure');for(const r of addRules)rules.set(r.id,r);for(const id of removeRuleIds)rules.delete(id);}}};
  vm.runInNewContext(source,{chrome,importScripts(){},DualsubCore:Core,URL,AbortController,Response,fetch:(u,o)=>fetchImpl(u,o,[...rules.values()])});
  function open(base,ua='A'){
    let listener,result;
    const port={name:'dualsub-popup-translation',sender:{id:'ours',url:chrome.runtime.getURL('popup.html'),frameId:0},onMessage:{addListener:f=>listener=f},onDisconnect:{addListener(){}},disconnect(){},postMessage:r=>{result=r;}};
    connect(port);
    return {send:()=>listener({origin:site,config:{apiBaseUrl:base,apiMode:'codex_responses',apiModel:'m',apiKey:'fixture',apiUserAgent:ua,apiOriginator:''},endpoint:Core.translationEndpoint(base,'codex_responses').url,body:JSON.stringify({model:'m',input:[]})}),get result(){return result;}};
  }
  return {open,rules};
}
(async()=>{
  const aliases=['https://SERVICE.example/v1','https://service.example:443/v1','https://service.example/discard/../v1'];
  for(const alias of aliases){
    let entered,finish,calls=0;const ready=new Promise(r=>entered=r),hold=new Promise(r=>finish=r),seen=[];
    const e=environment(async(u,o,rules)=>{calls++;const wire=new URL(u).href;seen.push({url:String(u),ua:rules.filter(r=>new RegExp(r.condition.regexFilter).test(wire)).flatMap(r=>r.action.requestHeaders.filter(h=>h.header==='user-agent').map(h=>h.value))});if(calls===1){entered();await hold;}return new Response('ok');});
    const a=e.open('https://service.example/v1','A'),pa=a.send();await ready;
    const b=e.open(alias,'B'),pb=b.send();await new Promise(r=>setImmediate(r));
    try{assert.equal(calls,1,'canonical aliases must share endpoint identity gate: '+alias);}finally{finish();await Promise.all([pa,pb]);}
    assert.deepEqual(seen,[{url:canonical,ua:['A']},{url:canonical,ua:['B']}]);
    assert.equal(e.rules.size,0);
    let dispatched=0;
    const failed=environment(async()=>{dispatched++;return new Response('ok');},true);
    const first=failed.open('https://service.example/v1','A');await first.send();assert.match(first.result.error,/清理失败/);
    const next=failed.open(alias,'');await next.send();assert.match(next.result.error,/清理失败/,'alias must retain cleanup fail-closed');assert.equal(dispatched,1);
  }
  console.log('PASS transport aliases: hostname case, default port, dot-path share identity and fail-closed gate; native path case remains exact');
})().catch(e=>{console.error(e);process.exitCode=1;});
