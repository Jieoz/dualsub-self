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
test('a period-only answer must be healed before strict export and cache reload',async()=>{
  const src=['This is a label.', 'Four ideas.', 'Now we continue.'];
  const cues=cuesOf(src);
  const t=trial([screens(['这是标签','。','现在继续']),screens(['四个想法。'])],{cues});
  const result=await t.done;
  assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,[src[1]]);
  const cached=Core.materializeReadableSemanticUnits(result.segments,cues,{requireIntegrity:true});
  assert.deepEqual(cached.map(u=>u.translation),['这是标签','四个想法','现在继续']);
  assert.match(Core.buildSrt(cached,{mode:'bilingual_trans_top',requireTranslations:true}),/四个想法/);
  assert.equal(Core.validateChineseDisplayUnit('。。。').ok,false);
  await assert.rejects(trial([screens(['这是标签','。','现在继续']),screens(['。'])],{cues}).done,/screen coverage/);
});
test('a shifted condition crossing a sentence boundary retries the block without guessing new ids',async()=>{
  const src=['recognizing images','as distinct ideas.', 'But if I told you','hey sit down and write for me a program','that takes in a grid of','pixels like this.'];
  const cues=cuesOf(src);
  const shifted=screens(['把图像识别为独立的概念','但如果我告诉你','坐下来给我写个程序','它接收一个由','像素组成的网格']);
  shifted.at(-1).to='u5';
  const good=[{from:'u0',to:'u1',text:shifted[0].text},{from:'u2',text:shifted[1].text},
    {from:'u3',text:shifted[2].text},{from:'u4',to:'u5',text:'接收这样的像素网格'}];
  const t=trial([shifted,good],{cues});const result=await t.done;
  assert.deepEqual(t.receipts.map(r=>r[0]),['translation','retry']);
  assert.deepEqual(t.sent[1].text,src);assert.match(t.sent[1].system,/条件.*跨句/);
  assert.deepEqual(result.units.map(u=>[u.startMs,u.translation]),good.map((r,i)=>[[0,6000,9000,12000][i],r.text]));
  await assert.rejects(trial([shifted,shifted],{cues}).done,/条件.*跨句/);
  const also=trial([shifted],{cues:cuesOf([src[0],'if we have the time.',...src.slice(2)])});
  await also.done;assert.equal(also.sent.length,1);
  const implicit=trial([good.map((r,i)=>i===1?{...r,text:'但我现在请你'}:r)],{cues});
  await implicit.done;assert.equal(implicit.sent.length,1);
});
test('a per-neuron bias cannot silently become a per-connection bias from a nearby antecedent',async()=>{
  const src=['Every neuron in the next layer','has many connections','and each has its own weight.', 'Also each one has some bias','added to the weighted sum.'];
  const wrong=['下一层每个神经元','都有许多连接','每个连接都有自己的权重','此外，每个连接还有偏置','加到加权和上'];
  const good=['每个神经元还有一个偏置','加到加权和上'];
  const t=trial([screens(wrong),screens(good)],{cues:cuesOf(src)});
  const result=await t.done;assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,src.slice(3));
  assert.match(t.sent[0].system,/神经元.*偏置/);assert.match(t.sent[1].system,/神经元/);
  assert.deepEqual(result.units.map(u=>u.translation).slice(-2),good);
  await assert.rejects(trial([screens(wrong),screens(wrong.slice(3))],{cues:cuesOf(src)}).done,/bias owner/);
  // The nearest possible antecedent is a connection, so a bare pronoun still misleads.
  const unclear=['而且每个都有一个偏置',good[1]];
  await assert.rejects(trial([screens(wrong),screens(unclear)],{cues:cuesOf(src)}).done,/bias owner/);
  const ambiguous=trial([screens([...wrong.slice(0,3),...unclear]),screens(good)],{cues:cuesOf(src)});
  const resolved=await ambiguous.done;assert.equal(ambiguous.sent.length,2);
  assert.deepEqual(resolved.units.map(u=>u.translation).slice(-2),good);
  assert.match(ambiguous.sent[1].system,/明确.*神经元/);
  for(const changed of [[...src.slice(0,3),'Also each connection has some bias',src[4]],
    ['In this alternative setup','we measure the connections',...src.slice(2)]]) {
    const explicit=trial([screens(wrong)],{cues:cuesOf(changed)});await explicit.done;assert.equal(explicit.sent.length,1);
  }
});
test('recheck the two adjacent screens when a neural parameter moved off its source',async()=>{
  const src=['Consider all the neurons in this layer', 'and each one of', 'those 784 connections has','its own weight associated with it.'];
  const bad=[{from:'u0',text:'看看这一层的所有神经元'},{from:'u1',to:'u2',text:'这784条连接各有自己的权重'},{from:'u3',text:'与之对应'}];
  const fix=[{from:'u0',to:'u1',text:'这784条连接各自都有'},{from:'u2',text:'对应的权重'}];
  const t=trial([bad,fix],{cues:cuesOf(src)});const out=await t.done;
  assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,src.slice(1));
  assert.deepEqual(out.units.map(u=>[u.startMs,u.translation]),[[0,bad[0].text],[3000,fix[0].text],[9000,fix[1].text]]);
  assert.match(t.sent[1].system,/权重/);
  const wrong=trial([bad,fix.map((p,i)=>({...p,text:bad[i+1].text}))],{cues:cuesOf(src)});
  await assert.rejects(wrong.done,/misplaced parameter/);assert.equal(wrong.sent.length,2);
  const plain=trial([bad],{cues:cuesOf(['Consider the links between the sites',...src.slice(1)])});
  await plain.done;assert.equal(plain.sent.length,1);
  const delayed=trial([screens(['神经元的这个值','称为偏置，用来改变激活程度']),screens(['神经元的这个偏置','用来改变激活程度'])],
    {cues:cuesOf(['The bias of this neuron','changes the activation threshold.'])});
  await delayed.done;assert.equal(delayed.sent.length,2);
  const twice=trial([bad],{cues:cuesOf([src[0],src[1],'those weights has',src[3]])});
  await twice.done;assert.equal(twice.sent.length,1);
});
test('a local gap fill cannot legitimize an early neural parameter by repeating it', async()=>{
  const cues=cuesOf(['Each neuron has inputs.', 'Each of these connections has', 'its own weight associated with it.']);
  const early=screens(['每个神经元都有输入','每条连接都有自己的权重','它自身对应的权重']);
  const fix=screens(['这些连接每一条','都有自己的权重']);
  const t=trial([early,fix],{cues}); const result=await t.done;
  assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,cues.slice(1).map(x=>x.content));
  assert.deepEqual(result.units.map(u=>u.translation).slice(1),fix.map(x=>x.text));
  await assert.rejects(trial([early.slice(0,2),screens([early[2].text])],{cues}).done,/misplaced parameter/);
  const other=cuesOf(['Add it to the weighted sum','before squishing it with the sigmoid.']);
  const bad=screens(['加到加权和上，再用 sigmoid 函数','把结果压缩']);
  await assert.rejects(trial([bad,bad],{cues:other}).done,/misplaced parameter/);
  const clean=trial([screens(['加到加权和上','再用 sigmoid 函数压缩'])],{cues:other});await clean.done;
  assert.equal(clean.sent.length,1);
});
test('when addition spans screens only the second names the weighted sum',async()=>{
  const a=['A neuron has a bias.', 'An extra value that you add', 'on to the weighted sum', 'before applying the sigmoid.'];
  const bad=screens(['神经元有一个偏置','也就是加到加权和上的另一个数','在加权和上','再通过 sigmoid 函数压缩']);
  const fixed=screens(['也就是一个额外的数','加到加权和上']);
  const t=trial([bad,fixed],{cues:cuesOf(a)});const result=await t.done;
  assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,a.slice(1,3));
  assert.deepEqual(result.units.slice(1,3).map(x=>x.translation),fixed.map(q=>q.text));
  assert.match(t.sent[1].system,/weighted sum.*加权和/);
  await assert.rejects(trial([bad,screens(bad.slice(1,3).map(q=>q.text))],{cues:cuesOf(a)}).done,/misplaced parameter/);
  const split=trial([screens(['再把这个数加到加权和上','之后才继续计算'])],{cues:cuesOf(['add this to the weighted','sum before going on.'])});
  await split.done;assert.equal(split.sent.length,1);
});
test('a connective alone cannot cover the object before a trailing transition',async()=>{
  for(const [a,b,object] of [
    ['of yours resolves these as representing','the same idea while at the same time','同一个概念'],
    ['We classify these samples as','a new group while also','一个新组'],
  ]) {
    const cues=cuesOf(['Look closely.',a,b]);
    const bad=screens(['仔细观察','把它们归为'+object,'同时又，']);
    const fixed=screens(['把它们归为',object+'，同时又']);
    const t=trial([bad,fixed],{cues});const r=await t.done;
    assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,[a,b]);
    assert.deepEqual(r.units.map(u=>u.translation),['仔细观察',...fixed.map(p=>p.text)]);
    assert.deepEqual(r.units.map(u=>u.startMs),cues.map(q=>q.start));
    assert.match(t.sent[1].system,/宾语.*连接/);
    await assert.rejects(trial([bad,screens(bad.slice(1).map(p=>p.text))],{cues}).done,/connector only/);
  }
  const literal=trial([screens(['这些例子代表同一个概念','与此同时'])],{cues:cuesOf(['These examples represent the same idea','while at the same time'])});
  await literal.done;assert.equal(literal.sent.length,1);
});
test('a result complement repeated as a short suffix is checked against both source spans',async()=>{
  for(const [source,bad,good] of [
    [['recognizing other images','as their own distinct ideas.'],['把其他图像识别为不同的概念','并将它们视为各自独立的概念。'],['把其他图像识别为','各自独立的概念']],
    [['They classified several samples','as different species.'],['他们把几个样本归为不同物种','即不同的物种'],['他们把几个样本归为','不同的物种']]
  ]) {
    const cues=cuesOf(source);const t=trial([screens(bad),screens(good)],{cues});
    const v=await t.done;assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,source);
    assert.deepEqual(v.units.map(u=>u.translation),good);
    const ok=trial([screens(good)],{cues});await ok.done;assert.equal(ok.sent.length,1);
    await assert.rejects(trial([screens(bad),screens(bad)],{cues}).done,/result complement/);
  }
  const repeated=trial([screens(['把这种物种归为入侵物种','也就是外来物种'])],{cues:cuesOf(['classify this species as an invasive species','as opposed to a native species.'])});
  await repeated.done;assert.equal(repeated.sent.length,1);
});
test('repair an early subject or method in an indirect question but allow a pronoun and a real repetition',async()=>{
  const src=['So the weights tell you what pixel pattern','this neuron in the second','layer is picking up on'];
  const pair=(a,b)=>[{from:'u0',text:a},{from:'u1',to:'u2',text:b}];
  const shifted=pair('所以，权重告诉你，这个神经元识别的是哪种像素模式','它位于第二层');
  const fixed=pair('权重告诉你哪种像素模式','会被第二层的这个神经元识别');
  const t=trial([shifted,fixed],{cues:cuesOf(src)});const result=await t.done;
  assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,src);
  assert.deepEqual(result.units.map(u=>u.translation),fixed.map(r=>r.text));
  assert.match(t.sent[1].system,/主语/);
  for(const clean of [fixed,pair('权重揭示了它识别哪种像素模式','这里指第二层的这个神经元')]) {
    const ok=trial([clean],{cues:cuesOf(src)});await ok.done;assert.equal(ok.sent.length,1);
  }
  const again=trial([shifted],{cues:cuesOf(['The neuron tells us what pixel pattern',...src.slice(1)])});await again.done;assert.equal(again.sent.length,1);
  const cues=cuesOf(['How does this network learn the appropriate','weights and biases just by looking at data?']);
  const wrong=screens(['这个网络只看数据，是怎么学会合适的','权重和偏置的？']);
  const good=screens(['这个网络如何学会合适的','权重和偏置，仅靠观察数据吗？']);
  const m=trial([wrong,good],{cues});await m.done;assert.equal(m.sent.length,2);
  const already=trial([wrong],{cues:cuesOf(['How can the network use data to learn',cues[1].content])});await already.done;assert.equal(already.sent.length,1);
});
test('a local repair keeps the biological sense of firing from the same sentence',async()=>{
  const src=['The sensory cells','that are firing now','are different from the ones','firing when we see 3.'];
  const wrong=screens(['这些感觉细胞','正在被激活','与看到3时活跃的细胞','很不一样']);
  const fixed=screens(['与另一组细胞不同','后者在看到3时被激活']);
  const t=trial([wrong,fixed],{cues:cuesOf(src)});
  const result=await t.done;assert.equal(t.sent.length,2);
  assert.deepEqual(t.sent[1].text,src.slice(2));
  for(const s of t.sent)assert.match(s.system,/firing.*激活/);
  assert.deepEqual(result.units.slice(-2).map(u=>u.translation),fixed.map(s=>s.text));
  for(const sentence of ['They are firing clay.', 'The camera flash is firing.','The firing squad waits.']) {
    const x=trial([screens(['这是另一个场景'])],{cues:cuesOf([sentence])});
    await x.done;assert.doesNotMatch(x.sent[0].system,/firing.*激活/);
  }
});
test('a comparison and its numbered referent cannot trade screens',async()=>{
  const cues=cuesOf(['are very different from the ones','firing when you see this 3.']);
  const wrong=screens(['和你看到这个3时','正在活动的那些细胞大不相同']);
  const good=screens(['与另一组细胞大不相同','后者在你看到这个3时活跃']);
  const t=trial([wrong,good],{cues});await t.done;assert.equal(t.sent.length,2);
  assert.deepEqual(t.sent[1].text,cues.map(c=>c.content));
  assert.match(t.sent[1].system,/共2屏.*u1/);
  assert.doesNotMatch(t.sent[1].system,/比较不拆散/);
  assert.deepEqual(JSON.parse(t.sent[1].system.match(/\{"screens":\[.*\]\}$/)[0]).screens,screens(['…','…']));
  await assert.rejects(trial([wrong,good.slice(0,1)],{cues}).done,/missing translation/);
  const clean=trial([good],{cues});await clean.done;assert.equal(clean.sent.length,1);
  const again=trial([screens(['这3个数和别的数不同','看看这个3'])],{cues:cuesOf(['These 3 numbers are different from','what you see here in this 3.'])});
  await again.done;assert.equal(again.sent.length,1);
});
test('reading-time joins do not insert a comma after an attributive particle',async()=>{
  // The track marks its sentence end separately: the displayed source is exactly 52 columns.
  const raw=['or even learn what the right','subcomponents should be'];
  const zh=['甚至怎么学会正确的','子部件应该是什么样'];
  const cues=cuesOf(raw);cues[0].end=cues[1].start=1494;cues[1].end=2241;
  const t=trial([screens(zh)],{cues});const res=await t.done;
  assert.equal(t.sent.length,1);assert.deepEqual(res.segments.map(s=>s.translation),zh);
  for(const v of [res.units,Core.materializeReadableSemanticUnits(res.segments,cues,{requireIntegrity:true})]){
    assert.deepEqual(v.map(u=>u.translation),[zh.join('')]);
    assert.equal(v[0].startMs,0);assert.equal(v[0].endMs,2241);
    assert.ok(Core.buildSrt(v,{mode:'bilingual_trans_top',requireTranslations:true}).includes(zh.join('')));
  }
  const merge=(a,b)=>Core.mergeUnreadableUnits([
    {originalText:a,translation:'这是真的',startMs:0,endMs:1500},
    {originalText:b,translation:'不过还需核实',startMs:1500,endMs:1900}]);
  assert.deepEqual(merge('It is true,','but check it.').map(u=>u.translation),['这是真的，不过还需核实']);
  assert.deepEqual(merge('It is true','but check it.').map(u=>u.translation),['这是真的，不过还需核实']);
});
test('an inverted of-complement is retranslated with its head, without changing either clock', async()=>{
  const src=['I hardly need to explain','the relevance and importance','of machine learning and neural networks'];
  const cues=cuesOf(src); cues[1].end=cues[2].start=3966; cues[2].end=5480;
  const proper=['我几乎不用解释','有多相关、多重要','说的是机器学习和神经网络'];
  for(const misplaced of [['它的意义和重要性','指的是机器学习和神经网络'],['它的相关性和重要性','指的是机器学习和神经网络'],['它们的相关性和重要性','指的是机器学习和神经网络'],['机器学习和神经网络','指的是什么了'],['机器学习和神经网络的重要性','以及它们的相关性'],['机器学习和神经网络的相关性与重要性','有多大'],['机器学习和神经网络','为何相关、为何重要']]) {
    const t=trial([screens([proper[0],...misplaced]),screens(proper.slice(1))],{cues});
    const result=await t.done;
    assert.equal(t.sent.length,2);
    assert.deepEqual(t.sent[1].text,src.slice(1));
    assert.match(t.sent[0].system,/u1.*8字.*u2/);
    assert.match(t.sent[0].system,/省略回指代词/);
    assert.match(t.sent[1].system,/u0.*8字.*u1/);
    for(const call of t.sent){
      assert.match(call.system,/说的是/);
      assert.doesNotMatch(call.system,/指的是/,'an attribute is not the definition of its object');
    }
    assert.deepEqual(result.units.map(u=>[u.startMs,u.translation]),proper.map((s,i)=>[cues[i].start,s]));
  }
  const clean=trial([screens(proper)],{cues});await clean.done;assert.equal(clean.sent.length,1);
  // An empty referent is not a translation of two named objects, even if the head fits.
  const paired=cuesOf(['Compare','the costs and benefits','of wind farms and solar power stations']);
  for (const empty of ['指的是什么','说的就是它们。','指的是']) {
    const test=trial([screens(['我们来比较','风能与太阳能',empty]),screens(['成本和收益','说的是风电场和太阳能电站'])],{cues:paired});
    await test.done;assert.equal(test.sent.length,2);assert.deepEqual(test.sent[1].text,paired.slice(1).map(q=>q.content));
  }
  const literal=trial([screens(['首先请解释一下','实用性和局限性','指的是什么'])],{cues:cuesOf(['First explain to us','the usefulness and limitations','of what we have learned and discovered'])});
  await literal.done;assert.equal(literal.sent.length,1);
  const unrelated=trial([screens(['先确定','共同承担的责任和权利','相关的公司和组织有哪些'])],{cues:cuesOf(['First identify','the shared responsibilities and rights','of the companies and organizations'])});
  await unrelated.done;assert.equal(unrelated.sent.length,1);
});
test('a split verb and double subject need paired repair, not a gap or a guessed replacement', async()=>{
  const src=['and outputs a single number between 0 and 10 telling', 'you what it thinks the digit is'];
  const correct=['然后输出一个0到10之间的数字','表示它认为这是哪个数字'];
  const t=trial([screens(['然后输出一个0到10之间的数字，告诉','你它认为这是什么数字']),screens(correct)],{cues:cuesOf(src)});
  const result=await t.done;
  assert.equal(t.sent.length,2);assert.deepEqual(t.sent[1].text,src);
  assert.deepEqual(result.units.map(x=>x.translation),correct);
  const ok=trial([screens(['这件事我一定会告诉你','你认为哪个数字更准确？'])],{cues:cuesOf(['I will definitely tell you.', 'What number do you think is more accurate?'])});
  await ok.done; assert.equal(ok.sent.length,1);
});
test('the actual translation request disambiguates scope and technical terms only with context', async()=>{
  const src=['Every other neuron has a weight.', 'Each neuron also has a bias.'];
  const t=trial([screens(['其余每个神经元都有权重','每个神经元还有偏置'])],{cues:cuesOf(src)});
  await t.done;assert.match(t.sent[0].system,/其余.*每隔|每隔.*其余/);assert.match(t.sent[0].system,/偏置/);
  const control=trial([screens(['他每隔一天就写一篇文章','报道有偏见'])],{cues:cuesOf(['He writes every other day.', 'The report shows bias.'])});
  await control.done;assert.doesNotMatch(control.sent[0].system,/偏置/);
});
test('a legal screen hint must avoid isolating of-complements and a stranded conjunction',async()=>{
  const source=['That way going from the third layer','to the last one','just requires','learning which combination','of subcomponents','corresponds to which digits.', 'I think I hardly need to motivate','the relevance','and importance','of machine learning and neural networks.'];
  const times=cuesOf(source);
  const t=trial([[{from:'u0',text:'这样从第三层'},{from:'u1',to:'u2',text:'到最后一层就只需'},
    {from:'u3',to:'u4',text:'学会哪些子部件组合'},{from:'u5',text:'对应哪些数字'},
    {from:'u6',text:'我想我不必多说'},{from:'u7',to:'u8',text:'有多相关、多重要'},{from:'u9',text:'这里说的是机器学习与神经网络'}]],{cues:times});
  await t.done;assert.equal(t.sent.length,1);
  assert.match(t.sent[0].system,/u0\|u1-u2\|u3-u4\|u5\|u6\|u7-u8\|u9/);
});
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
test('short Japanese responses are complete utterances, not four-word fragments',async()=>{
  const cues=cuesOf(['こんにちは.', 'おそうか.', 'いいですね.', 'はそうですね.', 'そうですか.']);
  const lines=['你好','是吗','不错','是啊','是吗'];
  const r=trial([screens(lines)],{cues});
  const out=await r.done;
  assert.equal(r.sent.length,1);
  assert.deepEqual(out.units.map(u=>u.translation),lines);
  assert.deepEqual(out.units.map(u=>[u.startMs,u.endMs]),cues.map(c=>[c.start,c.end]));
});
test('a reply cannot excuse a missing object, wrong reaction, negation or continuation',async()=>{
  for (const [source,text] of [['今日は魚を食べました.','是啊'],['いいですね.','功率'],['よくないですね.','不错'],['いいですね','好啊'],['What we really need.','好啊']]) {
    const cues=cuesOf([source]);const bad=screens([text]);
    const r=trial([bad,bad,bad],{cues});
    await assert.rejects(r.done,/只剩|半个词组/);
  }
});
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
