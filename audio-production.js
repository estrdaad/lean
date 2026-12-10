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
  let busy=false,urls=[],controller,autoTimer;const needsDownload=new Set();
  const panel=document.createElement('section');panel.className='settings-book-tools';panel.innerHTML='<div class="settings-action-grid"><button type="button" class="library-button" id="audio-produce-book">صناعة الصوت</button><button type="button" class="library-button" id="audio-download-book">تحميل الصوت</button></div><p class="settings-note" id="audio-production-status" role="status"></p><p class="settings-note" id="audio-archive-notice" role="status"></p><button type="button" class="library-button" id="audio-production-stop" hidden>إيقاف</button>';
  // Settings initializes asynchronously after ReaderVoice becomes ready.
  while(!document.querySelector('#settings-audio .settings-action-grid'))await new Promise(r=>setTimeout(r,30));
  document.getElementById('settings-audio').prepend(panel);
  const make=panel.querySelector('#audio-produce-book'),download=panel.querySelector('#audio-download-book'),status=panel.querySelector('#audio-production-status'),stop=panel.querySelector('#audio-production-stop');
  const dialog=document.createElement('dialog');dialog.dir='rtl';dialog.style.cssText='max-width:620px;width:90%;max-height:85vh;overflow:auto;border:0;border-radius:20px;padding:24px';document.body.append(dialog);
  async function refresh(){const edition=await tx('editions','readonly',s=>s.get(bookKey()));download.textContent=edition?.parts?.length&&!edition.missing&&!needsDownload.has(bookKey())?'الفهرس الصوتي':'تحميل الصوت';const archive=voice.archive;panel.querySelector('#audio-archive-notice').textContent=archive?.primary==='r2'&&archive.active==='drive'?'تم التحويل إلى Google Drive بعد إيقاف R2 احترازيًا.':archive?.active==='r2'?'الحفظ السحابي: Cloudflare R2. يتحول إلى Drive عند الإيقاف الاحترازي.':'';return edition;}
  async function index(){const edition=await refresh();if(!edition?.parts?.length)return;urls.forEach(URL.revokeObjectURL);urls=[];dialog.replaceChildren();const close=document.createElement('button');close.type='button';close.textContent='إغلاق';close.onclick=()=>{dialog.querySelectorAll('audio').forEach(a=>a.pause());dialog.close();};dialog.append(close);const title=document.createElement('h2');title.textContent='الفهرس الصوتي — '+(window.BookLibrary.activeBook?.title||'');dialog.append(title);for(const [i,part]of edition.parts.entries()){const row=document.createElement('section'),h=document.createElement('h3'),audio=document.createElement('audio');h.textContent=`${i+1}. ${part.title} — ${Math.floor(part.duration/60)}:${String(Math.floor(part.duration%60)).padStart(2,'0')}`;audio.controls=true;audio.preload='none';audio.style.width='100%';audio.src=URL.createObjectURL(part.blob);urls.push(audio.src);audio.addEventListener('play',()=>{voice.pause();dialog.querySelectorAll('audio').forEach(a=>{if(a!==audio)a.pause();});});row.append(h,audio);dialog.append(row);}dialog.showModal();}
  async function run(generate=false,quiet=false){
    if(busy)return;busy=true;make.disabled=true;download.disabled=true;stop.hidden=false;controller=new AbortController();
    const book=bookKey(),sources=[];let complete=true,missing=0,failure=null,committed=false;
    const existing=await tx('editions','readonly',s=>s.get(book));
    try{
      if(generate)await navigator.storage?.persist?.();
      for await(const source of voice.editionSources({cacheOnly:!generate,signal:controller.signal})){
        if(book!==bookKey())throw Error('تغير الكتاب؛ أُوقف تجهيز الكتاب السابق.');
        if(controller.signal.aborted)throw new DOMException('Aborted','AbortError');
        if(!quiet)status.textContent=`${generate?'صناعة':'تحميل'} ${source.kind}: ${source.title}`;
        const id=await hash(JSON.stringify([book,source.text,source.voice,'prepared-pcm24-v1']));
        let saved=await tx('sources','readonly',s=>s.get(id));
        if(!saved){try{
          const {blob}=await voice.synthesizeEditionSource(source,{cacheOnly:!generate,signal:controller.signal});
          needsDownload.add(book);download.textContent='تحميل الصوت';const normalized=await normalizeAudio(blob);if(!Number.isFinite(normalized.duration)||normalized.duration<=0)throw Error('تعذر التحقق من مدة الصوت');
          saved={id,blob:new Blob([normalized.bytes],{type:'audio/wav'}),duration:normalized.duration,title:source.title,kind:source.kind};
          await tx('sources','readwrite',s=>s.put(saved,id));
        }catch(error){if(!generate&&error.status===404){complete=false;continue;}throw error;}}
        sources.push(saved);
      }
    }catch(error){complete=false;failure=error;}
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
    finally{busy=false;make.disabled=false;download.disabled=false;stop.hidden=true;await refresh();}
  }
  make.onclick=()=>run(true);stop.onclick=()=>controller?.abort();download.onclick=async()=>{const edition=await refresh();if(edition?.parts?.length&&!edition.missing&&!needsDownload.has(bookKey()))await index();else{await run(false);if((await refresh())?.parts?.length)await index();}};
  async function discover(){if(document.hidden||busy||localStorage.getItem('goog-audio-autoload:'+bookKey())!=='true')return;await run(false,true);}
  window.addEventListener('reader-audio-available',()=>{clearTimeout(autoTimer);autoTimer=setTimeout(discover,15000);});
  window.addEventListener('focus',discover);document.addEventListener('visibilitychange',()=>{if(!document.hidden)discover();});
  setInterval(discover,300000);setInterval(refresh,30000);await refresh();
  window.AudioProduction={run,openIndex:index,refresh,get busy(){return busy;}};
})().catch(error=>{console.error('Audio edition unavailable',error);const p=document.createElement('p');p.textContent='تعذر فتح التخزين الصوتي في هذا المتصفح.';document.getElementById('settings-audio')?.append(p);});
