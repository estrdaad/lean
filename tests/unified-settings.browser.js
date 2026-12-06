/* Playwright browser_run_code: independent contexts, mocked voice and discussion. */
async (hostPage) => {
  const browser=hostPage.context().browser(), results=[];
  const check=(ok,message)=>{if(!ok)throw new Error(message);};
  for(const mobile of [true,false]) {
    const context=await browser.newContext({viewport:mobile?{width:360,height:740}:{width:1280,height:900},isMobile:mobile,hasTouch:mobile});
    const page=await context.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await context.route('**/firebase-config.js',r=>r.fulfill({body:'window.READER_FIREBASE_CONFIG=null;',contentType:'text/javascript'}));
    const respond=r=>{
      const url=r.request().url();
      if(url.endsWith('/audio-cache-status'))return r.fulfill({json:{available:true,cached:r.request().postDataJSON().hashes.map(()=>true)}});
      if(url.endsWith('/discuss'))return r.fulfill({json:{candidates:[{content:{parts:[{text:'رد تجريبي من نفس نافذة الإعدادات'}]}}]}});
      return r.fulfill({json:{}});
    };
    await context.route('**/*workers.dev/**',respond);
    await context.route('https://voice.example.test/**',respond);
    try {
      await page.goto('http://127.0.0.1:8088/?book=lean-startup&view=reader');
      await page.waitForFunction(()=>window.ReaderVoice&&document.querySelector('#settings-audio #vai-set-engine'));
      await page.locator('#btn-hud-appearance').click();
      check(await page.locator('.modal-backdrop.is-open').count()===1,'Expected one settings window');
      check(await page.locator('#modal-appearance [role=tablist] [role=tab]').count()===4,'Settings sections missing');
      check(!await page.locator('#modal-appearance').evaluate(e=>e.scrollWidth>innerWidth),'Settings overflow on mobile');
      await page.locator('input[name="reader-accent"][value="clay"]').check();
      const accent=await page.evaluate(()=>getComputedStyle(document.body).getPropertyValue('--libby-teal').trim());
      check(accent.toLowerCase()==='#795e51','Accent did not change');
      await page.locator('[data-theme-val=dark]').click();
      check(await page.evaluate(()=>document.body.dataset.theme)==='dark','Dark mode failed');
      check((await page.evaluate(()=>getComputedStyle(document.body).getPropertyValue('--libby-teal').trim())).toLowerCase()==='#d8bbaa','Dark accent not adapted');
      await page.locator('[data-theme-val=sepia]').click();
      await page.locator('#settings-font').selectOption('rounded');
      await page.locator('#reader-line-spacing').selectOption('2.4');
      await page.locator('#reader-text-alignment').selectOption('start');
      await page.locator('[data-settings-tab=audio]').click();
      await page.locator('#ae-rate').selectOption('1.5');
      check(await page.evaluate(()=>ReaderVoice.playbackRate)===1.5,'Playback preference failed');
      await page.locator('#vai-set-engine').selectOption('gemini-tts');
      await page.locator('[data-settings-tab=services]').click();
      await page.locator('#vai-set-proxy').fill('https://voice.example.test');
      await page.locator('#vai-set-proxy').press('Tab');
      await page.locator('#vai-set-gemini-key').fill('test-only-placeholder');
      await page.locator('#vai-set-gemini-key').press('Tab');
      check(await page.evaluate(()=>JSON.parse(localStorage.getItem('goog-reader-voice-settings-v2')).proxyUrl)==='https://voice.example.test','Service changes not saved');
      await page.locator('[data-settings-tab=discuss]').click();
      await page.locator('#vai-set-concise').check();
      await page.locator('#btn-gemini-discuss').click();
      await page.locator('#vai-chat-input').fill('ما الفكرة الرئيسية؟');
      await page.locator('#vai-chat-send').click();
      await page.getByText('رد تجريبي من نفس نافذة الإعدادات',{exact:true}).waitFor();
      check(!await page.locator('#voice-ai-dock').isVisible(),'Discussion opened a second window');
      await page.locator('#reader-chat-settings').click();
      await page.locator('#settings-done').click();
      await page.reload();
      await page.waitForFunction(()=>window.ReaderVoice&&document.querySelector('#settings-audio #vai-set-engine'));
      check(await page.evaluate(()=>document.body.dataset.accent)==='clay','Accent did not survive reload');
      check(await page.evaluate(()=>LibbyApp.state.font)==='rounded','Font did not survive reload');
      await page.evaluate(()=>AudioEdition.open());
      await page.locator('#btn-hud-appearance').click();
      await page.locator('[data-settings-tab=audio]').click();
      check(await page.locator('#modal-appearance.is-open').count()===1,'Audio entry did not use shared window');
      check(await page.locator('#settings-audio').isVisible(),'Wrong settings section opened');
      check(!await page.locator('#ae-usage').evaluate(e=>e.open),'Old usage dialog opened');
      await page.keyboard.press('Escape');
      check(await page.locator('.modal-backdrop.is-open').count()===0,'Escape did not close settings');
      check(errors.length===0,errors.join('\n'));
      results.push({mobile,passed:true});
    }finally{await context.close();}
  }
  return {passed:true,results};
}
