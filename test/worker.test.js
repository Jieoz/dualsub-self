"use strict";
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const assert = require("node:assert/strict");
const Core = require("../core.js");
const site = "https://www.youtube.com", endpoint = "https://service.example/v1/responses";
async function exercise({sender = {}, request = {}, status = 200, cancel = false} = {}) {
  let onConnect, onMessage, onDisconnect, result, denied = false;
  const sent = [], cfg = {enabled:true, apiBaseUrl:"https://service.example/v1", apiModel:"selected", apiKey:"fixture", apiMode:"codex_responses"};
  const port = { name:"dualsub-translation", sender:{id:"ours",tab:{id:4},frameId:0,origin:site,...sender},
    onMessage:{addListener:f=>onMessage=f}, onDisconnect:{addListener:f=>onDisconnect=f},
    postMessage:r=>{result=r;}, disconnect:()=>{denied=true;} };
  const chrome = {runtime:{id:"ours",onConnect:{addListener:f=>onConnect=f}},storage:{local:{get:async key=>({[key]:cfg})}}};
  const fetch = async (u,o)=>{ sent.push([String(u),o]); if(cancel) onDisconnect(); return new Response("completed fixture",{status}); };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../background.js"),"utf8"),{importScripts(){},DualsubCore:Core,chrome,fetch,AbortController,URL,Response});
  onConnect(port);
  if(onMessage){const msg={endpoint,body:JSON.stringify({model:"selected",input:[]}),...request};await onMessage(msg);await onMessage(msg);}
  return {sent,result,denied};
}
(async()=>{
  for(const sender of [{id:"other"},{origin:"https://example.com"},{frameId:2}]) assert.equal((await exercise({sender})).denied,true);
  for(const request of [{endpoint:"https://other.example/v1/responses"},{body:JSON.stringify({model:"other",input:[]})}]) {const r=await exercise({request});assert.ok(r.result.error);assert.equal(r.sent.length,0);}
  const ok=await exercise();assert.equal(ok.sent.length,1);assert.equal(ok.sent[0][0],endpoint);assert.equal(ok.sent[0][1].credentials,"omit");assert.equal(ok.sent[0][1].redirect,"error");assert.ok(ok.result.text);
  const forbidden=await exercise({status:403});assert.equal(forbidden.result.status,403);assert.equal(forbidden.result.text,"");
  const cancelled=await exercise({cancel:true});assert.equal(cancelled.result,undefined);assert.equal(cancelled.sent[0][1].signal.aborted,true);
  console.log("PASS worker: site, frame, destination, model, single request, cancel and access denial");
})().catch(err=>{console.error(err);process.exitCode=1;});
