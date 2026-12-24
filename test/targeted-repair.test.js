'use strict';
// Exercise the same strict default as installed playback, not only the lenient test path.
const assert = require('node:assert/strict');
const test = require('node:test');
const Core = require('../core.js');
const water = ['The meter is ready.', 'they can shove three whole kilowatts of',
  'power into their water boily things.', 'The test has ended.', 'That is all.'];
const good = ['电表准备好了', '他们能提供整整3千瓦的电', '给烧水壶供电', '实验结束了', '就这么多'];
const cuesOf = source => source.map((content, i) => ({ content, start: 3000 * i, end: 3000 * (i + 1) }));
const screens = texts => texts.flatMap((text,i) => text == null ? [] : [{ from:'u'+i, text }]);
const reply = (items, usage) => ({ok:true,status:200,json:async()=>({choices:[{message:{content:JSON.stringify({screens:items})}}],usage})});
function trial(outputs, extra={}) {
  const sent=[], receipts=[];
  const done=Core.translateContextBlock({apiBaseUrl:'https://fixture.invalid/v1',apiModel:'fixture',
    cues:cuesOf(water), bypassBoundary:true, ...extra,
    onUsage:(usage,phase)=>receipts.push([phase,usage?.total_tokens ?? null]),
    fetchImpl:async (_,req)=>{
      const [sys,user]=JSON.parse(req.body).messages;
      const payload=JSON.parse(user.content); sent.push({system:sys.content, payload, text:payload.sentences.flat().map(p=>p.text)});
      const output=outputs[sent.length-1]; if(typeof output==='function')return output();
      if (!output) throw Error('unbudgeted request');
      return reply(output, sent.length===1 ? {total_tokens:55} : undefined);
    }});
  return {done, sent, receipts};
}
test('a real overlong merge gets a complete, balanced retry example with all endpoints',async()=>{
  const source=['how one layer influences the next','or how training','works',"let's just talk about why it's even reasonable",'to expect a layered structure like this to behave','intelligently.','Yes.'];
  const cues=cuesOf(source);cues.slice(3).forEach(c=>{c.start+=900;c.end+=900});
  const invalid=[{from:'u0',to:'u2',text:'一层如何影响下一层，或训练如何进行'}];
  const r=trial([invalid,invalid],{cues});
  await assert.rejects(r.done,/exceeds maxTo/);
  assert.equal(r.sent.length,2);assert.deepEqual(r.sent[0].payload,r.sent[1].payload);
  assert.match(r.sent[0].system,/u0[|]u1-u2[|]u3[|]u4[|]u5[|]u6/);
  const shape=JSON.parse(r.sent[1].system.match(/\{"screens":\[.*?\]\}/g).at(-1));
  assert.deepEqual(shape.screens.map(s=>[s.from,s.to||s.from]),[['u0','u0'],['u1','u2'],['u3','u3'],['u4','u4'],['u5','u5'],['u6','u6']]);
  assert.ok(shape.screens.every(s=>s.text==='…'));
  assert.deepEqual(r.receipts.map(x=>x[0]),['translation','retry']);
});
for (const at of [2,4]) test('only retranslate a missing '+(at===4?'tail':'middle')+' span, remap IDs and clock',async()=>{
  const broken=good.slice(); broken[at]=null;
  const r=trial([screens(broken),screens([good[at]])]); const result=await r.done;
  assert.equal(r.sent.length,2); assert.deepEqual(r.sent[1].text,[water[at]]);
  assert.deepEqual(result.units.map(u=>u.translation),good);
  assert.deepEqual(result.units.map(u=>u.startMs),[0,3000,6000,9000,12000]);
  assert.deepEqual(Core.materializeReadableSemanticUnits(result.segments,cuesOf(water),{requireIntegrity:true}),result.units);
  assert.deepEqual(r.receipts,[['translation',55],['repair',null]]);
});
test('a missing measured piece is repaired locally and rechecked for its original quantity',async()=>{
  const cues=cuesOf(['The scale is ready.', 'The reading is 5 kg.', 'Now we are done.']);
  const r=trial([screens(['秤准备好了',null,'实验结束了']),screens(['读数为5公斤'])],{cues});const result=await r.done;
  assert.deepEqual(r.sent[1].text,[cues[1].content]);assert.deepEqual(result.units.map(u=>u.translation),['秤准备好了','读数为5公斤','实验结束了']);
});
for (const fragment of ['功率。','电。','电力。','功率']) test('repair an orphan and its antecedent, not unrelated sentences: '+fragment,async()=>{
  const broken=good.slice();broken[1]='所以能给烧水壶灌进整整3千瓦的';broken[2]=fragment;
  const r=trial([screens(broken),screens(good.slice(1,3))]);const result=await r.done;
  assert.equal(r.sent.length,2);assert.deepEqual(r.sent[1].text,water.slice(1,3));
  assert.match(r.sent[1].system,/像半个词组/);
  assert.doesNotMatch(r.sent[1].system,/第\s*\d+\s*屏|\bu[234]\b/);
  assert.equal(r.sent[1].payload.maxTo.u0,'u0');
  assert.deepEqual(result.units.map(u=>u.translation),good);
  assert.deepEqual(r.receipts.map(x=>x[0]),['translation','repair']);
});
test('local repair keeps the bilingual contract without resending the first-pass tutorial or raw diagnostics', async()=>{
  const bad=good.slice();bad[1]='能灌进整整3千瓦的';bad[2]='功率。';
  const t=trial([screens(bad),screens(good.slice(1,3))]);await t.done;
  const [first,repair]=t.sent;
  assert.ok(first.system.includes(Core.SCREEN_PROTOCOL_PROMPT));
  assert.ok(repair.system.length*2<first.system.length,'local repair still resends the full tutorial');
  assert.equal(repair.payload.previousSpeech,water[0]);assert.equal(repair.payload.maxTo.u0,'u0');
  assert.deepEqual(repair.text,water.slice(1,3));
  for(const bit of ['简体中文','数字','单位','否定','比较','maxTo','maxChars','previousSpeech','screens','from','to','text','像半个词组'])assert.ok(repair.system.includes(bit),bit);
  assert.ok(!repair.system.includes(water[2]) && !repair.system.includes(bad[2]));
  const broken=good.slice();broken[3]='错误译文u4242'.repeat(25);
  const s=trial([screens(broken),screens([good[3]])]);await s.done;
  assert.doesNotMatch(s.sent[1].system,/错误译文|u4242|多切一屏|maxTo|shortCharHints/);
  assert.match(s.sent[1].system,/超宽|超长/);assert.match(s.sent[1].system,/精简|压缩/);
});
test('local repair preserves the user style, reading hint, and pause boundary', async()=>{
  const cues=cuesOf(water);cues[4].start+=1500;
  const t=trial([screens(good.slice(0,-1)),screens([good[4]])],{cues,systemPrompt:'保留专业简写。译为{TARGET_LANG}',targetLang:'简体中文'});
  const out=await t.done;assert.deepEqual(out.units.map(u=>u.translation),good);
  const fix=t.sent[1];assert.ok(fix.system.startsWith('保留专业简写。译为简体中文'));
  assert.doesNotMatch(fix.system,/日语|previousSpeech|maxTo/);assert.match(fix.system,/shortCharHints/);
  assert.equal(fix.payload.previousSpeech,undefined);assert.equal(fix.payload.shortCharHints.u0,13);
  assert.deepEqual(t.receipts.map(x=>x[0]),['translation','repair']);
});
test('a dangling pair at a long sentence end must not retranslate earlier good pieces',async()=>{
  const source=['Now, personally, I think that is fast but because the Brits',
    'have 13 amps of 230 volt power at every receptacle,',water[1],water[2],water[3]];
  const first=['我个人觉得够快了，但英国人','每个插座都有13安、230伏的电','能灌进整整3千瓦的','功率。',good[3]];
  const r=trial([screens(first),screens(good.slice(1,3))],{cues:cuesOf(source)});
  try {
    const result=await r.done;
    assert.deepEqual(result.units.map(u=>u.translation),[...first.slice(0,2),...good.slice(1,4)]);
  } finally {
    assert.deepEqual(r.sent[1].text,source.slice(2,4));
    assert.equal(r.sent[1].payload.previousSpeech,source[1]);
    assert.equal(r.sent.length,2);
  }
});
test('fixed repair makes every mandatory id explicit and keeps the subject outside the editable window',async()=>{
  const source=[water[0], 'Now, personally, I think that is fast but because the Brits',
    'have 13 amps of 230 volt power at every receptacle,',water[1],water[2],water[3]];
  const first=[good[0],'我个人觉得够快了，但英国人','每个插座都有13安、230伏的电','能灌进整整3千瓦的','功率。',good[3]];
  const r=trial([screens(first),screens(['他们能把整整3千瓦的功率','灌进那烧水的玩意儿里'])],{cues:cuesOf(source)});
  const result=await r.done,fix=r.sent[1];
  assert.deepEqual(fix.text,water.slice(1,3));assert.equal(fix.payload.previousSpeech,source[2]);
  assert.equal(fix.payload.sentenceLead,source[1], 'lost the actual subject before the nearest piece');
  assert.equal(fix.payload.nextSpeech,undefined);assert.ok(!JSON.stringify(fix).includes(water[0]));
  assert.match(fix.system,/不得合并/);assert.match(fix.system,/sentenceLead/);
  const shape=JSON.parse(fix.system.match(/\{"screens":\[.*?\]\}/)[0]);
  assert.deepEqual(shape.screens.map(s=>s.from),['u0','u1']);assert.ok(shape.screens.every(s=>!s.to));
  assert.equal(result.units[3].translation,'他们能把整整3千瓦的功率');assert.equal(r.sent.length,2);
});
test('a missing clause gets a read-only continuation, not a second translated copy or a cross-pause hint',async()=>{
  const source=['Have you seen','what they use','for making tea?',water[3]];
  for(const gap of [0,1000]) {
    const cues=cuesOf(source);cues[2].start+=gap;
    const r=trial([screens(['你见过吗',null,'来泡茶？',good[3]]),screens(['他们用什么'])],{cues});
    const result=await r.done;assert.equal(result.units[1].translation,'他们用什么');
    assert.deepEqual(r.sent[1].text,[source[1]]);assert.equal(r.sent[1].payload.nextSpeech,gap?undefined:source[2]);
    assert.equal(r.sent[1].payload.sentenceLead,undefined);
  }
});
test('repair keeps legal merges optional, while a forced pair still rejects an illegal single answer',async()=>{
  const r=trial([screens(['电表准备好了','能灌进整整3千瓦的','功率。',...good.slice(3)]),[{from:'u0',to:'u1',text:'他们给水壶接入3千瓦的功率'}]]);
  await assert.rejects(r.done,/maxTo/);assert.equal(r.sent.length,2);
  const c=cuesOf(['The electric','kettle works.',water[3]]);
  const m=trial([screens(['电热','水壶能用了',good[3]]),[{from:'u0',to:'u1',text:'电热水壶能用了'}]],{cues:c});
  const out=await m.done;assert.equal(m.sent.length,2);assert.doesNotMatch(m.sent[1].system,/不得合并/);assert.equal(out.units[0].translation,'电热水壶能用了');
});
test('standalone replies, measured values and silence are not half-phrases',async()=>{
  for (const [source,text] of [['I really do agree.','是的。'],['It weighs 5 kg.','5公斤。'],['I am not sure.','不知。']]) {
    const r=trial([screens(['先等一下',text])],{cues:cuesOf(['Wait right here.',source])});
    await r.done;assert.equal(r.sent.length,1);
  }
  const cues=cuesOf(['He asks about the','other person in charge.']);cues[1].start+=850;
  const r=trial([screens(['他问的是','主管。'])],{cues});await r.done;assert.equal(r.sent.length,1);
});
test('isolated overflow resends one sentence with its real limits',async()=>{
  const broken=good.slice();broken[3]='结束了'.repeat(11);
  const r=trial([screens(broken),screens([good[3]])]);const result=await r.done;
  assert.deepEqual(r.sent[1].text,[water[3]]);assert.deepEqual(result.units.map(u=>u.translation),good);
});
test('explicit empty text is a gap, not an ambiguous span',async()=>{
  const broken=good.slice();broken[3]='  ';
  const r=trial([screens(broken),screens([good[3]])]);assert.deepEqual((await r.done).units.map(u=>u.translation),good);
  assert.deepEqual(r.sent[1].text,[water[3]]);
});
test('disjoint gap and overflow retry the whole block once',async()=>{
  const broken=good.slice();broken[0]=null;broken[3]='结束了'.repeat(11);
  const r=trial([screens(broken),screens(good)]);assert.deepEqual((await r.done).units.map(u=>u.translation),good);
  assert.deepEqual(r.sent[1].payload,r.sent[0].payload);assert.deepEqual(r.receipts.map(x=>x[0]),['translation','retry']);
});
test('unknown IDs retry the entire original payload, multiple gaps stay bounded',async()=>{
  for(const first of [[{from:'u99',text:'不明'}],screens([null,good[1],good[2],null,good[4]])]) {
    const r=trial([first,screens(good)]);await r.done;
    assert.deepEqual(r.sent[1].payload,r.sent[0].payload);assert.deepEqual(r.receipts.map(x=>x[0]),['translation','retry']);
  }
});
test('failed repair cannot recurse, submit partial output, or hide refusal',async()=>{
  for (const [fault,reason] of [[[],/missing translation/],[[{from:'u9',text:'异常'}],/unknown piece/],
    [()=>({ok:false,status:403,json:async()=>({error:{message:'denied'}})}),/403/]]) {
    const r=trial([screens(good.slice(0,-1)),fault]);await assert.rejects(r.done,reason);assert.equal(r.sent.length,2);
  }
});
test('local number duplication is rejected against the original neighboring screens',async()=>{
  const cues=cuesOf(['The weight is 5 kg.','Record the measurement.','We are done.']);
  const r=trial([screens(['重5公斤',null,'完成了']),screens(['记下5公斤'])],{cues});
  await assert.rejects(r.done,/quantity/);assert.equal(r.sent.length,2);assert.deepEqual(r.sent[1].text,[cues[1].content]);
});
test('first pass has one unambiguous coverage contract and does not refer to absent sourceCues', async()=>{
  const r=trial([screens(good)]);await r.done;
  const {system,payload}=r.sent[0];assert.equal(payload.sourceCues,undefined);
  assert.doesNotMatch(system,/sourceCues/);
  assert.match(system,/不得提前|不可提前/);assert.match(system,/不得.*重复/);
  assert.ok(system.includes('条件')&&system.includes('否定')&&system.includes('比较'));
});
test('single-piece output can omit the end id and the default guidance requests it',async()=>{
  const r=trial([screens(good)]); await r.done;assert.match(r.sent[0].system,/单个 piece.{0,10}省略 to/);
  assert.match(r.sent[0].system,/合并多个 piece 必须明确 to/);
  assert.equal(r.sent.length,1);
});
test('cancellation at receipt prevents a repair dispatch',async()=>{
  const controller=new AbortController(), receipts=[];let calls=0;
  const job=Core.translateContextBlock({apiBaseUrl:'https://fixture.invalid/v1',apiModel:'fixture',cues:cuesOf(water),bypassBoundary:true,
    signal:controller.signal,fetchImpl:async()=>{calls++;return reply(screens(good.slice(0,-1)));},
    onUsage:(raw,phase)=>{receipts.push([raw,phase]);controller.abort();}});
  await assert.rejects(job,/aborted/);assert.equal(calls,1);assert.deepEqual(receipts,[[null,'translation']]);
});
test('planning receipt is distinct from the translation receipt',async()=>{
  const phases=[];
  await Core.restoreTokenBoundaries({apiBaseUrl:'https://fixture.invalid/v1',apiModel:'fixture',tokens:[{text:'test',start:0,end:400}],
    fetchImpl:async()=>({ok:true,status:200,json:async()=>({usage:{total_tokens:10},choices:[{message:{content:'{"semanticCutsAfter":["g0"]}'}}]})}),
    onUsage:(u,phase)=>phases.push(phase)});
  assert.deepEqual(phases,['plan']);
});
test('a local repair must still pass width and orphan checks after its only response',async()=>{
  for (const faulty of ['结束了'.repeat(11), '功率']) {
    const broken=good.slice();broken[3]='结束了'.repeat(11);
    const r=trial([screens(broken),screens([faulty])]);
    await assert.rejects(r.done,/screen coverage soft/);assert.equal(r.sent.length,2);
  }
});
test('repaired translation is soft-validated against untouched neighbors',async()=>{
  const text='这次实验已经结束了';
  const r=trial([screens([...good.slice(0,3),text,null]),screens([text])]);
  await assert.rejects(r.done,/重复/);assert.equal(r.sent.length,2);
});
test('full retry cannot bypass soft validation after an unknown ID',async()=>{
  const broken=good.slice();broken[3]='结束了'.repeat(11);
  const r=trial([[{from:'u99',text:'无效'}],screens(broken)]);
  await assert.rejects(r.done,/screen coverage soft/);assert.equal(r.sent.length,2);
});
test('soft validation exposes original piece ranges without discarding good screens',()=>{
  const pieces=water.map((sourceText,i)=>({alias:'u'+i,sourceText,tokenStart:i*9,tokenEnd:(i+1)*9,startMs:i*3000,endMs:(i+1)*3000}));
  const broken=good.slice();broken[3]='结束了'.repeat(11); const issues=[];
  const result=Core.parseScreenCoverageResponse(JSON.stringify({screens:screens(broken)}),pieces,{strictSoft:true,issues});
  assert.equal(result.length,5);assert.deepEqual(issues.map(({from,to})=>[from,to]),[[3,3]]);
});
test('repair abort propagates without a third request or a receipt for an unfinished body',async()=>{
  const abort=new AbortController();const broken=good.slice();broken[4]=null;
  const r=trial([screens(broken),()=>({ok:true,status:200,json:async()=>{abort.abort();return {usage:{total_tokens:9}};}})],{signal:abort.signal});
  await assert.rejects(r.done,/aborted/);assert.equal(r.sent.length,2);
  assert.deepEqual(r.receipts,[['translation',55]]);
});
test('Responses validation failure and successful missing usage each produce one receipt',async()=>{
  const receipts=[];
  const opts={apiBaseUrl:'https://fixture.invalid/v1',apiMode:'codex_responses',apiModel:'fixture',
    onUsage:(raw,phase)=>receipts.push([raw,phase]),fetchImpl:async()=>({ok:true,status:200,json:async()=>({status:'incomplete',usage:{total_tokens:7},output:[]})})};
  await assert.rejects(Core.chatCompletion(opts),/incomplete|Responses/);
  assert.deepEqual(receipts,[[{total_tokens:7},'translation']]);
  receipts.length=0;
  await Core.chatCompletion({...opts,apiMode:'chat_completions',fetchImpl:async()=>reply(screens(good))});
  assert.deepEqual(receipts,[[null,'translation']]);
});
test('malformed successful bodies and incomplete SSE still deliver exactly one receipt',async()=>{
  for (const [response,expected] of [
    [{ok:true,status:200,text:async()=>'{bad-json'},null],
    [{ok:true,status:200,text:async()=> 'event: response.incomplete\ndata: '+JSON.stringify({type:'response.incomplete',response:{status:'incomplete',usage:{total_tokens:8}}})+'\n\n'}, {total_tokens:8}],
  ]) {
    const receipts=[];
    await assert.rejects(Core.chatCompletion({apiBaseUrl:'https://fixture.invalid/v1',apiMode:'codex_responses',apiModel:'fixture',
      fetchImpl:async()=>response,onUsage:(raw,phase)=>receipts.push([raw,phase])}));
    assert.deepEqual(receipts,[[expected,'translation']]);
  }
});
test('planning invalid replies are charged once each, missing usage is null',async()=>{
  const receipts=[];let calls=0;
  await Core.restoreTokenBoundaries({apiBaseUrl:'https://fixture.invalid/v1',apiModel:'fixture',tokens:[{text:'test',start:0,end:400}], attempts:3,
    fetchImpl:async()=>({ok:true,status:200,json:async()=>({...(++calls===2?{}:{usage:{total_tokens:calls}}),choices:[{message:{content:JSON.stringify({semanticCutsAfter:[calls<3?'g99':'g0']})}}]})}),
    onUsage:(raw,phase)=>receipts.push([raw?.total_tokens??null,phase])});
  assert.deepEqual(receipts,[[1,'plan'],[null,'plan'],[3,'plan']]);assert.equal(calls,3);
});
