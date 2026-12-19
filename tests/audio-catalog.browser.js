/* Run with browser_run_code_unsafe (filename) against the local development server. */
async hostPage => {
  const context=await hostPage.context().browser().newContext({viewport:{width:390,height:844}});
  const page=await context.newPage(),errors=[];page.setDefaultTimeout(5000);let generated=0,stage='load';const generatedTexts=[];
  page.on('pageerror',error=>errors.push(error.message));
  const check=(value,message)=>{if(!value)throw Error(message);};
  await context.route('**/*voice*/**',async route=>{
    const url=route.request().url();
    if(url.includes('/audio-cache-status'))return route.fulfill({json:{available:true,cached:route.request().postDataJSON().hashes.map(()=>false)}});
    if(url.includes('/chapter-reflection'))return route.fulfill({status:404,json:{}});
    if(/\/(tts|tts-gemini)$/.test(url)){
      if(route.request().postDataJSON().cacheOnly)return route.fulfill({status:404,json:{error:'الصوت غير محفوظ'}});
      generated++;generatedTexts.push(route.request().postDataJSON().text);
      const bytes=Buffer.alloc(44+24000*2);bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(24000,24);bytes.writeUInt32LE(48000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(bytes.length-44,40);
      return route.fulfill({contentType:'audio/wav',body:bytes});
    }
    return route.fulfill({json:{}});
  });
  await context.route('**/firebase-config.js',route=>route.fulfill({body:'window.READER_FIREBASE_CONFIG=null;',contentType:'text/javascript'}));
  try{
    await page.goto(new URL('/?book=lean-startup&edition=audio',hostPage.url()).href);
    await page.waitForFunction(()=>window.AudioProduction&&window.AudioEdition);
    stage='open';await page.evaluate(()=>{document.querySelectorAll('dialog[open]').forEach(d=>d.close());AudioProduction.openIndex();});
    const dialog=page.locator('#ae-chapter-dialog');
    await dialog.waitFor({state:'visible'});
    check(await dialog.locator('#audio-produce-book').count()===1,'Bulk conversion must be in catalog');
    const section=page.locator('.ae-chapter').first();
    if(!await section.evaluate(el=>el.open))await section.locator('summary').click();
    stage='missing';await page.waitForFunction(()=>document.querySelector('.ae-part-row .ae-part-cache')?.textContent.includes('غير محوّلة'));
    check(generated===0,'Browsing generated audio');
    const row=section.locator('.ae-part-row').first();
    check((await row.locator('strong').textContent()).length>8,'Missing opening sentence');
    const sentence=await row.locator('strong').textContent();
    await page.locator('#ae-search').fill(sentence.slice(0,25));
    check(await row.isVisible(),'Text search missed the part');
    stage='empty search';await page.locator('#ae-search').fill('zzzznonexistent');
    await page.waitForFunction(()=>[...document.querySelectorAll('.ae-chapter')].every(el=>el.hidden));
    await page.locator('#ae-search').fill('');
    stage='convert';await row.locator('.ae-convert-part').click();
    await page.waitForFunction(()=>document.querySelector('.ae-part-row')?.dataset.ready==='true');
    const partText=await page.evaluate(()=>ReaderVoice.getChapterParts(ReaderVoice.chapters[0].id)[0].text);
    check(generated>0&&generatedTexts.every(text=>partText.includes(text)),'Single conversion generated text from another clip');
    check(await row.locator('.ae-convert-part').isHidden(),'Ready clip still shows conversion');
    check(await row.locator('.ae-part-button').isEnabled(),'Ready clip cannot play');
    await page.locator('#ae-filter').selectOption('ready');
    check(await row.isVisible(),'Ready filter missed converted clip');
    await page.locator('#ae-filter').selectOption('missing');
    await page.waitForFunction(()=>document.querySelector('.ae-part-row')?.hidden===true);
    await page.locator('#ae-filter').selectOption('all');
    await page.locator('#ae-search').fill('الفصل 1: البداية');
    check(await page.locator('.ae-chapter:visible').count()>0,'Chapter search failed');
    await page.locator('#ae-search').fill('');
    check(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),'Mobile catalog overflows horizontally');
    check(errors.length===0,errors.join('\n'));
    return {passed:true,generated,checks:['unified dialog','opening sentences','text search','empty search','no generation while browsing','single clip conversion','ready filter','mobile width'],errors};
  }catch(error){return {error:error.message,stage,generated,errors,debug:await page.evaluate(()=>({query:document.getElementById('ae-search')?.value,status:document.querySelector('.ae-part-cache')?.textContent,production:!!window.AudioProduction,productionStatus:document.getElementById('audio-production-status')?.textContent,catalogStatus:document.getElementById('ae-catalog-status')?.textContent,chapters:[...document.querySelectorAll('.ae-chapter')].slice(0,3).map(el=>({hidden:el.hidden,title:el.textContent.slice(0,100)}))}))};}finally{await context.close();}
}
