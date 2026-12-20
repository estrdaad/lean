(async()=>{
  'use strict';
  await window.BookLibrary.ready;await window.LibbyApp.ready;
  if(!window.ReaderVoice)await new Promise(r=>window.addEventListener('reader-voice-ready',r,{once:true}));
  const Core=window.AudioProductionCore,voice=window.ReaderVoice;
  const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('goog-audio-editions-v1',1);r.onupgradeneeded=()=>{r.result.createObjectStore('sources');r.result.createObjectStore('editions');};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  function tx(store,mode,fn){return new Promise((resolve,reject)=>{const t=db.transaction(store,mode);let result;const r=fn(t.objectStore(store));if(r)r.onsuccess=()=>{result=r.result;};t.oncomplete=()=>resolve(result);t.onerror=()=>reject(t.error);t.onabort=()=>reject(t.error||Error('تعذر الحفظ في المتصفح'));});}
  const hash=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),v=>v.toString(16).padStart(2,'0')).join('');
  async function normalizeAudio(blob){
    const bytes=await blob.arrayBuffer(),info=Core.wavInfo(bytes);
    if(info?.encoding===1&&info.rate===24000&&info.channels===1&&info.bits===16)return {bytes,duration:info.duration};
    const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;if(!Offline)throw Error('المتصفح لا يدعم تجهيز هذا النوع من الصوت');
    const decoded=await new Offline(1,1,24000).decodeAudioData(bytes.slice(0));
    const context=new Offline(1,Math.ceil(decoded.duration*24000),24000),source=context.createBufferSource();source.buffer=decoded;source.connect(context.destination);source.start();const rendered=await context.startRendering(),samples=rendered.getChannelData(0),out=new ArrayBuffer(44+samples.length*2),v=new DataView(out);
    for(const [p,s]of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']])for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i));v.setUint32(4,out.byteLength-8,true);v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,24000,true);v.setUint32(28,48000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);v.setUint32(40,samples.length*2,true);for(let i=0;i<samples.length;i++){const x=Math.max(-1,Math.min(1,samples[i]));v.setInt16(44+i*2,x<0?x*32768:x*32767,true);}return {bytes:out,duration:samples.length/24000};
  }
  const bookKey=()=>window.BookLibrary.activeBook?.id||'book';
  let busy=false,controller,autoTimer;const needsDownload=new Set(),sourceStates=new Map();
  const stateKey=source=>JSON.stringify([bookKey(),source.id,source.text,source.voice]);
  const stateForSource=source=>sourceStates.get(stateKey(source))||null;
  function setSourceState(source,phase,error=''){sourceStates.set(stateKey(source),{phase,error});window.dispatchEvent(new CustomEvent('audio-production-state-changed',{detail:{source:true}}));}
  const panel=document.createElement('section');panel.className='settings-book-tools';panel.innerHTML='<div class="settings-action-grid"><button type="button" class="library-button" id="audio-produce-book">إكمال الكتاب الصوتي</button><button type="button" class="library-button" id="audio-download-book">تحميل الصوت</button></div><p class="settings-note" id="audio-production-status" role="status"></p><p class="settings-note" id="audio-archive-notice" role="status"></p><button type="button" class="library-button" id="audio-production-stop" hidden>إيقاف</button>';
  // Settings initializes asynchronously after ReaderVoice becomes ready.
  while(!document.querySelector('#settings-audio .settings-action-grid'))await new Promise(r=>setTimeout(r,30));
  document.getElementById('ae-production-tools').append(panel);
  const entry=document.createElement('button');entry.type='button';entry.className='library-button';entry.textContent='الفهرس الصوتي وإكمال الكتاب';entry.onclick=()=>index();document.getElementById('settings-audio').prepend(entry);
  const make=panel.querySelector('#audio-produce-book'),download=panel.querySelector('#audio-download-book'),status=panel.querySelector('#audio-production-status'),stop=panel.querySelector('#audio-production-stop');
  async function refresh(){
    const edition=await tx('editions','readonly',store=>store.get(bookKey()));
    if(!busy)download.textContent='تحميل جميع صوتيات الكتاب المحفوظة';
    window.dispatchEvent(new Event('audio-production-state-changed'));
    return edition;
  }
  async function index(){window.ReaderSettings?.close();window.AudioEdition?.openCatalog();}
  const sourceKey=source=>hash(JSON.stringify([bookKey(),source.text,source.voice,'prepared-pcm24-v1']));
  async function hasSource(source){
    const id=await sourceKey(source);
    if(await tx('sources','readonly',store=>store.get(id)))return true;
    try{await voice.synthesizeEditionSource(source,{cacheOnly:true,probeOnly:true});return true;}
    catch(error){if(error.status===404)return false;throw error;}
  }
  async function downloadSavedBook(quiet=false){
    if(busy)return;
    busy=true;make.disabled=true;download.disabled=true;stop.hidden=false;controller=new AbortController();
    const signal=controller.signal,book=bookKey(),active=new Set();
    let downloaded=0,local=0,missing=0,failed=0,stopped=false;
    download.setAttribute('aria-busy','true');download.textContent='جارٍ تحميل الصوتيات…';
    window.dispatchEvent(new Event('audio-production-state-changed'));
    function progress(){if(!quiet)status.textContent=`حُفظ ${downloaded} مقطع جديد · ${local} موجود على الجهاز · ${missing} غير محوّل${failed?' · تعذر تحميل '+failed:''}`;}
    async function save(source){
      try{
        if(signal.aborted||book!==bookKey())throw new DOMException('Aborted','AbortError');
        const id=await hash(JSON.stringify([book,source.text,source.voice,'prepared-pcm24-v1']));
        if(await tx('sources','readonly',store=>store.get(id))){local++;setSourceState(source,'ready');return;}
        setSourceState(source,'checking');
        // This operation never enables generation, including on a cache miss.
        const audio=await voice.synthesizeEditionSource(source,{cacheOnly:true,signal});
        if(signal.aborted||book!==bookKey())throw new DOMException('Aborted','AbortError');
        const normalized=await normalizeAudio(audio.blob);
        if(!Number.isFinite(normalized.duration)||normalized.duration<=0)throw Error('تعذر التحقق من مدة الصوت');
        await tx('sources','readwrite',store=>store.put({id,blob:new Blob([normalized.bytes],{type:'audio/wav'}),duration:normalized.duration,title:source.title,kind:source.kind},id));
        downloaded++;setSourceState(source,'ready');
      }catch(error){
        if(error.name==='AbortError'){stopped=true;setSourceState(source,'missing');}
        else if(error.status===404){missing++;setSourceState(source,'missing');}
        else{failed++;setSourceState(source,'error',error.message);}
      }finally{progress();}
    }
    try{
      await navigator.storage?.persist?.();
      for await(const source of voice.editionSources({cacheOnly:true,signal})){
        if(signal.aborted||book!==bookKey())throw new DOMException('Aborted','AbortError');
        const job=save(source);active.add(job);job.finally(()=>active.delete(job));
        if(active.size>=3)await Promise.race(active);
      }
    }catch(error){if(error.name==='AbortError')stopped=true;else{failed++;if(!quiet)status.textContent=error.message;}}
    finally{
      await Promise.allSettled(active);
      if(!quiet)status.textContent=`${stopped?'أُوقف التحميل.':'اكتمل فحص محفوظات الكتاب.'} حُفظ ${downloaded} مقطع جديد، و${local} موجود على الجهاز، و${missing} غير محوّل.${failed?' تعذر تحميل '+failed+' مقطع؛ يمكنك إعادة المحاولة.':''} لم يُطلب تحويل جديد.`;
      localStorage.setItem('goog-audio-autoload:'+book,'true');
      busy=false;make.disabled=false;download.disabled=false;stop.hidden=true;download.setAttribute('aria-busy','false');await refresh();
    }
    return {downloaded,local,missing,failed,stopped};
  }
  async function run(generate=false,quiet=false){
    if(!generate)return downloadSavedBook(quiet);
    if(busy)return;busy=true;make.disabled=true;download.disabled=true;stop.hidden=false;controller=new AbortController();make.setAttribute('aria-busy','true');make.textContent='جارٍ تجهيز الصوت…';window.dispatchEvent(new Event('audio-production-state-changed'));
    const book=bookKey(),sources=[];let complete=true,missing=0,failure=null,committed=false;
    let currentSource=null,existing=null;
    try{
      existing=await tx('editions','readonly',s=>s.get(book));
      if(generate)await navigator.storage?.persist?.();
      for await(const source of voice.editionSources({cacheOnly:!generate,signal:controller.signal})){
        if(book!==bookKey())throw Error('تغير الكتاب؛ أُوقف تجهيز الكتاب السابق.');
        if(controller.signal.aborted)throw new DOMException('Aborted','AbortError');
        currentSource=source;setSourceState(source,'checking');
        if(!quiet)status.textContent=`${generate?'صناعة':'تحميل'} ${source.kind}: ${source.title}`;
        const id=await hash(JSON.stringify([book,source.text,source.voice,'prepared-pcm24-v1']));
        let saved=await tx('sources','readonly',s=>s.get(id));
        if(!saved){try{
          let audio;
          try{audio=await voice.synthesizeEditionSource(source,{cacheOnly:true,signal:controller.signal});}
          catch(error){if(!generate||error.status!==404)throw error;setSourceState(source,'converting');audio=await voice.synthesizeEditionSource(source,{signal:controller.signal});}
          const {blob}=audio;
          needsDownload.add(book);download.textContent='تحميل الصوت';const normalized=await normalizeAudio(blob);if(!Number.isFinite(normalized.duration)||normalized.duration<=0)throw Error('تعذر التحقق من مدة الصوت');
          saved={id,blob:new Blob([normalized.bytes],{type:'audio/wav'}),duration:normalized.duration,title:source.title,kind:source.kind};
          await tx('sources','readwrite',s=>s.put(saved,id));
        }catch(error){if(!generate&&error.status===404){complete=false;missing++;setSourceState(source,'missing');currentSource=null;continue;}throw error;}}
        sources.push(saved);setSourceState(source,'ready');currentSource=null;
      }
    }catch(error){complete=false;failure=error;if(currentSource)setSourceState(currentSource,error.name==='AbortError'?'missing':'error',error.message);}
    try{
      const signature=await hash(sources.map(s=>s.id).join('|')+`|${complete}`);
      if(sources.length&&signature!==existing?.signature){
        const {groups,pending}=Core.groupSources(sources,!failure),parts=[];
        for(const group of groups){const bytes=Core.joinWav(await Promise.all(group.map(s=>s.blob.arrayBuffer()))),duration=Core.wavInfo(bytes).duration;if(duration<180)throw Error('الجزء أقصر من ثلاث دقائق');parts.push({blob:new Blob([bytes],{type:'audio/wav'}),duration,title:[...new Set(group.map(s=>`${s.title} (${s.kind})`))].join('، ')});}
        // Commit the complete new edition atomically; keep the previous edition on storage failure.
        if(parts.length){await tx('editions','readwrite',s=>s.put({signature,parts,missing:missing>0,pendingSeconds:pending.reduce((n,s)=>n+s.duration,0),updatedAt:Date.now()},book));committed=true;needsDownload.delete(book);}
        if(!quiet)status.textContent=parts.length?`حُفظ ${parts.length} جزءًا في المتصفح. ${pending.length?'الذيل القصير محفوظ وينتظر ما يكمله إلى ثلاث دقائق.':''}`:'الصوت المتاح أقل من ثلاث دقائق؛ حُفظ حتى يكتمل الجزء.';
      }
      if(missing&&existing){existing.missing=true;await tx('editions','readwrite',s=>s.put(existing,book));}
      if(failure&&existing&&!committed){existing.missing=true;await tx('editions','readwrite',s=>s.put(existing,book));}
      if(failure&&!quiet)status.textContent=failure.name==='AbortError'?'أُوقف التجهيز. حُفظ ما اكتمل ويمكن استئنافه.':`${failure.message} حُفظ ما اكتمل ويمكن استئنافه.`;
      if(complete&&!sources.length&&!quiet)status.textContent='لا توجد صوتيات جاهزة لهذا الكتاب بعد.';
      if(!generate)localStorage.setItem('goog-audio-autoload:'+book,'true');
    }catch(error){if(!quiet)status.textContent=`تعذر حفظ الفهرس: ${error.message}`;}
    finally{busy=false;make.setAttribute('aria-busy','false');make.textContent='إكمال الكتاب الصوتي';make.disabled=false;download.disabled=false;stop.hidden=true;await refresh();}
  }
  async function convertSource(source){
    if(busy)throw Error('انتظر انتهاء التحويل الحالي أو أوقفه أولًا.');
    busy=true;make.disabled=true;download.disabled=true;stop.hidden=false;controller=new AbortController();make.setAttribute('aria-busy','true');make.textContent='جارٍ تجهيز الصوت…';window.dispatchEvent(new Event('audio-production-state-changed'));
    const book=bookKey();
    try{
      setSourceState(source,'checking');status.textContent='جارٍ تحويل المقطع…';
      const id=await sourceKey(source);
      if(!await tx('sources','readonly',store=>store.get(id))){
        let audio;
        try{audio=await voice.synthesizeEditionSource(source,{cacheOnly:true,signal:controller.signal});}
        catch(error){if(error.status!==404)throw error;setSourceState(source,'converting');audio=await voice.synthesizeEditionSource(source,{signal:controller.signal});}
        if(book!==bookKey())throw Error('تغير الكتاب؛ أُوقف التحويل.');
        const normalized=await normalizeAudio(audio.blob);
        if(!Number.isFinite(normalized.duration)||normalized.duration<=0)throw Error('تعذر التحقق من مدة الصوت');
        await tx('sources','readwrite',store=>store.put({id,blob:new Blob([normalized.bytes],{type:'audio/wav'}),duration:normalized.duration,title:source.title,kind:source.kind},id));
        needsDownload.add(book);
      }
      setSourceState(source,'ready');status.textContent='المقطع جاهز للاستماع.';
    }catch(error){setSourceState(source,error.name==='AbortError'?'missing':'error',error.message);status.textContent=error.name==='AbortError'?'أُوقف تحويل المقطع.':error.message;throw error;}
    finally{busy=false;make.setAttribute('aria-busy','false');make.textContent='إكمال الكتاب الصوتي';make.disabled=false;download.disabled=false;stop.hidden=true;await refresh();}
  }
  make.onclick=()=>run(true);stop.onclick=()=>controller?.abort();download.onclick=()=>run(false);
  // Check storage without generating audio or chapter discussions.
  async function firstMissing(){
    const book=bookKey();
    for await(const source of voice.editionSources({cacheOnly:true,inspect:true})){
      if(book!==bookKey())return null;
      if(source.missing)return source;
      const id=await hash(JSON.stringify([book,source.text,source.voice,'prepared-pcm24-v1']));
      if(await tx('sources','readonly',store=>store.get(id)))continue;
      try{await voice.synthesizeEditionSource(source,{cacheOnly:true,probeOnly:true});}
      catch(error){if(error.status===404)return source;throw error;}
    }
    return null;
  }
  let checkingDaily=false;
  async function dailyResume(){
    if(document.hidden||busy||checkingDaily)return;
    const now=new Date(),day=`${now.getFullYear()}-${now.getMonth()+1}-${now.getDate()}`;
    const key='goog-audio-resume-day:'+bookKey();
    if(localStorage.getItem(key)===day)return;
    checkingDaily=true;
    try{
      const book=bookKey(),title=window.BookLibrary.activeBook?.title||'الكتاب';
      const missing=await firstMissing();
      if(book!==bookKey()||document.hidden||busy||document.querySelector('dialog[open]'))return;
      // A failed storage check is retried; a displayed or completed check is once per day.
      localStorage.setItem(key,day);
      if(!missing)return;
      const prompt=document.createElement('dialog');prompt.dir='rtl';
      prompt.style.cssText='max-width:520px;width:90%;border:0;border-radius:20px;padding:24px';
      const message=document.createElement('p');
      message.textContent=`هل تريد إكمال تحويل الكتاب «${title}»؟ توقف التحويل عند الفصل ${missing.chapterNumber}، الفقرة ${missing.paragraphNumber}${missing.kind==='نقاش'?' (نقاش الفصل)':''}. سيُستكمل التحويل من أول مقطع غير محفوظ.`;
      const accept=document.createElement('button');accept.type='button';accept.className='library-button';accept.textContent='إكمال الكتاب الصوتي';
      const later=document.createElement('button');later.type='button';later.className='library-button';later.textContent='لاحقًا';
      accept.onclick=()=>{prompt.close();if(book===bookKey()){index();run(true);}};
      later.onclick=()=>prompt.close();prompt.onclose=()=>prompt.remove();
      prompt.append(message,accept,later);document.body.append(prompt);prompt.showModal();
    }catch(error){console.warn('Audio resume check failed',error);}
    finally{checkingDaily=false;}
  }
  async function discover(){if(document.hidden||busy||localStorage.getItem('goog-audio-autoload:'+bookKey())!=='true')return;await run(false,true);}
  window.addEventListener('reader-audio-available',()=>{clearTimeout(autoTimer);autoTimer=setTimeout(discover,15000);});
  window.addEventListener('focus',discover);document.addEventListener('visibilitychange',()=>{if(!document.hidden)discover();});
  window.addEventListener('focus',dailyResume);document.addEventListener('visibilitychange',()=>{if(!document.hidden)dailyResume();});
  setInterval(discover,300000);setInterval(()=>{refresh();dailyResume();},30000);await refresh();
  setTimeout(dailyResume,0);
  window.AudioProduction={run,downloadSavedBook,stateForSource,hasSource,convertSource,firstMissing,dailyResume,openIndex:index,refresh,get busy(){return busy;}};
  window.dispatchEvent(new Event('audio-production-state-changed'));
})().catch(error=>{console.error('Audio edition unavailable',error);const p=document.createElement('p');p.textContent='تعذر فتح التخزين الصوتي في هذا المتصفح.';document.getElementById('settings-audio')?.append(p);});
