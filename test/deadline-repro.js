// Public black-box reproduction; no real model, no prescribed repair implementation.
'use strict';
const assert=require('assert');
const Core=require('../core.js');
function response(ok,status,obj){return {ok,status,headers:{get:()=> 'application/json'},json:async()=>obj};}
(async()=>{
 let calls=0;const start=performance.now();let error;
 try{await Core.chatCompletion({apiBaseUrl:'https://fixture.invalid/v1',apiKey:'synthetic',apiModel:'public-timeout',reasoningEffort:'medium',timeoutMs:160,systemContent:'x',userContent:'x',fetchImpl:async(url,opts)=>{
  calls++;await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,110);const abort=()=>{clearTimeout(timer);reject(Object.assign(new Error('aborted'),{name:'AbortError'}));};if(opts.signal?.aborted)abort();else opts.signal?.addEventListener('abort',abort,{once:true});});
  return calls===1?response(false,400,{error:{message:'Unsupported parameter: reasoning_effort'}}):response(true,200,{choices:[{message:{content:'late result'}}]});
 }});}catch(e){error=e;}
 assert(error&&/timeout/i.test(error.message),'one logical request must time out; compatibility retry cannot reset its timeout');
 assert(performance.now()-start<215,'logical call exceeded total deadline allowance');
 assert.equal(calls,2);console.log('PASS single logical request deadline across compatibility retry');
})().catch(e=>{console.error(e.message);process.exit(1)});
