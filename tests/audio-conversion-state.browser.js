/* Deterministic requests held open to verify pending, ready, retry and stop states. */
async hostPage => {
  const context=await hostPage.context().browser().newContext({viewport:{width:390,height:844}});
  const page=await context.newPage(),errors=[];page.setDefaultTimeout(7000);
  page.on('pageerror',error=>errors.push(error.message));
  const check=(value,message)=>{if(!value)throw Error(message);};
  await context.route('**/*workers.dev/**',route=>route.fulfill({json:{}}));
  await context.route('**/firebase-config.js',route=>route.fulfill({body:'window.READER_FIREBASE_CONFIG=null;',contentType:'text/javascript'}));
  await context.addInitScript(()=>{
    const now=new Date();localStorage.setItem('goog-audio-resume-day:lean-startup',`${now.getFullYear()}-${now.getMonth()+1}-${now.getDate()}`);
  });
  try{
    await page.goto(new URL('/?book=lean-startup&edition=audio',hostPage.url()).href);
    await page.waitForFunction(()=>window.AudioProduction&&window.AudioEdition);
    await page.evaluate(()=>{
      const chapter=ReaderVoice.chapters[0],parts=ReaderVoice.getChapterParts(chapter.id);
      window.testSources=parts.slice(0,3).map(part=>({id:part.id,text:part.text,voice:ReaderVoice.getChapterReader(chapter.id)?.id,title:chapter.title,kind:'قراءة'}));
      const bytes=new ArrayBuffer(44+48000),v=new DataView(bytes);
      for(const [offset,tag]of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']])for(let i=0;i<tag.length;i++)v.setUint8(offset+i,tag.charCodeAt(i));
      v.setUint32(4,bytes.byteLength-8,true);v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,24000,true);v.setUint32(28,48000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);v.setUint32(40,48000,true);
      window.testRequests=[];
      ReaderVoice.synthesizeEditionSource=async(source,{cacheOnly=false,signal}={})=>{
        if(cacheOnly)throw Object.assign(Error('غير محفوظ'),{status:404});
        return new Promise((resolve,reject)=>{
          const request={id:source.id,done:false,resolve:()=>{request.done=true;resolve({blob:new Blob([bytes],{type:'audio/wav'})});},reject:()=>{request.done=true;reject(Error('تعذر الاتصال التجريبي'));}};
          signal?.addEventListener('abort',()=>{request.done=true;reject(new DOMException('Aborted','AbortError'));},{once:true});
          testRequests.push(request);
        });
      };
      ReaderVoice.editionSources=async function*(){yield*testSources;};
      document.querySelectorAll('dialog[open]').forEach(dialog=>dialog.close());AudioProduction.openIndex();
    });
    const chapterSection=page.locator('.ae-chapter').first();
    if(!await chapterSection.evaluate(section=>section.open))await chapterSection.locator('summary').click();
    const rows=chapterSection.locator('.ae-part-row');
    const first=rows.nth(0),second=rows.nth(1),third=rows.nth(2);
    await first.locator('.ae-convert-part').click();
    await page.waitForFunction(()=>testRequests.length===1);
    check(await first.getAttribute('aria-busy')==='true','Active clip must be busy');
    check(await first.locator('.ae-convert-part').getAttribute('data-icon')==='pending','Active clip must show waiting icon');
    check(await first.locator('.ae-convert-part').isDisabled(),'Active request can be duplicated');
    check(await second.locator('.ae-convert-part').isDisabled(),'Concurrent conversion should be disabled');
    await page.evaluate(()=>testRequests[0].resolve());
    await page.waitForFunction(()=>!AudioProduction.busy);
    check(await first.locator('.ae-convert-part').isHidden(),'Completed conversion button remains visible');
    check(await first.locator('.ae-part-button').isEnabled(),'Completed clip cannot play');
    await second.locator('.ae-convert-part').click();
    await page.waitForFunction(()=>testRequests.length===2);
    await page.evaluate(()=>testRequests[1].reject());
    await page.waitForFunction(()=>!AudioProduction.busy);
    check(await second.locator('.ae-convert-part').getAttribute('data-icon')==='retry','Failure must offer retry');
    check(await second.locator('.ae-convert-part').isEnabled(),'Retry must be enabled');
    await second.locator('.ae-convert-part').click();
    await page.waitForFunction(()=>testRequests.length===3);
    await page.locator('#audio-production-stop').click();
    await page.waitForFunction(()=>!AudioProduction.busy);
    check(await second.getAttribute('aria-busy')==='false','Stopped clip remains busy');
    check(await second.locator('.ae-convert-part').isEnabled(),'Stopped clip cannot resume');
    await page.locator('#audio-produce-book').click();
    await page.waitForFunction(()=>testRequests.length===4);
    check(await second.getAttribute('aria-busy')==='true','Bulk conversion must mark its active clip');
    await page.evaluate(()=>testRequests[3].resolve());
    await page.waitForFunction(()=>testRequests.length===5);
    check(await second.locator('.ae-convert-part').isHidden(),'Bulk completed clip not updated before book finishes');
    check(await third.getAttribute('aria-busy')==='true','Bulk waiting marker must follow the next clip');
    await page.locator('#audio-production-stop').click();
    await page.waitForFunction(()=>!AudioProduction.busy);
    check(await third.getAttribute('aria-busy')==='false','Bulk stop leaves spinner stuck');
    check(await page.locator('#audio-produce-book').getAttribute('aria-busy')==='false','Book button stays busy after stop');
    check(errors.length===0,errors.join('\n'));
    return {passed:true,checks:['pending icon','duplicate prevention','ready state','retry after failure','individual stop','bulk active clip','bulk completion updates','bulk stop'],errors};
  }catch(error){throw Error(error.message+' | '+errors.join(' | '));}finally{await context.close();}
}
