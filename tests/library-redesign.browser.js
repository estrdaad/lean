/* Run with Playwright browser_run_code (filename). The host page selects the local origin.
   Uses independent desktop/mobile contexts; voice responses are mocked, never generated. */
async (hostPage) => {
  const origin = new URL(hostPage.url()).origin;
  const browser = hostPage.context().browser();
  const results = [];
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: mobile ? { width:390,height:844 } : { width:1440,height:1050 }, isMobile:mobile, hasTouch:mobile });
    const errors = [];
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    let generated = 0;
    const rate = 8000, wav = Buffer.alloc(44 + rate * 30 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    await context.route('**/firebase-config.js', r => r.fulfill({body:'window.READER_FIREBASE_CONFIG=null;',contentType:'text/javascript'}));
    await context.route('**/*workers.dev/**', route => {
      const url = route.request().url();
      if (url.endsWith('/audio-cache-status')) return route.fulfill({json:{available:true,cached:route.request().postDataJSON().hashes.map(()=>true)}});
      if (url.endsWith('/status')) return route.fulfill({json:{usage:{chirpMonthlyChars:0,chirpMonthlyCap:900000,chirpDailyChars:0,chirpDailyCap:30000,geminiTtsDailyRequests:0,geminiTtsDailyCap:30},kvPersistent:true,secretsConfigured:{googleTts:true,gemini:true}}});
      generated++;
      return route.fulfill({body:wav,contentType:'audio/wav',headers:{'x-cache':'HIT','x-tts-engine':'chirp3'}});
    });
    try {
      await page.goto(origin + '/', {waitUntil:'domcontentloaded'});
      await page.waitForSelector('.library-card');
      check(await page.locator('.library-card').count() === 5, 'Each title must have one card');
      check(!await page.locator('#book-library').evaluate(el=>el.scrollWidth>el.clientWidth), 'Library overflows viewport');
      await page.locator('#library-search').fill('مبادئ');
      check(await page.locator('.library-card:visible').count() === 1, 'Arabic title search failed');
      await page.locator('#library-search').fill('كولينز');
      check(await page.locator('.library-card:visible').count() === 1, 'Author search failed');
      await page.locator('#library-search').fill('نتيجة غير موجودة');
      check(await page.locator('#library-empty').isVisible(), 'No-results recovery missing');
      await page.locator('#library-clear-search').click();
      await page.locator('[data-library-edition="audio"]').click();
      check(await page.locator('.library-card:visible').count() === 5, 'Audio filter duplicates or hides books');
      check(await page.locator('[data-card-read]:visible').count() === 0, 'Audio filter shows reading actions');
      await page.locator('[data-library-edition="all"]').click();
      await page.locator('.library-card-open').first().click();
      check(await page.locator('#view-cover').isVisible(), 'Book detail did not open');
      await page.locator('#btn-start-reading').click();
      await page.waitForFunction(()=>window.LibbyApp.state.chapterPages.length>0 && !window.LibbyApp.state.layoutBusy);
      await page.locator('#reader-next-page').click();
      const geometry = await page.evaluate(()=>{
        const stage=document.getElementById('reader-column-stage').getBoundingClientRect();
        const column=document.getElementById('reader-column-window').getBoundingClientRect();
        return {left:column.left,right:column.right,stageLeft:stage.left,stageRight:stage.right,page:LibbyApp.state.currentPage};
      });
      check(geometry.page>1, 'Page navigation failed');
      check(geometry.left>=geometry.stageLeft && geometry.right<=geometry.stageRight, 'Reading column is clipped');
      await page.locator('#btn-hud-appearance').click();
      await page.locator('[data-theme-val="dark"]').click();
      check(await page.evaluate(()=>document.body.dataset.theme)==='dark', 'Dark theme failed');
      await page.locator('[data-theme-val="sepia"]').click();
      await page.locator('#modal-appearance .btn-close-modal').click();
      await page.locator('#btn-hud-bookmark').click();
      const saved = await page.evaluate(()=>JSON.stringify(LibbyApp.state.readingLocation));
      if (!mobile) {
        await page.locator('#reading-sidebar-close').click();
        check(!await page.locator('#reading-sidebar').isVisible(), 'Sidebar did not collapse');
        await page.locator('#btn-hud-toc').click();
        await page.locator('#sidebar-audio').click();
      } else {
        await page.locator('#reader-tools-toggle').click();
        await page.locator('#btn-voice-read').click();
      }
      await page.waitForSelector('#audio-edition:not([hidden])');
      check(generated===0, 'Opening audio generated content automatically');
      check(!await page.locator('#audio-edition').evaluate(el=>el.scrollWidth>el.clientWidth), 'Audio workspace overflows');
      await page.locator('#ae-play').click();
      await page.waitForFunction(()=>ReaderVoice.snapshot.playing);
      await page.locator('#ae-play').click();
      check(await page.evaluate(()=>JSON.stringify(LibbyApp.state.readingLocation))===saved, 'Audio changed reading location');
      await page.locator('#audio-edition [data-action="library"]').click();
      await page.locator('#library-marks').click();
      check(await page.locator('#modal-bookmarks.is-open').isVisible(), 'Saved pages did not open');
      check(await page.locator('#modal-bookmarks .saved-reading-mark').count()===1, 'Saved page missing');
      await page.locator('#modal-bookmarks .btn-close-modal').click();
      await page.evaluate(()=>LibbyApp.openCover());
      await page.locator('#detail-pdf').click();
      await page.waitForFunction(()=>!document.getElementById('pdf-save').disabled);
      check(await page.locator('#pdf-dialog').isVisible(), 'PDF preview did not open');
      await page.locator('#pdf-dialog [aria-label="إغلاق إعداد PDF"]').click();
      await page.evaluate(()=>BookLibrary.open());
      await page.locator('#library-search').fill('من جيد');
      await page.locator('.library-card-open:visible').click();
      await page.waitForFunction(()=>window.BookLibrary?.activeBook?.id==='good-to-great-ar');
      await page.waitForSelector('#detail-cover-title');
      check((await page.locator('#detail-cover-title').textContent())==='من جيد إلى عظيم', 'Book navigation lost title');
      await page.goto(origin + '/');
      await page.waitForSelector('.library-card');
      check((await page.locator('#resume-title').textContent())==='من جيد إلى عظيم', 'Last book was not retained');
      check(errors.length===0, errors.join('\n'));
      results.push({mobile,passed:true,generated,errors});
    } finally { await context.close(); }
  }
  return {passed:true,results};
}
