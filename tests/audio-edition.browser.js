/* Run with the Playwright browser_run_code tool (filename), against localhost:8087.
   A separate browser context and mocked WAV responses avoid real synthesis requests. */
async (hostPage) => {
  const context = await hostPage.context().browser().newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  let failAudio = false, audioRequests = 0;
  await context.route('**/*workers.dev/**', async route => {
    if (route.request().url().endsWith('/audio-cache-status')) return route.fulfill({json:{available:true,cached:route.request().postDataJSON().hashes.map(()=>true)}});
    if (!/\/(tts|tts-gemini)$/.test(route.request().url())) return route.fulfill({ json: {} });
    audioRequests++;
    if (failAudio) return route.fulfill({ status: 503, json: { error: 'اختبار تعذر الاتصال' } });
    const sampleRate = 8000, bytes = Buffer.alloc(44 + sampleRate * 40 * 2);
    bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28);
    bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
    await route.fulfill({ contentType: 'audio/wav', body: bytes, headers: { 'x-cache': 'HIT', 'x-tts-engine': 'chirp3', 'access-control-expose-headers': 'x-cache, x-tts-engine' } });
  });
  await context.route('**/firebase-config.js', route => route.fulfill({ body: 'window.READER_FIREBASE_CONFIG = null;', contentType: 'text/javascript' }));
  try {
    await page.goto(new URL('/?book=lean-startup&edition=audio', hostPage.url()).href);
    await page.waitForFunction(() => window.ReaderVoice && window.AudioEdition?.isOpen);
    check(await page.locator('#view-reader.active').isVisible(), 'Reader must remain visible');
    await page.locator('#ae-play').click();
    await page.waitForFunction(() => ReaderVoice.snapshot.duration > 0);
    await page.evaluate(()=>ReaderSettings.open('audio'));
    await page.locator('#ae-rate').selectOption('1.5');
    check(await page.evaluate(() => ReaderVoice.playbackRate===1.5), 'Speed did not change');
    await page.locator('#settings-audio details>summary').click();
    await page.locator('[data-action="bookmark"]').click();
    await page.locator('#ae-sleep').selectOption('15');
    await page.keyboard.press('Escape');
    await page.locator('[data-action="forward"]').click();
    check(await page.evaluate(() => ReaderVoice.snapshot.time >= 15), 'Seek failed');
    await page.evaluate(() => { const now=Date.now; Date.now=()=>now()+16*60000; });
    await page.waitForFunction(() => !ReaderVoice.snapshot.playing);
    await page.evaluate(()=>ReaderSettings.open('audio'));
    await page.locator('#settings-audio [data-action="parts"]').click();
    check(await page.locator('#ae-chapter-dialog').evaluate(el=>el.open),'Chapter dialog missing');
    check(await page.locator('.ae-mark').count()===1,'Audio bookmark missing');
    const requestsBeforeExpand=audioRequests;
    const section=page.locator('.ae-chapter').nth(1);
    if (!(await section.evaluate(el=>el.open))) await section.locator('summary').click();
    await section.locator('.ae-part-button').first().waitFor();
    check(audioRequests===requestsBeforeExpand,'Expanding a chapter generated audio');
    await section.locator('.ae-part-button').first().click();
    await page.waitForFunction(()=>ReaderVoice.snapshot.playing);
    check(await page.locator('.ae-part-button[aria-current="step"]').count()===1,'Current part not marked');
    await page.keyboard.press('Escape');
    await page.locator('#ae-play').click();
    await page.evaluate(()=>ReaderSettings.open('audio'));
    await page.locator('#settings-audio [data-action="close"]').click();
    check(await page.locator('#view-reader.active').isVisible(),'Closing audio closed text');
    check(!errors.length, errors.join('\n'));
    return {passed:true,checks:['unified reader','speed','seek','audio bookmarks','sleep timer','chapter expansion without synthesis','part selection','close player'],errors};
  } finally { await context.close(); }
}
