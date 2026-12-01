"use strict";
// Fixture-only clock advancement: leave production timers, cap and 250ms guard intact.
// Inject around the existing semantic translation fixture before isolated.js loads.
window.installWaitLifecycleFixture = function (Core, scenario, video, report) {
  if (scenario !== 'wait-deadlock' && !/^wait-(playing|paused)-/.test(scenario)) return;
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
