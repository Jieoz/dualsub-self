"use strict";
// Feed the existing replay's real popup listener after the happy-path assertions.
// No separate injection hook, mocked layout or extra network access.
const assert = require('node:assert/strict');
module.exports = async function checkAppearance(cdp, sessionId) {
  async function exercise() {
    const host = v.parentElement;
    v.pause();
    const send = (type, config) => new Promise(resolve => runtimeListener({type, config}, null, resolve));
    const save = async config => { if (!(await send('set-config', config)).ok) throw Error('save failed'); };
    const saved = (await send('export-srt')).units;
    const calls = () => report.events.filter(x => x.type === 'translation-start').length;
    const before = calls();
    host.style.height = '480px';
    host.insertAdjacentHTML('beforeend', '<button class="ytp-subtitles-button" aria-pressed="true">CC</button>' +
      '<div id="ytp-caption-window-container">ID only</div><div class="caption-window">CC</div>' +
      '<div id="immersive-translate-caption-window"></div>');
    const imt = host.querySelector('#immersive-translate-caption-window');
    imt.attachShadow({mode:'open'}).textContent = '第二层';
    document.body.insertAdjacentHTML('beforeend', '<div class="ytp-caption-window-container" id="outside">其他播放器</div>');
    function visible() {
      return ['.ytp-caption-window-container','#ytp-caption-window-container','.caption-window',
        '#immersive-translate-caption-window','.ytp-subtitles-button','#outside','.dualsub-renderer'].map(sel=>{
        const el=document.querySelector(sel);
        return !!(el?.getClientRects().length && getComputedStyle(el).visibility==='visible' && getComputedStyle(el).opacity!=='0');
      });
    }
    const active = visible();
    await save({hideNativeCaptions:false});
    const unmasked = visible();
    await save({hideNativeCaptions:true,fontSize:18,fontWeight:'400',fontFamily:'Arial',fontColor:'#ffffff',
      transFontSize:26,transFontFamily:'serif',transFontWeight:'700',transColor:'#ffdc66',lineGap:7,
      shadowColor:'#031829',shadowOpacity:75,background:true,backgroundColor:'#000033',backgroundOpacity:40,
      strokeColor:'#321432',strokeWidth:1.6,transOnTop:false});
    imt.replaceWith(imt.cloneNode(false));
    const masked = visible(), orig=host.querySelector('.dualsub-orig'), trans=host.querySelector('.dualsub-trans');
    const style=el=>getComputedStyle(el), pair=()=>[style(orig).fontSize, style(trans).fontSize];
    const sizes=pair(), details=[style(orig).fontFamily,style(trans).fontFamily,style(orig).fontWeight,style(trans).fontWeight,
      style(orig).color, style(trans).color, style(trans).backgroundColor,style(trans).textShadow,style(orig.parentElement).gap,
      style(orig).webkitTextStrokeWidth,style(trans).webkitTextStrokeColor,orig.parentElement.firstChild===orig];
    host.style.height='720px';
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const resized=pair();
    await save({showOriginal:false,transFontSize:0,transFontWeight:'',transFontFamily:'',shadowStrength:'none',background:false});
    const single = [style(orig).display,style(trans).fontSize,style(trans).fontFamily,style(trans).fontWeight,style(trans).textShadow,style(trans).backgroundColor];
    await save({showOriginal:true});
    const resumed=[!!orig.innerText,!!trans.innerText];
    // Save via the same paused listener; measure glyphs as well as the row boxes.
    function bounds() {
      const p = host.getBoundingClientRect();
      const rows = [orig, trans].map(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect(), box = el.getBoundingClientRect();
        if (!text.width || !text.height || text.left < p.left || text.right > p.right ||
            text.top < p.top || text.bottom > p.bottom || box.top < p.top || box.bottom > p.bottom) {
          throw Error(`clipped ${el.className}: ${JSON.stringify({text, box, player:p})}`);
        }
        return box;
      });
      return {top:Math.min(...rows.map(r => r.top)) - p.top, bottom:p.bottom - Math.max(...rows.map(r => r.bottom)),
        left:rows.map(r => r.left - p.left), right:rows.map(r => p.right - r.right)};
    }
    host.style.height = '480px';
    await save({subtitlePosition:'top', subtitleAlign:'left', bottomOffset:30, sideMargin:36,
      shadowStrength:'custom', shadowX:-3, shadowY:1, shadowBlur:5, background:true});
    const top = bounds(), shadow = style(trans).textShadow;
    await save({subtitlePosition:'middle', subtitleAlign:'center'});
    const middle = bounds();
    await save({subtitlePosition:'bottom', subtitleAlign:'right', bottomOffset:12, avoidControls:true});
    const controls = bounds();
    host.classList.add('ytp-autohide');
    const hiddenBar = bounds();
    host.classList.remove('ytp-autohide');
    const shownAgain = bounds();
    await save({avoidControls:false});
    const manual = bounds();
    host.style.height = '180px';
    host.style.width = '480px';
    for (const subtitlePosition of ['top', 'bottom']) {
      await save({subtitlePosition, bottomOffset:400, sideMargin:200, lineGap:24});
      bounds();
    }
    const positions = {top, shadow, middle, controls, hiddenBar, shownAgain, manual, paused:v.paused};
    const kept=JSON.stringify(saved)===JSON.stringify((await send('export-srt')).units);
    const delta=calls()-before;
    await save({enabled:false});
    return {active,unmasked,masked,sizes,details,resized,single,resumed,delta,kept,positions,disabled:visible(),cc:host.querySelector('button.ytp-subtitles-button').getAttribute('aria-pressed')};
  }
  const out=await cdp.send('Runtime.evaluate',{expression:`(${exercise})()`,returnByValue:true,awaitPromise:true},sessionId);
  if(out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
  const r=out.result.value, hidden=[false,false,false,false,true,true,true];
  assert.deepEqual(r.active,hidden,'default hides both CC formats and the second subtitle layer only in the current player');
  assert.deepEqual(r.unmasked,Array(7).fill(true),'must restore captions on a paused frame');
  assert.deepEqual(r.masked,hidden,'a new subtitle host must stay hidden');
  assert.deepEqual(r.sizes,['18px','26px']);
  assert.deepEqual(r.details.slice(0,7),['Arial','serif','400','700','rgb(255, 255, 255)','rgb(255, 220, 102)','rgba(0, 0, 51, 0.4)']);
  assert.match(r.details[7],/rgba\(3, 24, 41, 0.75\)/);
  assert.deepEqual(r.details.slice(8),['7px','1.6px','rgb(50, 20, 50)',true]);
  assert.deepEqual(r.resized,['27px','39px']);
  assert.deepEqual(r.single,['none','27px','Arial','400','none','rgba(0, 0, 0, 0)']);
  assert.deepEqual(r.resumed,[true,true]);assert.equal(r.delta,0);assert.equal(r.kept,true);
  assert.deepEqual(r.disabled,[true,true,true,true,true,true,false]);assert.equal(r.cc,'true');
  const {top, shadow, middle, controls, hiddenBar, shownAgain, manual, paused} = r.positions;
  assert.equal(paused,true);
  assert.equal(top.top,30);
  assert.ok(top.left[0] >= 36 && Math.abs(top.left[0]-top.left[1]) < 1);
  assert.match(shadow,/rgba\(3, 24, 41, 0.75\) -3px 1px 5px/);
  assert.ok(Math.abs(middle.top-middle.bottom) < 1 && middle.left.every((x,i)=>Math.abs(x-middle.right[i]) < 1));
  assert.ok(controls.right[0] >= 36 && Math.abs(controls.right[0]-controls.right[1]) < 1);
  assert.ok(controls.bottom >= 64);
  assert.equal(hiddenBar.bottom,12);
  assert.equal(shownAgain.bottom,controls.bottom);
  assert.equal(manual.bottom,12);
};
