/* Independent audiobook workspace. Audio positions never overwrite reading positions. */
(() => {
  'use strict';
  let voice, book, saved = {}, marks = [], selected, sleepUntil = 0, endOfChapter = false, timer;
  let lastExpandedChapter = null;
  let lastFocus, seeking = false, lastSavedSignature = null, lastStatusRefresh = 0;
  const screen = document.createElement('section');
  screen.id = 'audio-edition'; screen.hidden = true; screen.dir = 'rtl';
  screen.setAttribute('aria-label', 'الكتاب الصوتي');
  screen.innerHTML = `
    <header class="ae-header"><button data-action="library">المكتبة</button><a class="app-wordmark" href="./">مكتبة</a><button data-action="text">قراءة النص</button></header>
    <div class="ae-intro"><span class="section-eyebrow">الكتاب الصوتي</span><h1>استمع، وخذ الفكرة معك</h1></div>
    <div class="ae-layout">
      <main class="ae-main">
        <div class="ae-book-info"><div class="ae-art editorial-cover" aria-hidden="true"><span>مكتبة / مختارات</span><strong class="ae-cover-title"></strong><span class="ae-cover-author"></span></div><div class="ae-book-heading"><p class="ae-eyebrow">مساحة الاستماع</p><h2 id="ae-title"></h2><p id="ae-author"></p><h2 id="ae-current"></h2><p id="ae-part"></p><button data-action="parts" class="ae-show-parts">عرض مقاطع الفصل</button></div></div>
        <label class="ae-seek-label" for="ae-seek">موضع التشغيل داخل المقطع</label>
        <input id="ae-seek" type="range" min="0" max="1" value="0" step="1" dir="ltr" disabled>
        <div class="ae-times" dir="ltr"><span id="ae-elapsed">0:00</span><span id="ae-duration">0:00</span></div>
        <div class="ae-transport" dir="ltr"><button data-action="previous" aria-label="المقطع السابق">|◀</button><button data-action="back" aria-label="رجوع 15 ثانية">↶ 15</button><button data-action="play" id="ae-play" aria-label="تشغيل">▶</button><button data-action="forward" aria-label="تقديم 15 ثانية">15 ↷</button><button data-action="next" aria-label="المقطع التالي">▶|</button></div>
        <div class="ae-options"><label>السرعة<select id="ae-rate"><option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="1.75">1.75×</option><option value="2">2×</option></select></label><label>مؤقّت النوم<select id="ae-sleep"><option value="0">متوقف</option><option value="15">15 دقيقة</option><option value="30">30 دقيقة</option><option value="60">60 دقيقة</option><option value="chapter">نهاية الفصل</option></select></label><button data-action="bookmark">＋ حفظ علامة</button></div>
        <div class="ae-delivery"><strong id="ae-source"></strong><p id="ae-storage" hidden></p><p id="ae-status" role="status" aria-live="polite"></p><button data-action="retry" id="ae-retry" hidden>إعادة المحاولة من موضعي</button></div><p id="ae-timer"></p>
        <details class="ae-advanced"><summary>رصيد التحويل وتفاصيل الاستخدام</summary><section class="ae-quota" aria-labelledby="ae-quota-title"><div class="ae-quota-heading"><h2 id="ae-quota-title">رصيد التحويل الصوتي</h2><button data-action="refresh-quota">تحديث الرصيد</button></div><p id="ae-quota-freshness" role="status"></p><p id="ae-quota-chirp"></p><p id="ae-quota-gemini"></p><p id="ae-quota-reset"></p><p id="ae-quota-local"></p><p id="ae-batch-status"></p><small>المقاطع المحفوظة لا تستهلك تحويلًا جديدًا. قد يفرض مزوّد الصوت حدودًا إضافية.</small></section></details>
        <details class="ae-transcript"><summary>النص المسموع</summary><p id="ae-transcript"></p></details>
        <p class="ae-note">قراءة صوتية مولّدة آليًا. يُجهّز الصوت عند الطلب ويُحفظ محليًا؛ قد يحتاج المقطع غير المحفوظ إلى اتصال. تقدم الاستماع مستقل عن تقدم القراءة.</p>
      </main>
      <aside class="ae-sidebar"><h2>فصول الكتاب</h2><p>افتح الفصل واختر المقطع الذي تريد سماعه</p><div id="ae-chapters"></div><h2>علاماتك الصوتية</h2><div id="ae-bookmarks"></div><details><summary>إعدادات الصوت وتجهيز الفصول</summary><button data-action="settings">إعدادات الصوت</button><button data-action="prepare">تجهيز الكتاب للاستماع</button></details></aside>
    </div>`;
  document.body.append(screen);
  const $ = id => screen.querySelector('#ae-' + id);
  const key = suffix => `reader-audio-${book.id}-${suffix}`;
  const read = (suffix, fallback) => { try { return JSON.parse(localStorage.getItem(key(suffix))) || fallback; } catch { return fallback; } };
  const write = (suffix, value) => { try { localStorage.setItem(key(suffix), JSON.stringify(value)); } catch { $('status').textContent = 'تعذر حفظ موضع الاستماع على هذا الجهاز.'; } };
  const time = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  function persist() {
    const state = voice.snapshot;
    if (state.chapterId && state.chapterId === selected && (state.playing || state.paused)) {
      saved = { chapterId: state.chapterId, part: state.part, time: state.time };
      const signature = `${saved.chapterId}|${saved.part}|${Math.floor(saved.time)}`;
      if (signature !== lastSavedSignature) { write('progress', saved); lastSavedSignature = signature; }
    }
  }
  function start(chapterId, part = 0, offset = 0) {
    selected = chapterId;
    voice.playChapter(chapterId, part, offset);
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
    setText($('quota-gemini'), unlimited && usage ? `Gemini الصوتي: دون حد يومي داخل التطبيق. الاستخدام اليوم: ${fmt(usage.geminiTtsDailyRequests)} طلب تحويل.` : usage ? `Gemini الصوتي: المتبقي اليوم ${fmt(usage.geminiTtsDailyCap - usage.geminiTtsDailyRequests)} طلب تحويل؛ المستخدم ${fmt(usage.geminiTtsDailyRequests)} والحد ${fmt(usage.geminiTtsDailyCap)}.${quota.configured?.gemini === false ? ' هذا المحرّك غير مفعّل على الخادم.' : ''}` : 'Gemini الصوتي: لم يصل رصيد الخادم بعد.');
    setText($('quota-reset'), unlimited ? `لا توجد حصة يومية للتحويل. يتجدد حد Chirp الشهري في ${date(quota.monthlyReset)} بتوقيت الرياض.` : `يتجدد الحد اليومي في ${date(quota.dailyReset)}، والشهري في ${date(quota.monthlyReset)}، بتوقيت الرياض (03:00 صباحًا).`);
    $('quota-local').hidden = unlimited || (quota.configured?.googleTts === false && !quota.bypassDaily);
    setText($('quota-local'), quota.bypassDaily ? 'تجاوز الحد اليومي مفعّل من إعداداتك؛ يبقى الحد الشهري قائمًا.' : `حماية هذا الجهاز لـ Chirp: ${fmt(quota.local.remainingDailyChars)} حرف متبقٍ اليوم، و${fmt(quota.local.remainingMonthlyChars)} حرف هذا الشهر.`);
    const batch = quota.batch;
    setText($('batch-status'), batch.running ? `التجهيز جارٍ: ${fmt(batch.completed)} من ${fmt(batch.total)} مقطع جاهز · ${fmt(batch.generated)} مولّد حديثًا. ${batch.current || ''}` : batch.total ? `آخر تجهيز: ${fmt(batch.completed)} من ${fmt(batch.total)} مقطع جاهز · ${fmt(batch.generated)} مولّد حديثًا. يمكنك استكمال المحفوظ من إعدادات تجهيز الفصول.` : 'يُجهّز كل مقطع عند طلبه. تجهيز الكتاب كاملًا متاح من إعدادات الصوت.');
  }
  function render() {
    const state = voice.snapshot;
    if (state.chapterId && (state.playing || state.paused)) selected = state.chapterId;
    const chapter = voice.chapters.find(ch => ch.id === selected) || voice.chapters[0];
    $('current').textContent = chapter?.title || 'لا توجد فصول صوتية';
    const part = state.chapterId === selected ? state.part : saved.part || 0;
    $('part').textContent = chapter ? `المقطع ${Math.min(part + 1, chapter.parts)} من ${chapter.parts}` : '';
    const playIcon = window.ReaderIcons?.[state.playing ? 'pause' : 'play'];
    if (playIcon) $('play').innerHTML = playIcon; else $('play').textContent = state.playing ? 'Ⅱ' : '▶';
    $('play').setAttribute('aria-label', state.playing ? 'إيقاف مؤقت' : 'تشغيل');
    $('seek').disabled = !state.duration;
    if (!seeking) { $('seek').max = state.duration || 1; $('seek').value = state.time; }
    $('elapsed').textContent = time(state.time); $('duration').textContent = time(state.duration);
    setText($('transcript'), state.text || 'سيظهر هنا نص المقطع عند بدء الاستماع.');
    setText($('status'), state.status || 'جاهز للاستماع. اضغط تشغيل للمتابعة من آخر موضع.');
    const sources = { idle: 'لم يُطلب صوت بعد', checking: 'فحص المقاطع المحفوظة أولًا؛ قد يُولّد المقطع إن لم يوجد', cache: 'محفوظ على جهازك · دون تحويل جديد', 'cloud-cache': 'محفوظ على الخادم · دون تحويل جديد', network: 'صوت مولّد حديثًا · احتُسب ضمن التحويل', unknown: 'وصل الصوت؛ لم يحدد الخادم هل كان محفوظًا أم مولّدًا حديثًا' };
    setText($('source'), state.phase === 'error' && state.source === 'checking' ? 'تعذر إكمال الطلب · يمكنك إعادة المحاولة' : sources[state.source] || sources.idle);
    $('retry').hidden = state.phase !== 'error';
    $('storage').hidden = state.storageAvailable;
    setText($('storage'), state.storageAvailable ? '' : 'تعذر الحفظ على هذا الجهاز. يمكن جلب المقاطع المحفوظة على الخادم؛ وقد تحتاج إلى اتصال عند العودة إليها.');
    renderQuota();
    $('timer').textContent = sleepUntil ? `يتوقف الاستماع بعد ${Math.ceil(Math.max(0, sleepUntil - Date.now()) / 60000)} دقيقة` : endOfChapter ? 'يتوقف الاستماع عند نهاية الفصل.' : '';
    screen.querySelectorAll('[data-chapter]').forEach(summary => { summary.setAttribute('aria-current', String(summary.dataset.chapter === selected)); });
    if (selected !== lastExpandedChapter) {
      const section = [...$('chapters').children].find(item => item.dataset.chapterId === selected);
      if (section) { section.open = true; fillParts(section); }
      lastExpandedChapter = selected;
    }
    $('chapters').querySelectorAll('details[open]').forEach(updateParts);

  }
  function fillParts(section) {
    const list = section.querySelector('.ae-parts-list');
    if (list.childElementCount) return;
    const parts = voice.getChapterParts(section.dataset.chapterId);
    for (const part of parts) {
      const button = document.createElement('button'); button.type = 'button';
      button.className = 'ae-part-button'; button.dataset.partIndex = part.index;
      button.setAttribute('aria-label', `تشغيل المقطع ${part.number}: ${part.preview}`);
      const title = document.createElement('strong'); title.textContent = `المقطع ${part.number}`;
      const preview = document.createElement('span'); preview.className = 'ae-part-preview'; preview.textContent = part.preview;
      const cache = document.createElement('small'); cache.className = 'ae-part-cache';
      button.append(title, preview, cache);
      button.onclick = () => start(section.dataset.chapterId, part.index);
      list.append(button);
    }
    updateParts(section);
  }
  function updateParts(section) {
    const state = voice.snapshot;
    const parts = voice.getChapterParts(section.dataset.chapterId);
    const cached = parts.filter(part => part.cached).length;
    setText(section.querySelector('.ae-chapter-meta'), `${parts.length} مقاطع · ${cached} محفوظة على جهازك · عرض المقاطع`);
    section.querySelectorAll('[data-part-index]').forEach(button => {
      const part = parts[Number(button.dataset.partIndex)];
      if (!part) return;
      const current = state.chapterId === section.dataset.chapterId && state.part === part.index;
      if (current) button.setAttribute('aria-current', 'step'); else button.removeAttribute('aria-current');
      setText(button.querySelector('.ae-part-cache'), `${current ? 'المقطع الحالي · ' : ''}${part.cached ? 'محفوظ على جهازك' : 'يُفحص المحفوظ على الخادم عند التشغيل'}`);
    });
  }
  function renderChapters() {
    $('chapters').replaceChildren(); lastExpandedChapter = null;
    for (const [i, chapter] of voice.chapters.entries()) {
      const section = document.createElement('details'); section.className = 'ae-chapter'; section.dataset.chapterId = chapter.id;
      const summary = document.createElement('summary'); summary.dataset.chapter = chapter.id;
      const name = document.createElement('span'); name.textContent = `${i + 1}. ${chapter.title}`;
      const meta = document.createElement('small'); meta.className = 'ae-chapter-meta'; meta.textContent = `${chapter.parts} مقاطع · ${chapter.cached} محفوظة على جهازك · عرض المقاطع`;
      const list = document.createElement('div'); list.className = 'ae-parts-list';
      summary.append(name, meta); section.append(summary, list);
      section.addEventListener('toggle', () => { if (section.open) fillParts(section); });
      $('chapters').append(section);
    }
    renderMarks();
  }
  function renderMarks() {
    $('bookmarks').replaceChildren();
    if (!marks.length) $('bookmarks').textContent = 'احفظ فكرة لتعود إليها لاحقًا.';
    marks.forEach((mark, index) => {
      const row = document.createElement('div'); row.className = 'ae-mark';
      const btn = document.createElement('button');
      btn.textContent = `${voice.chapters.find(ch => ch.id === mark.chapterId)?.title || 'فصل'} · المقطع ${mark.part + 1} · ${time(mark.time)}`;
      btn.onclick = () => start(mark.chapterId, mark.part, mark.time);
      const remove = document.createElement('button'); remove.textContent = 'حذف'; remove.setAttribute('aria-label', `حذف العلامة ${index + 1}`);
      remove.onclick = () => { marks.splice(index, 1); write('bookmarks', marks); renderMarks(); };
      row.append(btn, remove); $('bookmarks').append(row);
    });
  }
  function open() {
    if (!voice) return;
    lastFocus = document.activeElement;
    document.body.dataset.edition = 'audio'; screen.hidden = false;
    document.querySelectorAll('#view-cover,#view-reader').forEach(el => { el.inert = true; });
    const url = new URL(location.href); url.searchParams.set('edition', 'audio'); history.replaceState(null, '', url);
    document.getElementById('voice-ai-dock').hidden = true;
    voice.refreshStatus().then(() => { if (!screen.hidden) renderQuota(); });
    selected = voice.snapshot.chapterId || saved.chapterId || voice.chapters[0]?.id;
    renderChapters(); render();
    clearInterval(timer); timer = setInterval(() => {
      checkSleep();
      persist(); render();
      if (Date.now() - lastStatusRefresh > 30000) { lastStatusRefresh = Date.now(); voice.refreshStatus(); }
    }, 1000);
    screen.querySelector('button').focus({ preventScroll: true }); screen.scrollTop = 0;
  }
  function close() {
    if (!voice) return;
    persist(); voice.pause(); screen.hidden = true; delete document.body.dataset.edition;
    document.querySelectorAll('#view-cover,#view-reader').forEach(el => { el.inert = false; });
    clearInterval(timer); sleepUntil = 0; endOfChapter = false; $('sleep').value = '0';
    document.getElementById('voice-ai-dock').hidden = true;
    const url = new URL(location.href); url.searchParams.set('edition', 'text'); history.replaceState(null, '', url);
    lastFocus?.focus();
  }
  screen.addEventListener('click', event => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    const state = voice.snapshot;
    if (action === 'parts' && selected) {
      const section = [...$('chapters').children].find(item => item.dataset.chapterId === selected);
      if (section) { section.open = true; fillParts(section); section.scrollIntoView({ block: 'start', behavior: 'instant' }); section.querySelector('summary').focus({ preventScroll: true }); }
    }
    if (action === 'library') { close(); window.BookLibrary.open(); }
    if (action === 'text') { close(); window.LibbyApp.openReader(); }
    if (action === 'play' || action === 'retry') {
      if (state.playing || state.paused) voice.togglePlayPause();
      else if (selected) start(selected, saved.chapterId === selected ? saved.part : 0, saved.chapterId === selected ? saved.time : 0);
    }
    if (action === 'back' || action === 'forward') voice.seek(state.time + (action === 'back' ? -15 : 15));
    if ((action === 'previous' || action === 'next') && selected) {
      const ch = voice.chapters.find(c => c.id === selected);
      start(selected, Math.max(0, Math.min(ch.parts - 1, (state.part || 0) + (action === 'previous' ? -1 : 1))));
    }
    if (action === 'bookmark' && state.chapterId) { marks.push({ chapterId: state.chapterId, part: state.part, time: state.time }); write('bookmarks', marks); renderMarks(); }
    if (action === 'refresh-quota') { voice.refreshStatus().then(renderQuota); }
    if (action === 'settings' || action === 'prepare') voice.openDock(action === 'settings' ? 'settings' : 'read');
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
    if (event.key === 'Escape') close();
  });
  window.addEventListener('pagehide', () => { if (voice && !screen.hidden) persist(); });
  document.addEventListener('visibilitychange', () => { if (voice && !screen.hidden) persist(); });
  window.AudioEdition = { open, close, chapterEnded() { if (endOfChapter) { endOfChapter = false; $('sleep').value = '0'; return true; } return false; } };
  function initialize() {
    voice = window.ReaderVoice; book = window.BookLibrary.activeBook;
    document.querySelectorAll('audio').forEach(audio => audio.addEventListener('timeupdate', checkSleep));
    saved = read('progress', {});
    if (saved.chapterId) saved.chapterId = voice.resolveChapterId(saved.chapterId);
    marks = read('bookmarks', []); if (!Array.isArray(marks)) marks = [];
    $('rate').value = String(read('rate', '1')); if (!$('rate').value) $('rate').value = '1';
    $('title').textContent = book.title; $('author').textContent = book.author;
    screen.querySelector('.ae-cover-title').textContent = book.title; screen.querySelector('.ae-cover-author').textContent = book.author;
    document.getElementById('btn-voice-read')?.addEventListener('click', open);
    const coverButton = document.createElement('button'); coverButton.type = 'button'; coverButton.className = 'library-button detail-audio'; coverButton.textContent = 'الاستماع إلى الكتاب'; coverButton.onclick = open;
    document.querySelector('.cover-btn-row')?.append(coverButton);
    if (new URLSearchParams(location.search).get('edition') === 'audio') open();
  }
  if (window.ReaderVoice) initialize(); else window.addEventListener('reader-voice-ready', initialize, { once: true });
})();
