/* Run with Playwright browser_run_code (filename). All audio is mocked. */
async (hostPage) => {
  const origin = 'http://127.0.0.1:8088';
  const browser = hostPage.context().browser(), results = [];
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport:mobile ? {width:390,height:844}:{width:1440,height:1050}, isMobile:mobile, hasTouch:mobile });
    const page = await context.newPage(), errors = [], requests = [];
    page.on('pageerror', e => errors.push(e.message));
    const rate=8000, wav=Buffer.alloc(44+rate*30*2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(rate,24); wav.writeUInt32LE(rate*2,28);
    wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36); wav.writeUInt32LE(wav.length-44,40);
    await context.route('**/firebase-config.js', r=>r.fulfill({body:'window.READER_FIREBASE_CONFIG=null;',contentType:'text/javascript'}));
    await context.route('**/*workers.dev/**', r=> {
      const url=r.request().url();
      if (url.endsWith('/audio-cache-status')) return r.fulfill({json:{available:true,cached:r.request().postDataJSON().hashes.map(()=>true)}});
      if (url.endsWith('/status')) return r.fulfill({json:{}});
      requests.push(r.request().postDataJSON());
      return r.fulfill({body:wav,contentType:'audio/wav',headers:{'x-cache':'HIT','x-tts-engine':'chirp3'}});
    });
    try {
      await page.goto(origin+'/?book=lean-startup&view=reader');
      await page.waitForFunction(()=>window.ReaderVoice && window.LibbyApp.state.chapterPages.length>0 && !LibbyApp.state.layoutBusy);
      const target = await page.evaluate(()=> {
        const article=document.getElementById('book-article');
        const blocks=[...article.querySelectorAll('p,h1,h2,h3,h4,li')];
        const full=[...article.querySelectorAll('p,h1,h2,h3,h4,li,figure,table')];
        for(const chapter of ReaderVoice.chapters) for(const part of ReaderVoice.getChapterParts(chapter.id)) {
          for(const index of part.blockIndexes.slice(1)) {
            const el=blocks[index];
            if(!el || el.tagName!=='P' || el.textContent.length<80 || el.textContent.length>450) continue;
            const clone=el.cloneNode(true);clone.querySelectorAll('sup,.footnote-link,.source-page-anchor').forEach(n=>n.remove());
            const clean=ReaderVoiceCore.cleanTextForTTS(clone.textContent).text.trim();
            if(part.text.indexOf(clean.slice(0,80))<=0) continue;
            LibbyApp.restoreProgress({page:1,location:{block:full.indexOf(el),offset:0},pause:null});
            return {index,chapterId:chapter.id,part:part.index,prefix:clean.slice(0,60)};
          }
        }
      });
      check(!!target,'No paragraph inside an audio part found');
      await page.waitForFunction(()=>!LibbyApp.state.layoutBusy);
      const point = await page.evaluate(index=> {
        const el=[...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li')][index];
        const range=document.createRange();range.selectNodeContents(el);
        const viewport=document.getElementById('reader-column-window').getBoundingClientRect();
        const rect=[...range.getClientRects()].find(r=>r.left>=viewport.left && r.right<=viewport.right && r.top>=viewport.top && r.bottom<=viewport.bottom);
        return rect ? {x:(rect.left+rect.right)/2,y:(rect.top+rect.bottom)/2}:null;
      },target.index);
      check(!!point,'Selected paragraph not visible');
      if(mobile) await page.touchscreen.tap(point.x,point.y); else await page.mouse.click(point.x,point.y);
      check(await page.locator('#paragraph-listen').isVisible(),'Paragraph did not offer listening');
      check(requests.length===0,'Selecting text generated audio without consent');
      await page.locator('#paragraph-listen').click();
      await page.waitForFunction(()=>ReaderVoice.snapshot.playing && ReaderVoice.snapshot.duration>0);
      const state=await page.evaluate(()=>ReaderVoice.snapshot);
      check(state.chapterId===target.chapterId && state.part===target.part,'Wrong audio part selected');
      check(state.startBlock===target.index && state.text.startsWith(target.prefix),'Audio did not start at the selected paragraph');
      check(await page.locator('#view-reader.active').isVisible(),'Text reader disappeared');
      check(!await page.locator('#view-reader').evaluate(e=>e.inert),'Text reader was disabled');
      check(!await page.locator('#voice-ai-dock').isVisible(),'Legacy audio screen opened');
      check(await page.locator('#book-article .is-spoken-block').count()>0,'Speaking text not highlighted');
      check(await page.locator('#reader-column-window').evaluate(e=>e.clientHeight>200),'Player obscures text');
      await page.locator('#ae-play').click();
      await page.reload();
      await page.waitForFunction(()=>window.ReaderVoice && window.AudioEdition?.isOpen);
      await page.locator('#ae-play').click();
      await page.waitForFunction(()=>ReaderVoice.snapshot.playing && ReaderVoice.snapshot.duration>0);
      check(await page.evaluate(prefix=>ReaderVoice.snapshot.text.startsWith(prefix),target.prefix),'Reload lost the selected paragraph');
      await page.locator('#ae-play').click();
      await page.waitForFunction(()=>!LibbyApp.state.layoutBusy);
      const before=await page.evaluate(()=>LibbyApp.state.currentPage);
      if(mobile)await page.locator('#reader-column-window').evaluate(el=>{
        const t=x=>new Touch({identifier:1,target:el,clientX:x,clientY:240});
        el.dispatchEvent(new TouchEvent('touchstart',{bubbles:true,touches:[t(70)]}));
        el.dispatchEvent(new TouchEvent('touchmove',{bubbles:true,cancelable:true,touches:[t(210)]}));
        el.dispatchEvent(new TouchEvent('touchend',{bubbles:true,changedTouches:[t(210)]}));
      });else await page.locator('#reader-next-page').click();
      check(await page.evaluate(()=>LibbyApp.state.currentPage)>before,'Cannot navigate text with player open');
      await page.locator('#btn-hud-appearance').click();
      await page.locator('[data-settings-tab=audio]').click();
      check(await page.locator('#settings-audio').isVisible(),'Audio settings missing');
      await page.locator('#ae-rate').selectOption('1.5');
      await page.keyboard.press('Escape');
      await page.locator('#btn-hud-appearance').click();
      await page.locator('[data-settings-tab=audio]').click();
      await page.locator('#settings-audio [data-action="parts"]').click();
      check(await page.locator('#ae-chapter-dialog').evaluate(e=>e.open),'Chapters did not open within reader');
      check(await page.locator('.ae-part-button[aria-current="step"]').count()===1,'Current part not identified');
      await page.keyboard.press('Escape');
      await page.locator('#btn-hud-appearance').click();
      await page.locator('[data-settings-tab=audio]').click();
      await page.locator('#settings-audio [data-action="close"]').click();
      check(!await page.locator('#audio-edition').isVisible(),'Mini player did not close');
      check(await page.locator('#view-reader.active').isVisible(),'Closing player closed text');
      check(await page.locator('#book-article .is-spoken-block').count()===0,'Highlight remained after closing player');
      check(errors.length===0,errors.join('\n'));
      results.push({mobile,passed:true,requests:requests.length});
    } catch (error) { await page.screenshot({path:'/private/tmp/unified-failure.png'}); throw new Error(JSON.stringify({mobile,message:error.message,geometry:await page.evaluate(()=>{const ids=['audio-edition','ae-play','view-reader']; return ids.map(id=>{const el=document.getElementById(id),r=el.getBoundingClientRect();return {id,rect:r.toJSON(),z:getComputedStyle(el).zIndex,topElement:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.id};});})})); } finally { await context.close(); }
  }
  return {passed:true,results};
}
