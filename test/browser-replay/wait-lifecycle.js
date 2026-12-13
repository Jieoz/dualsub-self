"use strict";
// Fixture-only clock advancement: leave production timers, cap and 250ms guard intact.
// Inject around the existing semantic translation fixture before isolated.js loads.
window.installWaitLifecycleFixture = function (Core, scenario, video, report, sendMessage) {
  const disable = scenario.startsWith('wait-disable-');
  const replace = scenario.startsWith('wait-replace-');
  if (scenario !== 'wait-deadlock' && !/^wait-(playing|paused)-/.test(scenario) && !disable && !replace) return;
  report.waitLifecycle = true;
  const initialPaused = video.paused;
  const autoplay = scenario.includes('-autoplay-');
  const success = scenario.endsWith('-success');
  const deadlock = scenario === 'wait-deadlock';
  const realNow = Date.now.bind(Date), started = realNow();
  let offset = 0, requested = 0;
  Date.now = () => realNow() + offset;
  const translate = Core.translateContextBlock, releases = [];
  Core.translateContextBlock = opts => {
    requested++;
    if (deadlock || (success && !autoplay)) return translate(opts);
    return new Promise((resolve, reject) => {
      releases.push(() => translate(opts).then(resolve, reject));
    });
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const snapshot = () => ({paused: video.paused, plays: report.playCalls,
    pauses: report.pauseCalls, elapsed: Date.now() - started,
    retrying: document.querySelector('.dualsub-renderer')?.dataset.capRetrying || ''});
  const poll = async predicate => {
    const end = performance.now() + 4000;
    while (performance.now() < end) {
      if (predicate()) return;
      await sleep(50);
    }
    throw new Error('wait lifecycle fixture prerequisite timed out: ' + scenario);
  };
  report.waitChecks = {initialPaused};
  (async () => {
    await poll(() => requested > 0);
    await sleep(450);
    if (disable) {
      report.waitChecks.beforeDisable = snapshot();
      const reply = await sendMessage({type:'set-config',config:{enabled:false}});
      await sleep(750); // Observe three actual guard ticks after real runtime teardown.
      report.waitChecks.afterDisable = {...snapshot(),ok:reply.ok,
        rendererRemoved:!document.querySelector('.dualsub-renderer'),
        nativeRestored:!document.querySelector('.html5-video-player').classList.contains('dualsub-hide-native-captions')};
      return;
    }
    if (replace) {
      const replacement = document.createElement('video'); replacement.className=video.className;
      let paused=scenario.includes('-paused-'), plays=0, pauses=0;
      Object.defineProperty(replacement,'paused',{get:()=>paused});
      Object.defineProperty(replacement,'currentTime',{get:()=>.2});
      replacement.play=()=>{plays++;paused=false;replacement.dispatchEvent(new Event('play'));replacement.dispatchEvent(new Event('playing'));return Promise.resolve();};
      replacement.pause=()=>{pauses++;paused=true;replacement.dispatchEvent(new Event('pause'));};
      video.replaceWith(replacement);
      // A saved key change drives the actual production bindVideo branch without a new timeline.
      await sendMessage({type:'set-config',config:{apiKey:'synthetic-replacement'}});
      await sleep(750);
      report.waitChecks.afterReplace={paused,plays,pauses};
      offset=121000; await sleep(2500);
      report.waitChecks.afterReplaceCap={paused,plays,pauses};
      await replacement.play(); await sleep(500);
      report.waitChecks.afterReplaceUserPlay={paused,plays,pauses};
      return;
    }
    if (autoplay) {
      await video.play();
      await poll(() => video.paused);
      report.waitChecks.guard = snapshot();
    }
    if (success) {
      releases.forEach(release => release());
      await poll(() => report.events.some(event => event.type === 'translation-ready'));
      await sleep(500);
      report.waitChecks.afterSuccess = snapshot();
    } else {
      offset = 35000;
      await sleep(2300);
      report.waitChecks.beforeCap = snapshot();
      // The failing-endpoint scenario must really retry, not just hold one request.
      if (deadlock) await poll(() => requested >= 2);
      report.waitChecks.requestsBeforeCap = requested;
      offset = 121000;
      await sleep(2500);
      report.waitChecks.afterCap = snapshot();
    }
    if (initialPaused && !autoplay) {
      await video.play();
      await sleep(500); // Exceed a guard tick: an expired guard must not recapture play.
      report.waitChecks.afterUserPlay = snapshot();
    }
  })().catch(error => report.errors.push(String(error.stack || error))).finally(() => {
    report.finished = true;
  });
};
