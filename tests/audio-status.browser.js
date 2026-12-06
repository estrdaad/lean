/* Playwright browser_run_code filename; isolated iPhone-sized context and mocked server. */
async (hostPage) => {
  const context = await hostPage.context().browser().newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const page = await context.newPage();
  let stage = 'startup';
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  let audioRequests = 0, source = 'HIT', fail = false, stall = false, statusOffline = false;
  const usage = {chirpMonthlyChars:4000,chirpMonthlyCap:900000,chirpDailyChars:1000,chirpDailyCap:30000,geminiTtsDailyRequests:7,geminiTtsDailyCap:30};
  const rate = 8000, wav = Buffer.alloc(44 + rate * 30 * 2);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
  await context.route('**/firebase-config.js', r=>r.fulfill({body:'window.READER_FIREBASE_CONFIG=null;',contentType:'text/javascript'}));
  await context.route('**/*workers.dev/**', async route => {
    if (route.request().url().endsWith('/audio-cache-status')) return route.fulfill({json:{available:true,cached:route.request().postDataJSON().hashes.map(()=>true)}});
    if (route.request().url().endsWith('/status')) return statusOffline ? route.abort() : route.fulfill({json:{usage,kvPersistent:true,secretsConfigured:{googleTts:true,gemini:true}}});
    audioRequests++;
    if (stall) { await new Promise(r=>setTimeout(r,500)); try { await route.fulfill({body:wav,contentType:'audio/wav'}); } catch {} return; }
    if (fail) return route.fulfill({status:503,json:{error:'Service unavailable'}});
    return route.fulfill({body:wav,contentType:'audio/wav',headers:{'x-cache':source,'x-tts-engine':'chirp3','access-control-expose-headers':'x-cache, x-tts-engine'}});
  });
  try {
    await page.goto(new URL('/?book=lean-startup&edition=audio', hostPage.url()).href);
    await page.waitForFunction(()=>window.ReaderVoice && !document.getElementById('audio-edition').hidden);
    await page.waitForFunction(()=>window.ReaderVoice.quota.usage?.geminiTtsDailyRequests === 7);
    check((await page.locator('#ae-quota-gemini').textContent()).includes('٢٣'), 'Server remaining Gemini requests missing');
    check((await page.locator('#ae-quota-chirp').textContent()).includes('٢٩٬٠٠٠'), 'Server remaining characters missing');
    check((await page.locator('#ae-quota-reset').textContent()).includes('03:00'), 'Reset time missing');
    await page.locator('#ae-play').click();
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    await page.waitForFunction(()=>document.getElementById('ae-source').textContent.includes('الخادم'));
    check(await page.evaluate(()=>window.ReaderVoice.snapshot.source==='cloud-cache'), 'Cloud cache source missing');
    await page.locator('#ae-play').click();
    const before=audioRequests;
    await page.reload();
    await page.waitForFunction(()=>window.ReaderVoice && !document.getElementById('audio-edition').hidden);
    await page.locator('#ae-play').click();
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    check(audioRequests===before, 'Cached audio was generated/requested again');
    check(await page.evaluate(()=>window.ReaderVoice.snapshot.source==='cache'), 'Device cache source missing');
    stage = 'resume';
    // Resuming at time zero must keep the original audio URL, not install a silent WAV.
    await page.evaluate(()=>{window.ReaderVoice.pause();window.ReaderVoice.seek(0);window.__audioURL=document.querySelector('audio').src;});
    await page.locator('#ae-play').click();
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    check(await page.evaluate(()=>document.querySelector('audio').src===window.__audioURL), 'Resume replaced the audio with silence');
    stage = 'seek';
    // Live rendering must not steal the thumb during an iPhone timeline drag.
    await page.locator('#ae-seek').dispatchEvent('pointerdown');
    await page.locator('#ae-seek').evaluate(e=>e.value='12');
    await page.waitForTimeout(1100);
    check(await page.locator('#ae-seek').inputValue()==='12', 'Timeline jumps while dragging');
    await page.locator('#ae-seek').dispatchEvent('pointerup');
    await page.locator('#ae-play').click();
    source='MISS';
    const chapters=await page.evaluate(()=>window.ReaderVoice.chapters);
    await page.evaluate(id=>window.ReaderVoice.playChapter(id),chapters[1].id);
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    check(await page.evaluate(()=>window.ReaderVoice.snapshot.source==='network'), 'New synthesis source missing');
    // Opening audio from the text reader must not leave its global swipe handler active.
    await page.evaluate(()=>ReaderSettings.open('audio'));
    await page.locator('#settings-audio [data-action="close"]').click();
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>document.getElementById('reader-column-window').clientHeight>0);
    await page.evaluate(()=>{window.LibbyApp.goToPage(20);window.AudioEdition.open();});
    const textPage=await page.evaluate(()=>window.LibbyApp.state.currentPage);
    await page.locator('.ae-main').evaluate(element=>{
      const touch=(x,y)=>({identifier:1,target:element,clientX:x,clientY:y,pageX:x,pageY:y,screenX:x,screenY:y});
      element.dispatchEvent(new TouchEvent('touchstart',{bubbles:true,touches:[new Touch(touch(100,300))]}));
      element.dispatchEvent(new TouchEvent('touchmove',{bubbles:true,cancelable:true,touches:[new Touch(touch(220,310))]}));
      element.dispatchEvent(new TouchEvent('touchend',{bubbles:true,changedTouches:[new Touch(touch(220,310))]}));
    });
    check(await page.evaluate(()=>window.LibbyApp.state.currentPage)===textPage,'Audio swipe turned a text page');
    stage = 'timeout';
    // A hanging request must return control and expose an explicit retry.
    await page.evaluate(()=>{const timeout=window.setTimeout;window.setTimeout=(fn,delay,...args)=>timeout(fn,delay===45000?80:delay,...args);});
    stall=true;
    await page.evaluate(id=>window.ReaderVoice.playChapter(id),chapters[2].id);
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='error');
    await page.waitForSelector('#ae-retry:not([hidden])');
    check((await page.locator('#ae-usage-status').textContent()).includes('تأخر'), 'Timeout explanation missing');
    stall=false;fail=false;
    await page.locator('#ae-retry').click();
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    check(await page.evaluate(id=>window.ReaderVoice.snapshot.chapterId===id,chapters[2].id), 'Retry lost the selected chapter');
    stage = 'autoplay';
    // Simulate Safari refusing automatic play after the async server response.
    await page.evaluate(()=>{const play=HTMLMediaElement.prototype.play;window.__denyOne=true;HTMLMediaElement.prototype.play=function(){if(window.__denyOne&&this.src.startsWith('blob:')){window.__denyOne=false;return Promise.reject(new DOMException('Blocked','NotAllowedError'));}return play.call(this);};});
    await page.evaluate(id=>window.ReaderVoice.playChapter(id),chapters[3].id);
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='error');
    await page.waitForSelector('#ae-retry:not([hidden])');
    await page.locator('#ae-retry').click();
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    stage = 'continuation';
    // Completing a resumed clip still advances: the completion handler survived the denial.
    await page.evaluate(()=>window.ReaderVoice.seek(29.9));
    await page.waitForFunction(id=>window.ReaderVoice.snapshot.chapterId!==id||window.ReaderVoice.snapshot.part>0,chapters[3].id);
    stage='quota-offline';statusOffline=true;
    await page.evaluate(()=>ReaderSettings.open('audio'));
    await page.locator('[data-settings-tab=services]').click();
    await page.locator('#settings-usage>summary').click();
    await page.locator('[data-action="refresh-quota"]').click();
    await page.waitForFunction(()=>window.ReaderVoice.quota.stale);
    await page.waitForFunction(()=>document.getElementById('ae-quota-freshness').textContent.includes('آخر رصيد معروف'));
    check((await page.locator('#ae-quota-gemini').textContent()).includes('٢٣'), 'Offline mode discarded last known balance');
    stage='private-storage'; statusOffline=false;source='HIT';
    await page.addInitScript(()=>{const open=indexedDB.open.bind(indexedDB);indexedDB.open=(name,...args)=>{if(name==='goog-reader-tts-cache-v1')throw new DOMException('Unavailable','SecurityError');return open(name,...args);};});
    await page.reload();
    await page.waitForFunction(()=>window.ReaderVoice&&!document.getElementById('audio-edition').hidden);
    await page.locator('#ae-play').click();
    await page.waitForFunction(()=>window.ReaderVoice.snapshot.phase==='playing');
    check(await page.evaluate(()=>window.ReaderVoice.snapshot.storageAvailable===false),'Unavailable storage was not detected');
    await page.evaluate(()=>ReaderSettings.open('audio'));
    await page.locator('[data-settings-tab=services]').click();
    await page.locator('#settings-usage>summary').click();
    check(await page.locator('#ae-storage').isVisible(),'Missing storage explanation');
    check(await page.evaluate(()=>window.ReaderVoice.snapshot.source==='cloud-cache'),'Unavailable device storage prevented cloud reuse');
    check(errors.length===0,errors.join('\n'));
    return {passed:true,audioRequests,checks:['server balance and reset time','cloud cache provenance','local reuse without network','new generation provenance','resume at zero','timeline drag','audio swipes isolated from text reader','bounded download and retry','Safari autoplay recovery and continuation','stale quota labeling','unavailable Safari storage'],errors};
  } catch(error) { throw new Error(stage + ': ' + error.message + ' ' + JSON.stringify(await page.evaluate(()=>({phase:window.ReaderVoice?.snapshot.phase,part:window.ReaderVoice?.snapshot.part,chapter:window.ReaderVoice?.snapshot.chapterId,status:window.ReaderVoice?.snapshot.status,quota:window.ReaderVoice?.quota.usage,source:window.ReaderVoice?.snapshot.source})))); } finally {await context.close();}
}
