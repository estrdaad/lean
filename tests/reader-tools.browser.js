/* Consolidated controls and separate chat, with no external service requests. */
async(hostPage)=>{
  const check=(ok,message)=>{if(!ok)throw new Error(message);},results=[];
  for(const mobile of [true,false]){
    const context=await hostPage.context().browser().newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:1000},isMobile:mobile,hasTouch:mobile});
    const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await context.route('**/firebase-config.js',r=>r.fulfill({contentType:'text/javascript',body:'window.READER_FIREBASE_CONFIG=null;'}));
    await context.route('**/*workers.dev/**',r=>{
      if(r.request().url().endsWith('/audio-cache-status'))return r.fulfill({json:{available:true,cached:r.request().postDataJSON().hashes.map(()=>true)}});
      return r.fulfill({json:r.request().url().endsWith('/discuss')?{candidates:[{content:{parts:[{text:'هذه إجابة تجريبية'}]}}]}:{}});
    });
    try{
      await page.goto('http://127.0.0.1:8088/?book=lean-startup&view=reader');
      await page.waitForFunction(()=>document.querySelector('#settings-audio [data-action=parts]'));
      check(await page.locator('#reader-hud-top button:visible').count()===1,'Duplicate toolbar controls');
      check(!await page.locator('#reader-tools-toggle').isVisible(),'Legacy menu remains');
      check(await page.locator('#reader-prev-page').isVisible()===!mobile,'Previous page button visibility wrong');
      check(await page.locator('#reader-next-page').isVisible()===!mobile,'Next page button visibility wrong');
      await page.locator('#btn-hud-appearance').click();
      await page.locator('.settings-book-tools>summary').click();
      for(const id of ['btn-hud-toc','btn-hud-search','btn-hud-bookmark','reader-back-btn','btn-voice-read'])check(await page.locator('#settings-reading #'+id).isVisible(),'Missing tool '+id);
      await page.locator('#btn-hud-search').click();
      check(await page.locator('#modal-search.is-open').count()===1,'Search did not open');
      check(!await page.locator('#modal-appearance').evaluate(e=>e.classList.contains('is-open')),'Settings remained behind search');
      await page.keyboard.press('Escape');
      await page.locator('#btn-hud-appearance').click();
      await page.locator('[data-settings-tab=discuss]').click();
      check(await page.locator('#settings-discuss #vai-set-model').isVisible(),'Discussion settings missing');
      await page.locator('#btn-gemini-discuss').click();
      check(await page.locator('#reader-chat-dialog').evaluate(e=>e.open),'Chat did not open');
      check(await page.locator('#reader-chat-dialog #vai-set-model').count()===0,'Settings duplicated in chat');
      check(!await page.locator('#voice-ai-dock').isVisible(),'Old discussion dock visible');
      await page.locator('#vai-chat-input').fill('اشرح الفكرة');await page.locator('#vai-chat-send').click();
      await page.getByText('هذه إجابة تجريبية',{exact:true}).waitFor();
      await page.locator('#reader-chat-settings').click();
      check(!await page.locator('#reader-chat-dialog').evaluate(e=>e.open),'Chat did not close for settings');
      check(await page.locator('#settings-discuss').isVisible(),'Chat settings did not open');
      await page.locator('[data-settings-tab=audio]').click();
      await page.locator('#settings-audio [data-action=parts]').click();
      // No selected audio chapter yet: open the mini player and retry if necessary.
      if(!await page.locator('#ae-chapter-dialog').evaluate(e=>e.open)){
        await page.keyboard.press('Escape');await page.evaluate(()=>AudioEdition.open());await page.locator('#btn-hud-appearance').click();await page.locator('[data-settings-tab=audio]').click();await page.locator('#settings-audio [data-action=parts]').click();
      }
      check(await page.locator('#ae-chapter-dialog').evaluate(e=>e.open),'Audio chapters missing');
      await page.locator('#ae-chapter-dialog').evaluate(el=>el.scrollTop=el.scrollHeight);
      await page.getByRole('button',{name:'إغلاق الفصول',exact:true}).click();
      check(!await page.locator('#audio-edition .ae-header').isVisible(),'Mini-player duplicates settings controls');
      check(!errors.length,errors.join('\n'));results.push({mobile,passed:true});
    }finally{await context.close();}
  }
  return {passed:true,results};
}
