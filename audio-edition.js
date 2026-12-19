/* Independent audiobook workspace. Audio positions never overwrite reading positions. */
(() => {
  'use strict';
  let voice, book, saved = {}, marks = [], selected, sleepUntil = 0, endOfChapter = false, timer;
  const availability=new Map(), converting=new Set(), probeQueue=[];let activeProbes=0;
  function scheduleProbe(task){return new Promise((resolve,reject)=>{probeQueue.push({task,resolve,reject});drainProbes();});}
  function drainProbes(){while(activeProbes<3&&probeQueue.length){const job=probeQueue.shift();activeProbes++;Promise.resolve().then(job.task).then(job.resolve,job.reject).finally(()=>{activeProbes--;drainProbes();});}}
  let lastExpandedChapter = null, followedPart = null, pendingBlock = null;
  let lastFocus, seeking = false, lastSavedSignature = null, lastStatusRefresh = 0;
  const screen = document.createElement('section');
  screen.id = 'audio-edition'; screen.hidden = true; screen.dir = 'rtl';
  screen.setAttribute('aria-label', 'مشغّل الاستماع');
  screen.innerHTML = `
    <header class="ae-header"><span>استمع وأنت تقرأ</span><div><button data-action="parts">الفصول</button><button data-action="usage" class="ae-info-button" aria-label="إعدادات الصوت والاستخدام" title="إعدادات الصوت والاستخدام" aria-haspopup="dialog" aria-controls="ae-usage"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></svg></button><button data-action="close" aria-label="إغلاق المشغّل">إغلاق</button></div></header>
    <div class="ae-layout">
      <main class="ae-main">
        <div class="ae-book-info"><h2 id="ae-title" hidden></h2><p id="ae-author" hidden></p><h2 id="ae-current"></h2></div>
        <label class="ae-seek-label" for="ae-seek">موضع التشغيل داخل المقطع</label>
        <input id="ae-seek" type="range" min="0" max="1" value="0" step="1" dir="ltr" disabled>
        <div class="ae-times" dir="ltr"><span id="ae-elapsed">0:00</span><span id="ae-duration">0:00</span></div>
        <div class="ae-transport" dir="rtl"><button type="button" class="ae-side-btn" data-action="library" aria-label="المكتبة" title="المكتبة"></button><div class="ae-transport-core" dir="ltr"><button type="button" data-action="parts" aria-label="الفهرس الصوتي" title="الفهرس الصوتي"><svg class="reader-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M9 6h12M9 12h12M9 18h12M3 6h.01M3 12h.01M3 18h.01"/></svg></button><button type="button" data-action="back" aria-label="رجوع 15 ثانية" title="رجوع 15 ثانية"></button><button type="button" data-action="play" id="ae-play" aria-label="تشغيل" title="تشغيل"></button><button type="button" data-action="forward" aria-label="تقديم 15 ثانية" title="تقديم 15 ثانية"></button><button type="button" data-action="convert-book" aria-label="تحويل الكتاب" title="تحويل الكتاب"><svg class="reader-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/></svg></button></div><button type="button" class="ae-side-btn" data-action="reader-settings" aria-label="الإعدادات" title="الإعدادات"></button></div>

        <div class="ae-delivery"><p id="ae-status" role="status" aria-live="polite"></p><button data-action="retry" id="ae-retry" hidden>إعادة المحاولة من موضعي</button></div><p id="ae-timer"></p>
        <dialog id="ae-usage" aria-labelledby="ae-usage-title"><div class="ae-quota-heading"><h2 id="ae-usage-title">الصوت والاستخدام</h2><button data-action="close-usage" autofocus>إغلاق</button></div>        <div class="ae-options"><label>السرعة<select id="ae-rate"><option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="1.75">1.75×</option><option value="2">2×</option></select></label><label>مؤقّت النوم<select id="ae-sleep"><option value="0">متوقف</option><option value="15">15 دقيقة</option><option value="30">30 دقيقة</option><option value="60">60 دقيقة</option><option value="chapter">نهاية الفصل</option></select></label><button data-action="bookmark">＋ حفظ علامة</button></div><strong id="ae-source"></strong><p id="ae-part"></p><p id="ae-storage" hidden></p><p id="ae-usage-status"></p>
        <section class="ae-quota" aria-labelledby="ae-quota-title"><div class="ae-quota-heading"><h2 id="ae-quota-title">رصيد التحويل الصوتي</h2><button data-action="refresh-quota">تحديث الرصيد</button></div><p id="ae-quota-freshness" role="status"></p><p id="ae-quota-chirp"></p><p id="ae-quota-wavenet"></p><p id="ae-quota-gemini"></p><p id="ae-quota-reset"></p><p id="ae-quota-local"></p><p id="ae-batch-status"></p><small>المقاطع المحفوظة لا تستهلك تحويلًا جديدًا. قد يفرض مزوّد الصوت حدودًا إضافية.</small></section>
        <p>صوت مولّد آليًا، يُحفظ لإعادة الاستماع. موضع الاستماع مستقل عن القراءة.</p></dialog>
      </main>
      <dialog id="ae-chapter-dialog" class="ae-sidebar" aria-label="فصول الكتاب الصوتية"><header class="ae-chapters-header"><h2>الفهرس الصوتي</h2><button type="button" data-action="close-chapters" aria-label="إغلاق الفصول" title="إغلاق"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></header><p id="ae-catalog-book"></p><div id="ae-production-tools"></div><div class="ae-catalog-search"><label for="ae-search">ابحث عن فصل أو جملة من المقطع</label><input id="ae-search" type="search" placeholder="اسم الفصل، رقمه، أو كلمات من النص" autocomplete="off"><label for="ae-filter">عرض المقاطع</label><select id="ae-filter"><option value="all">جميع المقاطع</option><option value="ready">المحوّلة</option><option value="missing">غير المحوّلة</option></select></div><p id="ae-results" role="status" aria-live="polite"></p><p id="ae-catalog-status" role="status" aria-live="polite"></p><div id="ae-chapters"></div><h2>علاماتك الصوتية</h2><div id="ae-bookmarks"></div><details><summary>إعدادات الصوت وتجهيز الفصول</summary><button data-action="settings">إعدادات الصوت</button></details></dialog>
    </div>`;
  document.body.append(screen);
  const $ = id => document.getElementById('ae-' + id);
  const key = suffix => `reader-audio-${book.id}-${suffix}`;
  const read = (suffix, fallback) => { try { return JSON.parse(localStorage.getItem(key(suffix))) || fallback; } catch { return fallback; } };
  const write = (suffix, value) => { try { localStorage.setItem(key(suffix), JSON.stringify(value)); } catch { $('status').textContent = 'تعذر حفظ موضع الاستماع على هذا الجهاز.'; } };
  const time = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  function persist() {
    const state = voice.snapshot;
    if (state.chapterId && state.chapterId === selected && (state.playing || state.paused)) {
      saved = { chapterId: state.chapterId, part: state.part, time: state.time, startBlock: state.startBlock };
      const signature = `${saved.chapterId}|${saved.part}|${saved.startBlock}|${Math.floor(saved.time)}`;
      if (signature !== lastSavedSignature) { write('progress', saved); lastSavedSignature = signature; }
    }
  }
  function start(chapterId, part = 0, offset = 0, startBlock = null) {
    selected = chapterId;
    voice.playChapter(chapterId, part, offset, startBlock);
    voice.setPlaybackRate(Number($('rate').value));
    render();

  }
  function checkSleep() {
    if (sleepUntil && Date.now() >= sleepUntil) { voice.pause(); sleepUntil = 0; $('sleep').value = '0'; }
  }
  const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  const fmt = value => Math.max(0, Number(value) || 0).toLocaleString('ar-SA');
  const date = value => new Intl.DateTimeFormat('ar-SA', { timeZone: 'Asia/Riyadh', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', calendar: 'gregory' }).format(new Date(value));
  function renderQuota() {
    const quota = voice.quota;
    const usage = quota.usage;
    const unlimited = quota.audioDailyLimitEnabled === false;
    setText($('quota-freshness'), quota.updatedAt ? `${quota.stale ? 'تعذر التحقق الآن؛ آخر رصيد معروف' : 'آخر تحديث من الخادم'}: ${date(quota.updatedAt)}${quota.persistent ? '' : ' · عدادات الخادم غير دائمة'}` : 'رصيد الخادم غير متاح الآن. اضغط تحديث الرصيد؛ لن نعرض رصيدًا تقديريًا على أنه مؤكد.');
    setText($('quota-chirp'), quota.configured?.googleTts === false ? 'Chirp غير مفعّل على الخادم؛ الرصيد الظاهر لهذا المحرّك لا يُستخدم حاليًا.' : unlimited && usage ? `Chirp: دون حد يومي. المتبقي هذا الشهر ${fmt(usage.chirpMonthlyCap - usage.chirpMonthlyChars)} حرف.` : usage ? `Chirp: المتبقي اليوم ${fmt(usage.chirpDailyCap - usage.chirpDailyChars)} حرف، والمتبقي هذا الشهر ${fmt(usage.chirpMonthlyCap - usage.chirpMonthlyChars)} حرف.${quota.configured?.googleTts === false ? ' هذا المحرّك غير مفعّل على الخادم.' : ''}` : 'Chirp: لم يصل رصيد الخادم بعد.');
    setText($('quota-wavenet'), quota.configured?.googleTts === false ? 'WaveNet غير مفعّل على الخادم.' : usage ? `WaveNet: المتبقي هذا الشهر ${fmt(usage.wavenetMonthlyCap - usage.wavenetMonthlyChars)} حرف، من حصة التطبيق ${fmt(usage.wavenetMonthlyCap)} حرف.` : 'WaveNet: لم يصل رصيد الخادم بعد.');
    setText($('quota-gemini'), quota.freeGeminiSelected ? (quota.geminiFree?.configured ? `Gemini المجاني: ${fmt(quota.geminiFree.projectCount)} مشروع، و${fmt(quota.geminiFree.keyCount)} مفتاح. ${usage?.geminiFreeTtsDailyRequests == null ? 'تعذر التحقق من عدد المحاولات.' : `محاولات اليوم: ${fmt(usage.geminiFreeTtsDailyRequests)}.`} حدود Google تختلف حسب المشروع؛ لا توجد حصة حروف شهرية مؤكدة هنا.` : 'لم تُضف مشاريع Gemini مجانية بعد. افتح صفحة التكامل لإعدادها.') : unlimited && usage ? `Gemini الصوتي: دون حد يومي داخل التطبيق. الاستخدام اليوم: ${fmt(usage.geminiTtsDailyRequests)} طلب تحويل.` : usage ? `Gemini الصوتي: المتبقي اليوم ${fmt(usage.geminiTtsDailyCap - usage.geminiTtsDailyRequests)} طلب تحويل؛ المستخدم ${fmt(usage.geminiTtsDailyRequests)} والحد ${fmt(usage.geminiTtsDailyCap)}.${quota.configured?.gemini === false ? ' هذا المحرّك غير مفعّل على الخادم.' : ''}` : 'Gemini الصوتي: لم يصل رصيد الخادم بعد.');
    setText($('quota-reset'), quota.freeGeminiSelected ? (quota.geminiFree?.dailyReset ? `يتجدد عداد محاولات Gemini في ${date(quota.geminiFree.dailyReset)} بتوقيت الرياض. راجع حصة كل مشروع في AI Studio.` : 'لم يصل موعد تجدد عداد Gemini بعد.') : unlimited ? `لا توجد حصة يومية للتحويل. يتجدد حد Chirp وWaveNet الشهري في ${date(quota.monthlyReset)} بتوقيت الرياض.` : `يتجدد الحد اليومي في ${date(quota.dailyReset)}، والشهري في ${date(quota.monthlyReset)}، بتوقيت الرياض.`);
    $('quota-local').hidden = unlimited || (quota.configured?.googleTts === false && !quota.bypassDaily);
    setText($('quota-local'), quota.bypassDaily ? 'تجاوز الحد اليومي مفعّل من إعداداتك؛ يبقى الحد الشهري قائمًا.' : `حماية هذا الجهاز لـ Chirp: ${fmt(quota.local.remainingDailyChars)} حرف متبقٍ اليوم، و${fmt(quota.local.remainingMonthlyChars)} حرف هذا الشهر.`);
    const batch = quota.batch;
    setText($('batch-status'), batch.running ? `التجهيز جارٍ: ${fmt(batch.completed)} من ${fmt(batch.total)} مقطع جاهز · ${fmt(batch.generated)} مولّد حديثًا. ${batch.current || ''}` : batch.total ? `آخر تجهيز: ${fmt(batch.completed)} من ${fmt(batch.total)} مقطع جاهز · ${fmt(batch.generated)} مولّد حديثًا. يمكنك استكمال المحفوظ من إعدادات تجهيز الفصول.` : 'يُجهّز كل مقطع عند طلبه. تجهيز الكتاب كاملًا متاح من إعدادات الصوت.');
  }
  function render() {
    const state = voice.snapshot;
    if (state.chapterId && (state.playing || state.paused || state.phase === 'loading')) selected = state.chapterId;
    const chapter = voice.chapters.find(ch => ch.id === selected) || voice.chapters[0];
    $('current').textContent = chapter?.title
      ? (chapter.reader ? `${chapter.title} · القارئ: ${chapter.reader.name}` : chapter.title)
      : 'لا توجد فصول صوتية';
    const part = state.chapterId === selected ? state.part : saved.part || 0;
    $('part').textContent = chapter ? `المقطع ${Math.min(part + 1, chapter.parts)} من ${chapter.parts}` : '';
    const isLoading = state.replyLoading || state.phase === 'loading';
    const isPlaying = state.playing || state.replyPlaying;
    const sideSettingsBtn = screen.querySelector('[data-action="reader-settings"]');
    if (sideSettingsBtn) {
      const inDiscuss = Boolean(state.inDiscussion);
      const wantIcon = inDiscuss ? 'message' : 'settings';
      if (sideSettingsBtn.dataset.iconState !== wantIcon) {
        sideSettingsBtn.dataset.iconState = wantIcon;
        if (window.ReaderIcons?.[wantIcon]) sideSettingsBtn.innerHTML = window.ReaderIcons[wantIcon];
        const lbl = inDiscuss ? 'المحادثة' : 'الإعدادات';
        sideSettingsBtn.setAttribute('aria-label', lbl);
        sideSettingsBtn.title = lbl;
        sideSettingsBtn.classList.toggle('is-discussion-active', inDiscuss);
      }
    }
    $('play').classList.toggle('is-loading', isLoading);
    if (isLoading) {
      $('play').innerHTML = '<svg class="reader-icon ae-spinner" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
      $('play').setAttribute('aria-label', 'جارٍ تحميل الرد…');
    } else {
      const playIcon = window.ReaderIcons?.[isPlaying ? 'pause' : 'play'];
      if (playIcon) $('play').innerHTML = playIcon; else $('play').textContent = isPlaying ? 'Ⅱ' : '▶';
      $('play').setAttribute('aria-label', isPlaying ? 'إيقاف مؤقت' : 'تشغيل');
    }
    $('seek').disabled = !state.duration;
    if (!seeking) { $('seek').max = state.duration || 1; $('seek').value = state.time; }
    $('elapsed').textContent = time(state.time); $('duration').textContent = time(state.duration);
    setText($('usage-status'), state.status || 'جاهز للاستماع.');
    setText($('status'), state.replyLoading ? 'جارٍ تحضير رد النقاش…' : state.replyPlaying ? 'جارٍ قراءة رد النقاش' : state.phase === 'error' ? (state.status || 'تعذر تشغيل الصوت. أعد المحاولة.') : state.phase === 'loading' ? 'جارٍ تجهيز الصوت…' : state.playing ? 'جارٍ الاستماع' : state.paused ? 'متوقف مؤقتًا' : 'جاهز للاستماع. اضغط تشغيل للمتابعة من آخر موضع.');
    const sources = { idle: 'لم يُطلب صوت بعد', checking: 'فحص المقاطع المحفوظة أولًا؛ قد يُولّد المقطع إن لم يوجد', cache: 'محفوظ على جهازك · دون تحويل جديد', 'cloud-cache': 'محفوظ على الخادم · دون تحويل جديد', network: 'صوت مولّد حديثًا · احتُسب ضمن التحويل', unknown: 'وصل الصوت؛ لم يحدد الخادم هل كان محفوظًا أم مولّدًا حديثًا' };
    setText($('source'), state.phase === 'error' && state.source === 'checking' ? 'تعذر إكمال الطلب · يمكنك إعادة المحاولة' : sources[state.source] || sources.idle);
    $('retry').hidden = state.phase !== 'error';
    screen.querySelector('.ae-delivery').hidden = !state.replyLoading && !['error', 'loading'].includes(state.phase);
    $('storage').hidden = state.storageAvailable;
    setText($('storage'), state.storageAvailable ? '' : 'تعذر الحفظ على هذا الجهاز. يمكن جلب المقاطع المحفوظة على الخادم؛ وقد تحتاج إلى اتصال عند العودة إليها.');
    renderQuota();
    highlightCurrent(state);
    $('timer').textContent = sleepUntil ? `يتوقف الاستماع بعد ${Math.ceil(Math.max(0, sleepUntil - Date.now()) / 60000)} دقيقة` : endOfChapter ? 'يتوقف الاستماع عند نهاية الفصل.' : '';
    markCurrentChapter();
    if (selected !== lastExpandedChapter) {
      const section = [...$('chapters').children].find(item => item.dataset.chapterId === selected);
      if (section) { section.open = true; fillParts(section); }
      lastExpandedChapter = selected;
    }
    $('chapters').querySelectorAll('details[open]').forEach(updateParts);
    followCurrent();

  }
  function catalogPosition(){
    const state=voice.snapshot;
    const chapterId=state.chapterId||selected;
    const readingPart=pendingBlock===null?-1:voice.getChapterParts(chapterId).findIndex(part=>part.blockIndexes.includes(pendingBlock));
    return {chapterId,part:state.chapterId===chapterId?state.part:readingPart>=0?readingPart:saved.chapterId===chapterId?saved.part||0:0};
  }
  function markCurrentChapter(){
    const state=voice.snapshot,position=catalogPosition();
    screen.querySelectorAll('[data-chapter]').forEach(summary=>{
      const current=summary.dataset.chapter===position.chapterId;
      if(current)summary.setAttribute('aria-current','location');else summary.removeAttribute('aria-current');
      const badge=summary.querySelector('.ae-current-chapter');
      badge.hidden=!current;
      if(current)badge.textContent=state.phase==='loading'?'جارٍ الانتقال إلى هذا الفصل':state.playing?'تستمع الآن':state.paused?'توقفت هنا':'موضعك الحالي';
    });
  }
  function followCurrent(force = false) {
    const state = catalogPosition();
    if (screen.hidden || !$('chapter-dialog').open || !state.chapterId) return;
    const signature = `${state.chapterId}:${state.part}`;
    if (!force && signature === followedPart) return;
    const section = [...$('chapters').children].find(el => el.dataset.chapterId === state.chapterId);
    if (!section) return;
    section.open = true; fillParts(section); updateParts(section);
    const item = section.querySelector(`[data-part-index="${state.part}"]`);
    if (!item) return;
    followedPart = signature;
    requestAnimationFrame(() => {
      if (screen.hidden || followedPart !== signature) return;
      item.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    });
  }
  const normalizeSearch=text=>String(text).normalize('NFKD').replace(/[\u064b-\u065f\u0670ـ]/g,'').replace(/[أإآٱ]/g,'ا').replace(/ى/g,'ي').toLowerCase().trim();
  const firstSentence=text=>text.replace(/\s+/g,' ').trim().match(/^.*?[.!؟?](?=\s|$)|^.+$/u)?.[0]||'مقطع صوتي';
  function partSource(chapterId,part){
    const chapter=voice.chapters.find(ch=>ch.id===chapterId);
    return {id:part.id,text:part.text,voice:voice.getChapterReader(chapterId)?.id,title:chapter?.title||'',kind:'قراءة'};
  }
  async function checkPart(section,part){
    const key=part.id;
    if(!window.AudioProduction||availability.has(key))return;
    availability.set(key,'checking');
    try{availability.set(key,await scheduleProbe(()=>window.AudioProduction.hasSource(partSource(section.dataset.chapterId,part)))?'ready':'missing');}
    catch{availability.set(key,'unknown');}
    if(section.isConnected){updateParts(section);filterCatalog(false);}
  }
  function fillParts(section) {
    const list=section.querySelector('.ae-parts-list');
    if(list.childElementCount)return;
    for(const part of voice.getChapterParts(section.dataset.chapterId)){
      const row=document.createElement('div');row.className='ae-part-row';row.dataset.partIndex=part.index;
      const button=document.createElement('button');button.type='button';button.className='ae-part-button';
      button.setAttribute('aria-label',`تشغيل المقطع ${part.number}: ${firstSentence(part.text)}`);
      const title=document.createElement('strong');title.textContent=firstSentence(part.text);
      const preview=document.createElement('span');preview.className='ae-part-preview';preview.textContent=`المقطع ${part.number}`;
      const cache=document.createElement('small');cache.className='ae-part-cache';
      button.append(title,preview,cache);button.onclick=()=>start(section.dataset.chapterId,part.index);
      const convert=document.createElement('button');convert.type='button';convert.className='ae-convert-part';
      convert.innerHTML='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/></svg>';
      convert.title=`تحويل المقطع ${part.number} إلى صوت`;convert.setAttribute('aria-label',convert.title);
      convert.onclick=async()=>{
        if(!window.AudioProduction)return;
        converting.add(part.id);updateParts(section);
        try{await window.AudioProduction.convertSource(partSource(section.dataset.chapterId,part));availability.set(part.id,'ready');$('catalog-status').textContent=`اكتمل تحويل المقطع ${part.number}.`;}
        catch(error){$('catalog-status').textContent=error.name==='AbortError'?'أُوقف التحويل.':error.message;}
        finally{converting.delete(part.id);updateParts(section);filterCatalog(false);}
      };
      row.append(button,convert);list.append(row);if(section.open)checkPart(section,part);
    }
    updateParts(section);
  }
  function updateParts(section){
    const state=catalogPosition(),parts=voice.getChapterParts(section.dataset.chapterId);
    const chapter=voice.chapters.find(ch=>ch.id===section.dataset.chapterId);
    setText(section.querySelector('.ae-chapter-meta'),`${parts.length} مقطع${chapter?.reader?' · '+chapter.reader.name:''}`);
    section.querySelectorAll('.ae-part-row').forEach(row=>{
      const part=parts[Number(row.dataset.partIndex)];if(!part)return;
      const button=row.querySelector('.ae-part-button'),convert=row.querySelector('.ae-convert-part');
      const current=state.chapterId===section.dataset.chapterId&&state.part===part.index;
      if(current){row.setAttribute('aria-current','step');button.setAttribute('aria-current','step');}else{row.removeAttribute('aria-current');button.removeAttribute('aria-current');}
      const production=window.AudioProduction?.stateForSource(partSource(section.dataset.chapterId,part));
      const ready=production?.phase==='ready'||part.cached||availability.get(part.id)==='ready';
      const working=converting.has(part.id)||['checking','converting'].includes(production?.phase);
      const failed=production?.phase==='error';
      row.dataset.conversion=working?'pending':ready?'ready':failed?'error':'idle';
      row.setAttribute('aria-busy',String(working));
      row.dataset.ready=ready?'true':'false';
      const checked=availability.get(part.id);
      const status=working?(production?.phase==='checking'?'في الانتظار — جارٍ فحص الصوت المحفوظ…':'جارٍ التحويل…'):ready?'محوّلة ✓':failed?'تعذر التحويل — أعد المحاولة':checked==='missing'?'غير محوّلة':checked==='unknown'?'تعذر فحص التخزين': 'جارٍ فحص التخزين…';
      setText(row.querySelector('.ae-part-cache'),`${part.estimatedMinutes?'~'+part.estimatedMinutes.toLocaleString('ar-SA')+' د · ':''}${status}`);
      button.disabled=!ready||working;
      convert.hidden=ready&&!working;convert.disabled=working||!window.AudioProduction||window.AudioProduction.busy;
      const icon=working?'pending':failed?'retry':'convert';
      if(convert.dataset.icon!==icon){
        convert.dataset.icon=icon;
        convert.innerHTML=working?'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity=".2"/><path d="M12 3a9 9 0 0 1 9 9"/></svg>':failed?'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M20 4v6h-6M20 10a8 8 0 1 0 0 5"/></svg>':'<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/></svg>';
      }
      const label=working?`المقطع ${part.number}: في انتظار اكتمال التحويل`:failed?`إعادة تحويل المقطع ${part.number}`:`تحويل المقطع ${part.number} إلى صوت`;
      convert.setAttribute('aria-label',label);convert.title=label;convert.setAttribute('aria-busy',String(working));
      convert.classList.toggle('is-loading',working);
    });
  }
  function filterCatalog(expand=true){
    const query=normalizeSearch($('search').value),filter=$('filter').value;let matches=0;
    for(const [index,section] of [...$('chapters').children].entries()){
      const chapter=voice.chapters.find(ch=>ch.id===section.dataset.chapterId);
      if(!chapter)continue;
      const chapterMatch=normalizeSearch(`${index+1} ${chapter.title}`).includes(query);
      const parts=voice.getChapterParts(chapter.id);
      if((filter!=='all'||query&&(chapterMatch||parts.some(part=>normalizeSearch(part.text).includes(query)))))fillParts(section);
      let visible=0;
      for(const part of parts){
        if(filter!=='all')checkPart(section,part);
        const ready=window.AudioProduction?.stateForSource(partSource(chapter.id,part))?.phase==='ready'||part.cached||availability.get(part.id)==='ready';
        const known=ready||availability.get(part.id)==='missing';
        const show=(!query||chapterMatch||normalizeSearch(part.text).includes(query))&&(filter==='all'||filter==='ready'&&ready||filter==='missing'&&known&&!ready);
        const row=section.querySelector(`[data-part-index="${part.index}"]`);if(row)row.hidden=!show;
        if(show)visible++;
      }
      section.hidden=!visible;matches+=visible;
      if(expand&&(query||filter!=='all')&&visible)section.open=true;
    }
    $('results').textContent=matches?`${matches.toLocaleString('ar-SA')} مقطع${query?' يطابق البحث':''}`:'لا توجد مقاطع مطابقة. جرّب كلمات أخرى أو غيّر التصفية.';
  }
  function openCatalog(){
    if(screen.hidden)open();
    window.ReaderSettings?.close();
    $('catalog-book').textContent=book.title;
    $('search').value='';$('filter').value='all';
    if(!$('chapter-dialog').open)$('chapter-dialog').showModal();
    filterCatalog();markCurrentChapter();
    const position=catalogPosition();
    const section=[...$('chapters').children].find(item=>item.dataset.chapterId===position.chapterId);
    if(section){section.open=true;fillParts(section);updateParts(section);section.querySelector('summary').focus({preventScroll:true});}
    else $('search').focus({preventScroll:true});
    followCurrent(true);
  }
  $('search').addEventListener('input',()=>filterCatalog());$('filter').addEventListener('change',()=>filterCatalog());
  window.addEventListener('audio-production-state-changed',event=>{
    const trigger=screen.querySelector('[data-action="convert-book"]');
    trigger.disabled=Boolean(window.AudioProduction?.busy);trigger.setAttribute('aria-busy',String(trigger.disabled));
    if(event.detail?.source){$('chapters').querySelectorAll('details[open]').forEach(updateParts);filterCatalog(false);return;}
    if(window.AudioProduction?.busy){$('chapters').querySelectorAll('details[open]').forEach(updateParts);return;}
    availability.clear();
    $('chapters').querySelectorAll('details[open]').forEach(section=>{updateParts(section);for(const part of voice.getChapterParts(section.dataset.chapterId))checkPart(section,part);});
  });
  function renderChapters() {
    $('chapters').replaceChildren(); lastExpandedChapter = null; followedPart = null;
    for (const [i, chapter] of voice.chapters.entries()) {
      const section = document.createElement('details'); section.className = 'ae-chapter'; section.dataset.chapterId = chapter.id;
      const summary = document.createElement('summary'); summary.dataset.chapter = chapter.id;
      const name = document.createElement('span'); name.textContent = `${i + 1}. ${chapter.title}`;
      const meta = document.createElement('small'); meta.className = 'ae-chapter-meta'; meta.textContent = chapter.reader ? `القارئ: ${chapter.reader.name}` : 'عرض مقاطع الفصل';
      const list = document.createElement('div'); list.className = 'ae-parts-list';
      const badge=document.createElement('span');badge.className='ae-current-chapter';badge.hidden=true;
      summary.append(name, badge, meta); section.append(summary, list);
      section.addEventListener('toggle', () => { if (section.open) {fillParts(section);for(const part of voice.getChapterParts(section.dataset.chapterId))checkPart(section,part);} });
      $('chapters').append(section);
    }
    renderMarks();filterCatalog(false);
  }
  function renderMarks() {
    $('bookmarks').replaceChildren();
    if (!marks.length) $('bookmarks').textContent = 'احفظ فكرة لتعود إليها لاحقًا.';
    marks.forEach((mark, index) => {
      const row = document.createElement('div'); row.className = 'ae-mark';
      const btn = document.createElement('button');
      btn.textContent = `${voice.chapters.find(ch => ch.id === mark.chapterId)?.title || 'فصل'} · المقطع ${mark.part + 1} · ${time(mark.time)}`;
      btn.onclick = () => start(mark.chapterId, mark.part, mark.time, mark.startBlock);
      const remove = document.createElement('button'); remove.textContent = 'حذف'; remove.setAttribute('aria-label', `حذف العلامة ${index + 1}`);
      remove.onclick = () => { marks.splice(index, 1); write('bookmarks', marks); renderMarks(); };
      row.append(btn, remove); $('bookmarks').append(row);
    });
  }
  function open() {
    if (!voice) return;
    lastFocus = document.activeElement;
    try { sessionStorage.setItem(`reader-inline-player-${book.id}`, '1'); } catch {}
    if (screen.hidden) { document.body.dataset.unifiedAudio = 'true'; screen.hidden = false; }
    if (!document.getElementById('view-reader').classList.contains('active')) window.LibbyApp.openReader();
    const url = new URL(location.href); url.searchParams.delete('edition'); url.searchParams.set('view', 'reader'); history.replaceState(null, '', url);
    document.getElementById('voice-ai-dock').hidden = true;
    voice.refreshStatus().then(() => { if (!screen.hidden) renderQuota(); });
    selected = voice.snapshot.chapterId || saved.chapterId || voice.chapters[0]?.id;
    pendingBlock = null;
    if (!voice.snapshot.playing && !voice.snapshot.paused && !saved.chapterId) {
      const full = [...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li,#book-article figure,#book-article table')];
      const target = full[window.LibbyApp.state.readingLocation?.block];
      const blocks = [...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li')];
      const index = blocks.indexOf(target);
      if (index >= 0) for (const chapter of voice.chapters) {
        if (voice.getChapterParts(chapter.id).some(part => part.blockIndexes.includes(index))) { selected = chapter.id; pendingBlock = index; break; }
      }
    }
    renderChapters(); render();
    clearInterval(timer); timer = setInterval(() => {
      checkSleep();
      persist(); render();
      if (Date.now() - lastStatusRefresh > 30000) { lastStatusRefresh = Date.now(); voice.refreshStatus(); }
    }, 1000);
    resizePlayer();
  }
  function close() {
    if (!voice) return;
    if ($('usage').open) $('usage').close();
    try { sessionStorage.removeItem(`reader-inline-player-${book.id}`); } catch {}
    persist(); voice.pause(); screen.hidden = true; delete document.body.dataset.unifiedAudio;
    if ($('chapter-dialog').open) $('chapter-dialog').close();
    clearHighlight(); resizePlayer();
    document.querySelectorAll('#view-cover,#view-reader').forEach(el => { el.inert = false; });
    clearInterval(timer); sleepUntil = 0; endOfChapter = false; $('sleep').value = '0';
    document.getElementById('voice-ai-dock').hidden = true;
    const url = new URL(location.href); url.searchParams.set('edition', 'text'); history.replaceState(null, '', url);
    lastFocus?.focus();
  }
  document.addEventListener('click', event => {
    if (!event.target.closest('#audio-edition, #settings-audio, #settings-services')) return;
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'usage') { if (window.ReaderSettings) window.ReaderSettings.open('audio'); else $('usage').showModal(); }
    if (action === 'library') { window.BookLibrary?.open(); return; }
    if (action === 'reader-settings') {
      if (voice.snapshot.inDiscussion) window.ReaderSettings?.openChat();
      else window.ReaderSettings?.open('reading');
      return;
    }
    if (action === 'close-usage') $('usage').close();
    if (action === 'close-chapters') $('chapter-dialog').close();
    if (action === 'close') { close(); return; }
    const state = voice.snapshot;
    if (action === 'parts') { openCatalog(); return; }
    if (action === 'convert-book') { openCatalog(); document.getElementById('audio-produce-book')?.focus(); window.AudioProduction?.run(true); return; }
    if (action === 'play' || action === 'retry') {
      if (state.replyPlaying || state.replyLoading) { voice.stopReplyAudio?.(); render(); return; }
      if (state.inDiscussion) { voice.replayLastReply?.(); render(); return; }
      const wasPlaying = state.playing;
      if (state.playing || state.paused) {
        voice.togglePlayPause();
        if (!wasPlaying && state.blockIndexes?.length) revealSpokenBlock(state.blockIndexes[0]);
      }
      else if (pendingBlock !== null) { const index = pendingBlock; pendingBlock = null; voice.playFromBlock(index); revealSpokenBlock(index); }
      else if (state.chapterId === selected) { start(selected, state.part, state.time, state.startBlock); if (state.blockIndexes?.length) revealSpokenBlock(state.blockIndexes[0]); }
      else if (selected) {
        const startPart = saved.chapterId === selected ? saved.part : 0;
        const startTime = saved.chapterId === selected ? saved.time : 0;
        const startBlock = saved.chapterId === selected ? saved.startBlock : null;
        start(selected, startPart, startTime, startBlock);
        const parts = voice.getChapterParts(selected);
        const targetBlock = Number.isInteger(startBlock) ? startBlock : parts?.[startPart]?.blockIndexes?.[0];
        if (Number.isInteger(targetBlock)) revealSpokenBlock(targetBlock);
      }
    }
    if (action === 'back' || action === 'forward') voice.seek(state.time + (action === 'back' ? -15 : 15));
    if (action === 'bookmark' && state.chapterId) { marks.push({ chapterId: state.chapterId, part: state.part, time: state.time, startBlock: state.startBlock }); write('bookmarks', marks); renderMarks(); }
    if (action === 'refresh-quota') { voice.refreshStatus().then(renderQuota); }
    if (action === 'settings' || action === 'prepare') {
      if (window.ReaderSettings) { window.ReaderSettings.open(action === 'settings' ? 'audio' : 'services'); if (action === 'prepare') document.getElementById('settings-usage').open = true; }
      else voice.openDock(action === 'settings' ? 'settings' : 'read');
    }
    render();
  });
  $('seek').addEventListener('pointerdown', () => { seeking = true; });
  $('seek').addEventListener('touchstart', () => { seeking = true; }, { passive: true });
  const finishSeek = () => { seeking = false; };
  $('seek').addEventListener('change', finishSeek);
  window.addEventListener('pointerup', finishSeek);
  window.addEventListener('pointercancel', finishSeek);
  window.addEventListener('touchend', finishSeek, { passive: true });
  $('seek').oninput = event => { voice.seek(Number(event.target.value)); setText($('elapsed'), time(Number(event.target.value))); };
  $('rate').onchange = () => { voice.setPlaybackRate(Number($('rate').value)); write('rate', $('rate').value); };
  $('sleep').onchange = () => { endOfChapter = $('sleep').value === 'chapter'; sleepUntil = !endOfChapter && Number($('sleep').value) ? Date.now() + Number($('sleep').value) * 60000 : 0; render(); };
  screen.addEventListener('keydown', event => {
    if (event.target.matches('input,select,button,summary') || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.code === 'Space') { event.preventDefault(); $('play').click(); }
  });
  window.addEventListener('pagehide', () => { if (voice && !screen.hidden) persist(); });
  document.addEventListener('visibilitychange', () => { if (voice && !screen.hidden) persist(); });
  let highlighted = [], highlightedSignature = null;
  function revealSpokenBlock(spokenIndex) {
    if (!Number.isInteger(spokenIndex) || spokenIndex < 0) return;
    const spokenBlocks = [...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li')];
    const targetEl = spokenBlocks[spokenIndex];
    if (!targetEl || typeof window.LibbyApp?.restoreProgress !== 'function') return;
    const fullBlocks = [...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li,#book-article figure,#book-article table')];
    const fullIdx = fullBlocks.indexOf(targetEl);
    if (fullIdx >= 0) {
      window.LibbyApp.restoreProgress({ page: window.LibbyApp.state.currentPage, location: { block: fullIdx, offset: 0 }, pause: window.LibbyApp.state.pauseMarker });
    }
  }
  function clearHighlight() {
    highlighted.forEach(el => el.classList.remove('is-spoken-block'));
    highlighted = []; highlightedSignature = null;
  }
  let lastAnnotatedSignature = null;
  function annotateAudioUnits(force = false) {
    if (!voice) return;
    const blocks = [...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li')];
    if (!blocks.length) return;
    const chapters = voice.chapters || [];
    const sig = chapters.map(ch => `${ch.id}:${ch.parts}:${ch.cached}`).join('|') + `|${blocks.length}`;
    if (!force && sig === lastAnnotatedSignature) return;
    lastAnnotatedSignature = sig;
    blocks.forEach(el => {
      el.classList.remove('audio-unit-block', 'audio-unit-start', 'is-audio-ready', 'is-audio-pending');
      delete el.dataset.audioUnitId;
      delete el.dataset.audioUnitLabel;
    });
    for (const ch of chapters) {
      const parts = voice.getChapterParts(ch.id);
      for (const part of parts) {
        if (!part.blockIndexes?.length) continue;
        part.blockIndexes.forEach((bIdx, pos) => {
          const el = blocks[bIdx];
          if (!el) return;
          el.classList.add('audio-unit-block', part.cached ? 'is-audio-ready' : 'is-audio-pending');
          el.dataset.audioUnitId = part.id || `${ch.id}:${part.index}`;
          if (pos === 0) el.classList.add('audio-unit-start');
        });
      }
    }
  }
  function highlightCurrent(state) {
    annotateAudioUnits();
    if (screen.hidden) return;
    const signature = `${state.chapterId}:${state.part}:${state.startBlock}`;
    if (signature === highlightedSignature || !state.blockIndexes?.length) return;
    clearHighlight(); highlightedSignature = signature;
    const blocks = [...document.querySelectorAll('#book-article p,#book-article h1,#book-article h2,#book-article h3,#book-article h4,#book-article li')];
    highlighted = state.blockIndexes.map(index => blocks[index]).filter(Boolean);
    highlighted.forEach(el => el.classList.add('is-spoken-block'));
    if (state.playing) revealSpokenBlock(state.blockIndexes[0]);
  }
  let measuredHeight = 0;
  function resizePlayer() {
    const height = screen.hidden ? 0 : Math.ceil(screen.getBoundingClientRect().height);
    if (height === measuredHeight) return;
    measuredHeight = height;
    document.documentElement.style.setProperty('--inline-audio-height', height + 'px');
    requestAnimationFrame(() => window.LibbyApp?.recalculatePagination());
  }
  new ResizeObserver(resizePlayer).observe(screen);
  const actionBar = document.createElement('div');
  actionBar.id = 'paragraph-actions';
  actionBar.setAttribute('role', 'toolbar');
  actionBar.setAttribute('aria-label', 'خيارات المقطع المحدد');
  actionBar.hidden = true;

  const metaRow = document.createElement('div');
  metaRow.id = 'paragraph-meta';
  metaRow.dir = 'ltr';

  const btnRow = document.createElement('div');
  btnRow.className = 'paragraph-btn-row';

  const readBtn = document.createElement('button');
  readBtn.id = 'paragraph-read';
  readBtn.type = 'button';
  readBtn.setAttribute('aria-label', 'قراءة');
  readBtn.title = 'قراءة الوحدة الصوتية';
  readBtn.innerHTML = window.ReaderIcons?.volume || window.ReaderIcons?.play || '▶';

  const listen = document.createElement('button');
  listen.id = 'paragraph-listen';
  listen.type = 'button';
  listen.setAttribute('aria-label', 'نقاش');
  listen.title = 'نقاش حول هذا الجزء';
  listen.innerHTML = window.ReaderIcons?.message || '💬';

  const miniBookmarkSvg = '<svg class="pm-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z"/></svg>';
  const miniClockSvg = '<svg class="pm-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  const miniStatusEmptySvg = '<svg class="pm-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>';
  const miniStatusFilledSvg = '<svg class="pm-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><rect x="8.5" y="8.5" width="7" height="7" rx="1.2" fill="currentColor" stroke="none"/></svg>';

  btnRow.append(readBtn, listen);
  actionBar.append(metaRow, btnRow);
  document.body.append(actionBar);

  let chosenBlock = null;
  const article = document.getElementById('book-article');
  function showActionBarAt(clientX, clientY, blockEl) {
    const blocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
    const idx = blocks.indexOf(blockEl);
    if (idx < 0) return;
    chosenBlock = idx;
    const unit = voice?.findUnitForBlock?.(idx);
    if (unit) {
      const chNum = unit.chapterNumber || 1;
      const unitNum = unit.partNumber || 1;
      const mins = Number(unit.estimatedMinutes || 0).toFixed(1).replace(/\.0$/, '');
      const statusSvg = unit.cached ? miniStatusFilledSvg : miniStatusEmptySvg;
      metaRow.innerHTML = `<span class="pm-group">${miniBookmarkSvg}<span>${chNum}</span></span><span class="pm-unit">${unitNum}</span><span class="pm-group"><span>${mins}</span>${miniClockSvg}</span><span class="pm-status" title="${unit.cached ? 'تم التحويل' : 'لم يتم التحويل بعد'}">${statusSvg}</span>`;
      metaRow.hidden = false;
      readBtn.title = unit.cached ? `قراءة الوحدة ${unitNum} (محوّلة · ${mins} د)` : `قراءة الوحدة ${unitNum} (${mins} د)`;
    } else {
      metaRow.hidden = true;
      readBtn.title = 'قراءة الوحدة الصوتية';
    }
    actionBar.hidden = false;
    const barW = Math.max(128, actionBar.offsetWidth || 128);
    actionBar.style.left = Math.max(12, Math.min(innerWidth - barW - 12, clientX - barW / 2)) + 'px';
    actionBar.style.top = Math.max(72, Math.min(innerHeight - measuredHeight - 104, clientY + 12)) + 'px';
  }
  function handleTextSelection() {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
    const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    const block = node?.closest?.('p,h1,h2,h3,h4,li');
    if (!block || !article.contains(block)) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return;
    showActionBarAt(rect.left + rect.width / 2, rect.bottom, block);
  }
  article.addEventListener('click', event => {
    if (event.target.closest('a,button,input,sup') || window.getSelection()?.toString().trim()) return;
    const block = event.target.closest('p,h1,h2,h3,h4,li');
    if (!block || !article.contains(block) || !block.textContent.trim()) return;
    event.stopPropagation();
    window.LibbyApp.toggleHud(true);
    showActionBarAt(event.clientX, event.clientY, block);
  }, true);
  article.addEventListener('mouseup', () => setTimeout(handleTextSelection, 10));
  article.addEventListener('touchend', () => setTimeout(handleTextSelection, 80), { passive: true });
  readBtn.onclick = () => {
    actionBar.hidden = true;
    if (screen.hidden) open();
    persist();
    pendingBlock = null;
    if (Number.isInteger(chosenBlock)) {
      voice?.playFromBlock?.(chosenBlock);
    }
    render();
  };
  listen.onclick = () => {
    actionBar.hidden = true;
    if (screen.hidden) open();
    persist();
    voice?.discussAndSpeak?.('ادخل في الفكرة مباشرة دون أي تحية في البداية ودون أي توديع أو خاتمة في النهاية: وضّح جوهر هذا الفصل والفقرة واربطها بحالة عملية أو مثال واقعي.', { blockIndex: chosenBlock, forceSpeak: true });
    render();
  };
  document.addEventListener('click', event => { if (!article.contains(event.target) && !actionBar.contains(event.target)) actionBar.hidden = true; });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') actionBar.hidden = true; });
  window.addEventListener('reader-progress-changed', () => { actionBar.hidden = true; });
  window.AudioEdition = { open, close, openCatalog, get isOpen() { return !screen.hidden; }, listenToBlock(index) { open(); pendingBlock = null; return voice.playFromBlock(index); }, playChapter(id) { open(); start(id); }, chapterEnded() { if (endOfChapter) { endOfChapter = false; $('sleep').value = '0'; return true; } return false; } };
  function initialize() {
    voice = window.ReaderVoice; book = window.BookLibrary.activeBook;
    document.querySelectorAll('audio').forEach(audio => ['timeupdate', 'seeked', 'ratechange', 'loadedmetadata', 'play', 'pause', 'ended'].forEach(name => audio.addEventListener(name, () => { checkSleep(); if (!screen.hidden) render(); })));
    saved = read('progress', {});
    if (saved.chapterId) saved.chapterId = voice.resolveChapterId(saved.chapterId);
    marks = read('bookmarks', []); if (!Array.isArray(marks)) marks = [];
    $('rate').value = String(read('rate', '1')); if (!$('rate').value) $('rate').value = '1';
    $('title').textContent = book.title; $('author').textContent = book.author;

    document.getElementById('btn-voice-read')?.addEventListener('click', open);
    window.addEventListener('reader-voice-state-changed', () => { annotateAudioUnits(true); if (!screen.hidden) render(); });
    window.addEventListener('reader-opened', () => { annotateAudioUnits(true); if (screen.hidden) open(); });
    annotateAudioUnits(true);
    const readerActive = document.getElementById('view-reader')?.classList.contains('active');
    if (readerActive || new URLSearchParams(location.search).get('edition') === 'audio') open();
  }
  if (window.ReaderVoice) initialize(); else window.addEventListener('reader-voice-ready', initialize, { once: true });
})();
