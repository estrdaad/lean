/* Dual-Mode Voice Reader (Google Cloud Chirp 3 HD) & Book Discussion (Gemini Free Tier)
 * Zero-cost-guaranteed architecture with IndexedDB audio caching, smart chunking,
 * automatic Web Speech API fallback, and seamless Reading <-> Discussion switching.
 */
(async function () {
  'use strict';

  const icon = name => window.ReaderIcons[name];

  const Core = window.ReaderVoiceCore;
  if (!Core) return;

  await window.BookLibrary.ready;
  await window.LibbyApp.ready;

  const app = window.LibbyApp;
  const article = document.getElementById('book-article');
  const columnWindow = document.getElementById('reader-column-window');

  const STORAGE_SETTINGS = 'goog-reader-voice-settings-v2';
  const STORAGE_SETTINGS_V1 = 'goog-reader-voice-settings-v1';
  const STORAGE_QUOTA = 'goog-reader-voice-quota-v1';
  const STORAGE_REFLECTIONS = 'goog-reader-chapter-reflections-v1';
  const DB_NAME = 'goog-reader-tts-cache-v1';
  const DB_STORE = 'audio_clips';
  const MAX_CACHE_ENTRIES = 5000;

  // --- Persistent Settings (kept strictly in local browser storage) ---
  function loadSettings() {
    const defaults = {
      proxyUrl: 'https://goog-voice-bridge.estrdaad-reader.workers.dev', // Live Cloudflare Worker proxy
      googleTtsApiKey: '',                // Optional direct Google Cloud TTS API key (restricted)
      geminiApiKey: '',                   // Optional direct Google AI Studio Free Tier key
      ttsEngine: 'gemini-free',           // Dedicated free-project pool; no paid fallback.
      chirpVoice: Core.CHIRP3_VOICES[0].id,
      wavenetVoice: 'ar-XA-Wavenet-B',
      geminiModel: Core.GEMINI_MODELS[0].id,
      speakingRate: 1.0,
      chirpMonthlyCap: Core.LIMITS.CHIRP3_SAFE_MONTHLY_CAP,
      chirpDailyCap: Core.LIMITS.CHIRP3_SAFE_DAILY_CAP,
      geminiDailyCap: Core.LIMITS.GEMINI_SAFE_DAILY_REQUESTS,
      bypassDailyCap: false,              // Allows exceeding daily cap while preserving monthly $0 cap
      autoTurnPage: true,
      conciseDiscussion: false,           // Expanded in-depth discussion replies by default
      speakDiscussionReplies: true,       // Automatically synthesize & speak discussion replies
      autoChapterReflection: false,        // Automatically generate & speak clarification/critique/book link after each chapter
      chapterReflectionMode: 'all',       // 'all' | 'explain' | 'critique' | 'connect'
      autoNextChapter: true               // Continue smoothly to next chapter after chapter commentary
    };
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_SETTINGS) || 'null');
      if (saved) return { ...defaults, ...saved };
      // Migrate credentials/voice from v1 while adopting new v2 discussion & auto-speak defaults
      const v1 = JSON.parse(localStorage.getItem(STORAGE_SETTINGS_V1) || 'null');
      if (v1) {
        return {
          ...defaults,
          proxyUrl: v1.proxyUrl || defaults.proxyUrl,
          googleTtsApiKey: v1.googleTtsApiKey || '',
          geminiApiKey: v1.geminiApiKey || '',
          chirpVoice: v1.chirpVoice || defaults.chirpVoice,
          speakingRate: v1.speakingRate || defaults.speakingRate
        };
      }
      return defaults;
    } catch {
      return defaults;
    }
  }

  function saveSettings(next) {
    settings = { ...settings, ...next };
    try {
      localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(settings));
    } catch (e) {
      console.warn('Could not save voice settings', e);
    }
    rebuildTracker();
    renderQuotaUI();
  }

  let settings = loadSettings();
  let tracker = null;

  function loadQuotaState() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_QUOTA) || '{}');
    } catch {
      return {};
    }
  }

  function persistQuota(snapshot) {
    try {
      localStorage.setItem(STORAGE_QUOTA, JSON.stringify(snapshot));
    } catch {}
  }

  function rebuildTracker() {
    tracker = Core.createQuotaTracker(loadQuotaState(), {
      chirpMonthlyCap: settings.chirpMonthlyCap,
      chirpDailyCap: settings.chirpDailyCap,
      geminiDailyCap: settings.geminiDailyCap
    });
  }
  rebuildTracker();

  // --- IndexedDB Audio Cache (saves 100% quota on repeated passages) ---
  let dbPromise = null;
  let audioStorageAvailable = true;
  function openCacheDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!('indexedDB' in window)) { audioStorageAvailable = false; return resolve(null); }
      let settled = false;
      const finish = db => { if (settled) { db?.close(); return; } settled = true; clearTimeout(timer); if (!db) audioStorageAvailable = false; resolve(db); };
      const timer = setTimeout(() => finish(null), 5000);
      let req;
      try { req = indexedDB.open(DB_NAME, 1); } catch { finish(null); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          const store = db.createObjectStore(DB_STORE, { keyPath: 'key' });
          store.createIndex('touchedAt', 'touchedAt');
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = req.onblocked = () => finish(null);
    });
    return dbPromise;
  }

  async function cacheGetAudio(key) {
    const db = await openCacheDB();
    if (!db) return null;
    const rec = await new Promise((resolve) => {
      try {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.onabort = tx.onerror = () => resolve(null);
        const store = tx.objectStore(DB_STORE);
        const req = store.get(key);
        req.onsuccess = () => {
          const r = req.result;
          if (r && r.bytes) {
            r.touchedAt = Date.now();
            try { store.put(r); } catch {}
            resolve(r);
          } else {
            // Discard legacy iOS Blob records that can throw NotFoundError on Safari
            if (r) { try { store.delete(key); } catch {} }
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (!rec || !rec.bytes) return null;
    return new Blob([rec.bytes], { type: rec.mime || 'audio/wav' });
  }

  async function cachePutAudio(key, blob) {
    const db = await openCacheDB();
    if (!db || !blob) return false;
    let bytes;
    try {
      bytes = new Uint8Array(await blob.arrayBuffer());
    } catch {
      return false;
    }
    const mime = blob.type || 'audio/wav';
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(DB_STORE, 'readwrite');
        const store = tx.objectStore(DB_STORE);
        store.put({ key, bytes, mime, touchedAt: Date.now() });
        const countReq = store.count();
        countReq.onsuccess = () => {
          if (countReq.result > MAX_CACHE_ENTRIES) {
            const idx = store.index('touchedAt');
            const cur = idx.openCursor();
            let toDelete = countReq.result - MAX_CACHE_ENTRIES;
            cur.onsuccess = () => {
              const c = cur.result;
              if (c && toDelete > 0) {
                c.delete();
                toDelete--;
                c.continue();
              }
            };
          }
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => { audioStorageAvailable = false; resolve(false); };
        tx.onabort = () => { audioStorageAvailable = false; resolve(false); };
      } catch {
        audioStorageAvailable = false; resolve(false);
      }
    });
  }

  async function cacheClearAll() {
    const db = await openCacheDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function cacheGetAllKeys() {
    const db = await openCacheDB();
    if (!db) return new Set();
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).getAllKeys();
        req.onsuccess = () => resolve(new Set(req.result || []));
        req.onerror = () => resolve(new Set());
      } catch {
        resolve(new Set());
      }
    });
  }

  // --- Persistent Post-Chapter Reflections (Clarification / Critique / Book Connection) ---
  function loadReflectionsStore() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_REFLECTIONS) || '{}');
    } catch {
      return {};
    }
  }

  function reflectionStorageKey(bookId, chapterId, mode) {
    return `${bookId || 'book'}::${chapterId || 'ch'}::${mode || 'all'}`;
  }

  function getSavedReflection(bookId, chapterId, mode) {
    const store = loadReflectionsStore();
    return store[reflectionStorageKey(bookId, chapterId, mode)] || null;
  }

  function saveReflection(bookId, chapterId, mode, text) {
    const store = loadReflectionsStore();
    store[reflectionStorageKey(bookId, chapterId, mode)] = {
      text,
      mode,
      updatedAt: Date.now()
    };
    try {
      localStorage.setItem(STORAGE_REFLECTIONS, JSON.stringify(store));
    } catch {}
  }

  let cachedLibraryBooks = null;
  async function getLibraryBookTitles() {
    if (cachedLibraryBooks) return cachedLibraryBooks;
    try {
      const res = await fetch('books/catalog.json', { cache: 'force-cache' });
      if (res.ok) {
        const list = await res.json();
        cachedLibraryBooks = Array.isArray(list) ? list.map(b => b.title).filter(Boolean) : [];
        return cachedLibraryBooks;
      }
    } catch {}
    cachedLibraryBooks = [];
    return cachedLibraryBooks;
  }

  // --- Extract Clean Visible Page Text (skips footnotes & page anchors) ---
  function extractCleanBlockText(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.footnote-link, .source-page-anchor, sup, script, style').forEach(n => n.remove());
    return clone.textContent || '';
  }

  function getVisiblePageParagraphs() {
    const blocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
    if (!blocks.length) return [];
    const viewport = columnWindow ? columnWindow.getBoundingClientRect() : null;
    const visible = [];
    blocks.forEach((el, idx) => {
      const text = extractCleanBlockText(el).trim();
      if (!text) return;
      if (viewport && viewport.width > 0) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()];
        const inView = rects.some(r => {
          const overlapX = Math.min(r.right, viewport.right - 6) - Math.max(r.left, viewport.left + 6);
          const overlapY = Math.min(r.bottom, viewport.bottom - 4) - Math.max(r.top, viewport.top + 4);
          return overlapX > 12 && overlapY > 4;
        });
        if (!inView) return;
      }
      visible.push({ blockIndex: idx, text });
    });

    if (visible.length) return visible;
    // Fallback to readingLocation block if viewport rects are unavailable
    const loc = app.state.readingLocation;
    const startIdx = loc && Number.isInteger(loc.block) ? loc.block : 0;
    return blocks.slice(startIdx, startIdx + 4).map((el, i) => ({
      blockIndex: startIdx + i,
      text: extractCleanBlockText(el).trim()
    })).filter(x => x.text);
  }

  function getCurrentExcerptForDiscussion() {
    const selection = window.getSelection();
    if (selection && article.contains(selection.anchorNode) && article.contains(selection.focusNode)) {
      const selected = selection.toString().trim();
      if (selected.length >= 12) return selected.slice(0, Core.LIMITS.GEMINI_MAX_CONTEXT_CHARS);
    }
    const allBlocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
    const paragraphs = getVisiblePageParagraphs();
    if (!paragraphs.length) return '';
    // Include up to 2 preceding paragraphs for stronger narrative continuity
    const firstIdx = paragraphs[0].blockIndex;
    const leadIn = [];
    for (let i = Math.max(0, firstIdx - 2); i < firstIdx; i++) {
      const t = extractCleanBlockText(allBlocks[i]).trim();
      if (t) leadIn.push(t);
    }
    const combined = [...leadIn, ...paragraphs.map(p => p.text)].join('\n');
    return combined.slice(0, Core.LIMITS.GEMINI_MAX_CONTEXT_CHARS);
  }

  async function fetchVoice(url, options = {}, timeoutMs = 45000) {
    const controller = new AbortController();
    const parent = options.signal;
    let timedOut = false;
    const abort = () => controller.abort();
    if (parent?.aborted) throw new DOMException('Cancelled', 'AbortError');
    parent?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const bytes = await response.arrayBuffer();
      return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      if (timedOut) { const timeoutError = new Error('تأخر رد خادم الصوت. اضغط تشغيل لإعادة المحاولة؛ المقاطع المحفوظة لن تُحوّل مجددًا.'); timeoutError.code = 'TIMEOUT'; throw timeoutError; }
      throw error;
    } finally { clearTimeout(timeout); parent?.removeEventListener('abort', abort); }
  }

  // --- Live Cloudflare KV Status Sync ---
  let remoteStatus = null, remoteStatusAt = 0, remoteStatusPending = null, remoteStatusError = false;
  async function refreshRemoteStatus(force = false) {
    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    if (!proxyBase) return;
    if (remoteStatusPending) return remoteStatusPending;
    if (!force && remoteStatusAt && Date.now() - remoteStatusAt < 15000) return;
    remoteStatusPending = (async () => {
      try {
        const res = await fetchVoice(`${proxyBase}/status`, { cache: 'no-store' }, 10000);
        if (!res.ok) throw new Error('Status unavailable');
        const next = await res.json();
        if (!next.usage) throw new Error('Missing usage');
        remoteStatus = next; remoteStatusAt = Date.now(); remoteStatusError = false;
        renderQuotaUI();
      } catch { remoteStatusError = true; }
      finally { remoteStatusPending = null; }
    })();
    return remoteStatusPending;
  }

  // --- Audio Synthesis Backends (Chirp 3 HD + Free Browser Fallback) ---
  let sharedAudio = document.createElement('audio');
  sharedAudio.preload = 'auto';
  sharedAudio.setAttribute('playsinline', '');
  sharedAudio.hidden = true;
  document.body.appendChild(sharedAudio);

  let activeAudio = null;
  let activeAudioUrl = null;
  let activeAbort = null;
  let playbackGeneration = 0;
  let cancelActivePlayback = null;
  let pendingPlaybackOffset = 0;
  let playbackPhase = 'idle';
  let audioDelivery = 'idle';
  const PREFETCH_AHEAD = 3;
  const prefetchGate = Core.createPrefetchGate({
    requiredConsecutive: 3,
    windowMs: 10 * 60 * 1000
  });
  let prefetchAbort = null;
  let prefetchChain = Promise.resolve();
  let prefetchMap = new Map(); // prefetchKey -> Promise<{ blob, source, engine } | null>

  function makePrefetchKey(text, voiceOpts = {}) {
    return Core.makeAudioCacheKey(settings.ttsEngine || 'auto', voiceOpts.voice || settings.chirpVoice, settings.speakingRate, text);
  }

  async function normalizeAudioBlob(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const isRiff = bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
    const isMp3 = bytes.length >= 3 && ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
    const type = isRiff ? 'audio/wav' : (isMp3 ? 'audio/mpeg' : (blob.type || 'audio/wav'));
    return { blob: new Blob([bytes], { type }), buffer: buf };
  }

  function playbackAbort() { return new DOMException('Playback replaced', 'AbortError'); }

  async function playBlobReliably(rawBlob, generation = playbackGeneration) {
    const { blob } = await normalizeAudioBlob(rawBlob);
    if (generation !== playbackGeneration) throw playbackAbort();
    if (activeAudioUrl) URL.revokeObjectURL(activeAudioUrl);
    activeAudioUrl = URL.createObjectURL(blob);
    const audio = sharedAudio;
    activeAudio = audio;
    audio.muted = false;
    audio.loop = false;
    audio.src = activeAudioUrl;
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        if (cancelActivePlayback === cancel) cancelActivePlayback = null;
        audio.onended = audio.onerror = audio.onloadedmetadata = null;
        error ? reject(error) : resolve();
      };
      const cancel = () => finish(playbackAbort());
      cancelActivePlayback = cancel;
      audio.onloadedmetadata = () => {
        if (generation !== playbackGeneration) return;
        if (Number.isFinite(audio.duration) && pendingPlaybackOffset > 0) {
          try { audio.currentTime = Math.min(pendingPlaybackOffset, audio.duration); } catch {}
        }
        pendingPlaybackOffset = 0;
      };
      audio.onended = () => finish();
      audio.onerror = () => finish(new Error('تعذر تشغيل المقطع الصوتي. اضغط تشغيل لإعادة المحاولة.'));
      try {
        Promise.resolve(audio.play()).then(() => {
          if (generation !== playbackGeneration) return;
          if (playback.isPlaying) playbackPhase = 'playing'; updateMediaSession(playback.isPlaying);
        }).catch(error => {
          if (generation !== playbackGeneration) return finish(playbackAbort());
          if (error.name === 'NotAllowedError') {
            pauseReading(); playbackPhase = 'error';
            setReadStatus('لم يسمح Safari بتشغيل الصوت. اضغط تشغيل للمتابعة.');
          } else finish(error);
        });
      } catch (error) { finish(error); }
    });
  }

  // Calls, route changes and Safari interruptions can pause the element externally.
  sharedAudio.addEventListener('pause', () => {
    if (activeAudio === sharedAudio && playback.isPlaying && !sharedAudio.ended && playbackPhase === 'playing') {
      pauseReading();
      setReadStatus('توقف الصوت مؤقتًا. اضغط تشغيل للمتابعة من موضعك.');
    }
  });

  function updateMediaSession(isPlayingNow) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    try {
      const book = window.BookLibrary.activeBook || {};
      navigator.mediaSession.metadata = new MediaMetadata({
        title: playback.chapterTitle || app.state.currentChapterTitle || book.title || 'مكتبة القراءة',
        artist: book.author || 'القارئ الصوتي',
        album: book.title || ''
      });
      navigator.mediaSession.playbackState = isPlayingNow ? 'playing' : 'paused';
    } catch {}
  }

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('play', () => { if (!playback.isPlaying) togglePlayPause(); });
      navigator.mediaSession.setActionHandler('pause', () => { if (playback.isPlaying) pauseReading(); });
      navigator.mediaSession.setActionHandler('seekbackward', event => { if (activeAudio) activeAudio.currentTime = Math.max(0, activeAudio.currentTime - (event.seekOffset || 15)); });
      navigator.mediaSession.setActionHandler('seekforward', event => { if (activeAudio && Number.isFinite(activeAudio.duration)) activeAudio.currentTime = Math.min(activeAudio.duration, activeAudio.currentTime + (event.seekOffset || 15)); });
      navigator.mediaSession.setActionHandler('stop', () => stopReading(false));
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (!playback.chunks.length) return;
        playback.chunkIndex = Math.min(playback.chunks.length - 1, playback.chunkIndex + 1);
        prefetchGate.reset();
        stopAudioHardware();
        playback.isPlaying = true;
        playback.isPaused = false;
        playCurrentChunk();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (!playback.chunks.length) return;
        playback.chunkIndex = Math.max(0, playback.chunkIndex - 1);
        prefetchGate.reset();
        stopAudioHardware();
        playback.isPlaying = true;
        playback.isPaused = false;
        playCurrentChunk();
      });
    } catch {}
  }

  function base64ToAudioBlob(base64, mime = 'audio/mpeg') {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function formatTtsError(defaultEngineLabel, status, errText, headerEngine) {
    let parsed = null;
    try { parsed = JSON.parse(errText); } catch {}
    const isGemini = headerEngine === 'gemini-tts'
      || parsed?.engine === 'gemini-tts'
      || /Gemini TTS/i.test(parsed?.error || errText || '');
    const engineLabel = isGemini ? 'Gemini TTS' : defaultEngineLabel;

    let msg;
    if (status === 429 && /daily/i.test(parsed?.error || '')) {
      msg = `بلغت حد التحويل اليومي لـ ${engineLabel}. راجع موعد التجدد في الرصيد؛ المقاطع المحفوظة تبقى متاحة.`;
    } else if (status === 429 && /monthly/i.test(parsed?.error || '')) {
      msg = `بلغت حد التحويل الشهري لـ ${engineLabel}. راجع موعد التجدد في الرصيد؛ المقاطع المحفوظة تبقى متاحة.`;
    } else if (status === 429 && isGemini) {
      const rejections=parsed?.diagnostics?.rejections||[],zero=rejections.some(r=>r.violations?.some(v=>v.limit===0));
      const daily=rejections.flatMap(r=>r.violations||[]).find(v=>/PerDay|daily/i.test(v.quotaId||''));
      msg = daily?`رفض Google الطلب بسبب حد النموذج اليومي${Number.isFinite(daily.limit)?` (${daily.limit} طلبات لكل مشروع)`:''}. جُرّب ${rejections.length} مشروعًا؛ انتظر تجدد حصة Google. المقاطع المحفوظة متاحة.`:zero?'رفض Google التوليد لأن الحصة المسموح بها لهذا النموذج تساوي صفرًا (429)، حتى لو لم يُستهلك رصيد.':`رفض Google الطلب (429)${rejections.length?` بعد تجربة ${rejections.length} مشروعًا`:''}. التبديل يحدث عند رفض المزوّد فقط؛ عداد التطبيق يسجل المحاولات ولا يمثل رصيد Google.`;
    } else if (status === 429) {
      msg = `تم بلوغ حد الاستخدام الآمن لـ ${engineLabel} (429).`;
    } else {
      const detail = parsed?.detail || parsed?.error || errText.slice(0, 140);
      msg = `خطأ ${engineLabel} (${status}): ${detail}`;
    }
    const err = new Error(msg);
    err.status = status;
    err.code = status === 429 ? 'QUOTA_GUARD' : 'API_ERROR';
    err.alreadyTriedGemini = isGemini;
    err.limitScope = /monthly/i.test(parsed?.error || '') ? 'monthly' : /daily/i.test(parsed?.error || '') ? 'daily' : null;
    return err;
  }

  async function concatAudioBlobs(blobs) {
    if (!blobs || !blobs.length) return new Blob([], { type: 'audio/mpeg' });
    if (blobs.length === 1) return blobs[0];
    const buffers = await Promise.all(blobs.map(b => b.arrayBuffer()));
    const wavFlags=buffers.map(buffer=>{const bytes=new Uint8Array(buffer);return bytes.length>=12&&bytes[0]===82&&bytes[1]===73&&bytes[2]===70&&bytes[3]===70;});
    if(wavFlags.some(Boolean)&&!wavFlags.every(Boolean)){
      const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;
      if(!Offline)throw Error('يتطلب جمع الصوت المحفوظ من أكثر من محرك متصفحًا يدعم معالجة الصوت.');
      const decoded=await Promise.all(buffers.map(buffer=>new Offline(1,1,24000).decodeAudioData(buffer.slice(0))));
      const length=decoded.reduce((sum,audio)=>sum+audio.length,0),out=new ArrayBuffer(44+length*2),view=new DataView(out);
      for(const [offset,tag] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']])for(let i=0;i<tag.length;i++)view.setUint8(offset+i,tag.charCodeAt(i));
      view.setUint32(4,out.byteLength-8,true);view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,24000,true);view.setUint32(28,48000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);view.setUint32(40,length*2,true);
      let offset=44;
      for(const audio of decoded){const channels=Array.from({length:audio.numberOfChannels},(_,i)=>audio.getChannelData(i));for(let i=0;i<audio.length;i++){const sample=Math.max(-1,Math.min(1,channels.reduce((sum,channel)=>sum+channel[i],0)/channels.length));view.setInt16(offset,sample<0?sample*32768:sample*32767,true);offset+=2;}}
      return new Blob([out],{type:'audio/wav'});
    }
    const first = new Uint8Array(buffers[0]);
    const isWav = first.length >= 12 && first[0] === 0x52 && first[1] === 0x49 && first[2] === 0x46 && first[3] === 0x46;
    if (isWav) {
      const findDataChunk = (bytes) => {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 12;
        while (offset + 8 <= bytes.length) {
          const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
          const size = view.getUint32(offset + 4, true);
          if (id === 'data') {
            return { headerEnd: offset + 8, dataStart: offset + 8, dataEnd: Math.min(bytes.length, offset + 8 + size) };
          }
          offset += 8 + size + (size % 2);
        }
        return { headerEnd: 44, dataStart: Math.min(44, bytes.length), dataEnd: bytes.length };
      };
      const chunks = buffers.map(buf => {
        const bytes = new Uint8Array(buf);
        const info = findDataChunk(bytes);
        return { bytes, info, pcm: bytes.subarray(info.dataStart, info.dataEnd) };
      });
      const headerLen = chunks[0].info.headerEnd;
      const totalPcm = chunks.reduce((sum, c) => sum + c.pcm.length, 0);
      const out = new Uint8Array(headerLen + totalPcm);
      out.set(chunks[0].bytes.subarray(0, headerLen), 0);
      const outView = new DataView(out.buffer);
      outView.setUint32(4, out.length - 8, true);
      outView.setUint32(headerLen - 4, totalPcm, true);
      let cursor = headerLen;
      for (const c of chunks) {
        out.set(c.pcm, cursor);
        cursor += c.pcm.length;
      }
      return new Blob([out], { type: 'audio/wav' });
    }
    // MP3 frame concatenation (strip leading ID3v2 header from subsequent segments)
    const parts = buffers.map((buf, idx) => {
      const bytes = new Uint8Array(buf);
      if (idx > 0 && bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
        const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
        return bytes.subarray(Math.min(bytes.length, 10 + tagSize));
      }
      return bytes;
    });
    return new Blob(parts, { type: 'audio/mpeg' });
  }

  function applyChapterReader(chapter) {
    const reader = chapter?.reader;
    if (!reader) return null;
    if (settings.chirpVoice !== reader.id || settings.wavenetVoice !== reader.wavenetId) {
      saveSettings({ chirpVoice: reader.id, wavenetVoice: reader.wavenetId });
      const voiceSel = document.querySelector('#vai-set-voice');
      if (voiceSel) voiceSel.value = reader.id;
      const waveSel = document.querySelector('#vai-set-wavenet-voice');
      if (waveSel) waveSel.value = reader.wavenetId;
    }
    return reader;
  }

  async function synthesizeChirp3(text, signal, opts = {}) {
    const isWaveNet = opts.engine === 'wavenet';
    const engine = isWaveNet ? 'wavenet' : 'chirp3';
    const voice = isWaveNet ? (opts.wavenetVoice || settings.wavenetVoice || 'ar-XA-Wavenet-B') : (opts.voice || settings.chirpVoice || Core.CHIRP3_VOICES[0].id);
    const rate = Number(settings.speakingRate) || 1.0;
    const cacheKey = Core.makeAudioCacheKey(isWaveNet ? 'wavenet-v1' : 'chirp3-v3', voice, rate, text);

    const cached = await cacheGetAudio(cacheKey);
    if (cached) {
      persistQuota(tracker.recordChirpCacheHit(text.length));
      renderQuotaUI();
      return { blob: cached, source: 'cache', engine };
    }

    const bypassDaily = true; // Audio has no application daily limit; monthly guard remains.
    // The Worker reserves the shared account budgets atomically. A device's local
    // history must not block another configured account with available capacity.

    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (settings.googleTtsApiKey || '').trim();
    if (!proxyBase) throw new Error('يلزم الوسيط لحماية الحصة الشهرية ومنع تجاوزها.');
    if (!proxyBase && !apiKey) {
      const err = new Error('لم يتم إدخال مفتاح Google Cloud TTS أو رابط الوسيط بعد.');
      err.code = 'NO_CREDENTIALS';
      throw err;
    }

    let response;
    if (proxyBase) {
      response = await fetchVoice(`${proxyBase}/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice, engine, speakingRate: rate, bypassDailyCap: bypassDaily, cacheOnly: opts.cacheOnly === true }),
        signal
      });
    } else {
      response = await fetchVoice(
        `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            input: { text },
            voice: { languageCode: 'ar-XA', name: voice },
            audioConfig: { audioEncoding: 'MP3', speakingRate: rate }
          }),
          signal
        }
      );
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw formatTtsError(isWaveNet ? 'WaveNet' : 'Chirp 3 HD', response.status, errText, response.headers.get('x-tts-engine'));
    }

    const contentType = response.headers.get('content-type') || '';
    let blob;
    if (contentType.includes('audio/')) {
      blob = await response.blob();
    } else {
      const data = await response.json();
      if (!data.audioContent) throw new Error('لم يرجع صوت من Google TTS.');
      blob = base64ToAudioBlob(data.audioContent, 'audio/mpeg');
    }

    const servedEngine = response.headers.get('x-tts-engine') || engine;
    const cacheHeader = (response.headers.get('x-cache') || '').toUpperCase();
    const fromCloudCache = cacheHeader.startsWith('HIT');
    if (servedEngine === 'chirp3') {
      if (fromCloudCache) {
        persistQuota(tracker.recordChirpCacheHit(text.length));
      } else {
        persistQuota(tracker.recordChirpSpend(text.length));
      }
      renderQuotaUI();
    }
    if (await cachePutAudio(cacheKey, blob)) cachedAudioKeys.add(cacheKey);
    window.dispatchEvent(new Event('reader-audio-available'));
    return { blob, source: fromCloudCache ? 'cloud-cache' : (!proxyBase || cacheHeader.startsWith('MISS')) ? 'network' : 'unknown', engine: servedEngine };
  }

  async function synthesizeGeminiTts(text, signal, opts = {}) {
    const freeTierOnly = opts.freeTierOnly === true || settings.ttsEngine === 'gemini-free';
    const voice = (opts.voice || settings.chirpVoice || Core.CHIRP3_VOICES[0].id).replace(/^ar-XA-Chirp3-HD-/, '');
    const cacheKey = Core.makeAudioCacheKey('gemini-tts-v3', voice, 1.0, text);

    const cached = await cacheGetAudio(cacheKey);
    if (cached) {
      persistQuota(tracker.recordChirpCacheHit(text.length));
      renderQuotaUI();
      return { blob: cached, source: 'cache', engine: 'gemini-tts' };
    }

    const bypassDaily = true; // Audio has no application daily limit; monthly guard remains.
    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (settings.geminiApiKey || '').trim();
    if(opts.cacheOnly && !proxyBase)throw Object.assign(new Error('الصوت غير محفوظ'),{status:404});
    if (freeTierOnly && !proxyBase) throw new Error('يلزم وسيط الصوت لاستخدام مشاريع Gemini المجانية؛ لا يُستخدم مفتاح المناقشة بديلًا.');
    if (!proxyBase && !apiKey) {
      const err = new Error('لم يتم إعداد مفتاح Gemini أو الوسيط السحابي.');
      err.code = 'NO_CREDENTIALS';
      throw err;
    }

    let response;
    if (proxyBase) {
      response = await fetchVoice(`${proxyBase}/tts-gemini`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice, bypassDailyCap: bypassDaily, freeTierOnly, cacheOnly: opts.cacheOnly === true }),
        signal
      });
    } else {
      response = await fetchVoice(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
            }
          }),
          signal
        }
      );
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw formatTtsError('Gemini TTS', response.status, errText, 'gemini-tts');
    }

    const contentType = response.headers.get('content-type') || '';
    let blob;
    if (contentType.includes('audio/')) {
      blob = await response.blob();
    } else {
      const data = await response.json();
      const inline = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      if (!inline?.data) throw new Error('لم يرجع صوت من Gemini TTS.');
      blob = base64ToAudioBlob(inline.data, inline.mimeType || 'audio/wav');
    }

    const cacheHeader = (response.headers.get('x-cache') || '').toUpperCase();
    const fromCloudCache = cacheHeader.startsWith('HIT');
    if (fromCloudCache) {
      persistQuota(tracker.recordChirpCacheHit(text.length));
      renderQuotaUI();
    }
    if (await cachePutAudio(cacheKey, blob)) cachedAudioKeys.add(cacheKey);
    window.dispatchEvent(new Event('reader-audio-available'));
    return { blob, source: fromCloudCache ? 'cloud-cache' : (!proxyBase || cacheHeader.startsWith('MISS')) ? 'network' : 'unknown', engine: 'gemini-tts' };
  }

  async function synthesizeSelectedEngine(text, signal, opts = {}) {
    const mode = opts.forceEngine || settings.ttsEngine || 'auto';
    if (mode === 'gemini-free') return synthesizeGeminiTts(text, signal, { ...opts, freeTierOnly: true });
    if (mode === 'gemini-tts') return synthesizeGeminiTts(text, signal, opts);
    if (mode === 'gemini-then-chirp3') {
      try {
        return await synthesizeGeminiTts(text, signal, opts);
      } catch (err) {
        if (err.name === 'AbortError' || err.code === 'TIMEOUT') throw err;
        return synthesizeChirp3(text, signal, opts);
      }
    }
    if (mode === 'chirp3') return synthesizeChirp3(text, signal, opts);
    if (mode === 'wavenet') return synthesizeChirp3(text, signal, { ...opts, engine: 'wavenet' });
    try {
      return await synthesizeChirp3(text, signal, opts);
    } catch (err) {
      if (err.name === 'AbortError' || err.alreadyTriedGemini || err.code === 'TIMEOUT') throw err;
      return synthesizeChirp3(text, signal, { ...opts, engine: 'wavenet' });
    }
  }

  function archiveVoiceCandidates(opts={}) {
    const voice=opts.voice||settings.chirpVoice||Core.CHIRP3_VOICES[0].id;
    const readers=[Core.CHIRP3_VOICES.find(reader=>reader.id===voice)||{id:voice,wavenetId:opts.wavenetVoice||settings.wavenetVoice},...Core.CHIRP3_VOICES.filter(reader=>reader.id!==voice)];
    return readers.map(reader=>({voice:reader.id,wavenetVoice:reader.wavenetId||'ar-XA-Wavenet-B'}));
  }
  async function findArchivedCandidates(text,signal,opts={}) {
    const candidates=archiveVoiceCandidates(opts),rate=Number(settings.speakingRate)||1;
    const local=candidates.filter(candidate=>cachedAudioKeys.has(Core.makeAudioCacheKey('gemini-tts-v3',candidate.voice.replace(/^ar-XA-Chirp3-HD-/,''),1,text))||cachedAudioKeys.has(Core.makeAudioCacheKey('chirp3-v3',candidate.voice,rate,text))||cachedAudioKeys.has(Core.makeAudioCacheKey('wavenet-v1',candidate.wavenetVoice,rate,text)));
    if(local.length)return local;
    const proxy=(settings.proxyUrl||'').trim().replace(/\/+$/,'');
    if(!proxy)return [];
    const sha=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),value=>value.toString(16).padStart(2,'0')).join('');
    const hashes=await Promise.all(candidates.map(async candidate=>({chirp:await sha(`${candidate.voice}|${rate.toFixed(2)}|${text.trim()}`),gemini:await sha(`gemini-tts-v3|${candidate.voice.replace(/^ar-XA-Chirp3-HD-/,'')}|${text.trim()}`),wavenet:await sha(`${candidate.wavenetVoice}|${rate.toFixed(2)}|${text.trim()}`)})));
    const response=await fetch(`${proxy}/audio-cache-status`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({hashes}),signal});
    if(!response.ok)throw Object.assign(Error('تعذر فحص التخزين؛ لم يُطلب تحويل جديد.'),{status:503});
    const data=await response.json();
    if(!data.available||!Array.isArray(data.cached)||data.cached.length!==hashes.length||data.cached.some(found=>typeof found!=='boolean'))throw Object.assign(Error('تعذر فحص التخزين؛ لم يُطلب تحويل جديد.'),{status:503});
    return candidates.filter((_,index)=>data.cached[index]);
  }
  async function recoverArchivedSlice(text,signal,opts={}) {
    const found=await findArchivedCandidates(text,signal,opts);
    // Also read the primary voice directly to recover legacy Drive-only audio.
    const candidates=found.length?found:[archiveVoiceCandidates(opts)[0]];
    for(const candidate of candidates){
      for(const engine of ['gemini-free','chirp3','wavenet']){
        try{return {...await synthesizeSelectedEngine(text,signal,{...opts,...candidate,forceEngine:engine,freeTierOnly:true,cacheOnly:true}),voice:candidate.voice};}
        catch(error){if(error.status!==404)throw error;}
      }
    }
    if(found.length)throw Object.assign(Error('الصوت موجود في التخزين، لكن تعذر تنزيله؛ لم يُطلب تحويل جديد.'),{status:503});
    return null;
  }

  /**
   * Synthesizes a 2–5 minute audio clip seamlessly. If the clip exceeds the single-request
   * API limit (~2,100 chars), splits along paragraph/sentence boundaries, synthesizes each
   * slice with the same engine & voice, and stitches them into one continuous audio blob.
   */
  async function synthesizeClip(text, signal, opts = {}) {
    if (opts.forceEngine === 'gemini-free' || settings.ttsEngine === 'gemini-free') {
      opts = { ...opts, freeTierOnly: true };
    }
    const slices = Core.splitForSingleTtsRequest(text, Core.LIMITS.TTS_SINGLE_REQUEST_MAX_CHARS);
    const results = [];
    for (const text of slices) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const saved=await recoverArchivedSlice(text,signal,opts);
      if(!saved&&opts.cacheOnly)throw Object.assign(Error('الصوت غير محفوظ'),{status:404});
      results.push(saved||await synthesizeSelectedEngine(text,signal,opts));
    }
    const blob = await concatAudioBlobs(results.map(r => r.blob));
    const hasNetwork = results.some(r => r.source === 'network');
    const hasCloud = results.some(r => r.source === 'cloud-cache');
    const source = hasNetwork ? 'network' : hasCloud ? 'cloud-cache' : results[0].source;
    return { blob, source, engine: results[0].engine };
  }

  // --- Chapter-Based Audio Structure, Local Readiness & Batch Conversion ---
  let cachedAudioKeys = new Set();
  const localReadiness=new WeakMap();
  let bookStructure = null;
  let rawAudioChapters = [];
  let preservedChapterIds = null;
  let cachePlanSignature = '';
  let bookStructureSignature = '';
  let expandedChapterId = null;
  const chapterReflectionModes = new Map(); // chapterId -> 'all' | 'explain' | 'critique' | 'connect'
  const chapterReflectionBusy = new Set();

  function getActiveChunkOptions() {
    return {
      useWordUnits: true,
      minWords: Core.LIMITS.AUDIO_CLIP_MIN_WORDS,
      targetWords: Core.LIMITS.AUDIO_CLIP_TARGET_WORDS,
      maxWords: Core.LIMITS.AUDIO_CLIP_MAX_WORDS,
      respectParagraphBoundary: true
    };
  }

  function isPartCachedLocally(part, chapterReader = null) {
    if (!part || !part.text) return false;
    if(!cachedAudioKeys.size)return false;
    const voice=chapterReader?.id||settings.chirpVoice,rate=Number(settings.speakingRate)||1;
    const previous=localReadiness.get(part);
    if(previous?.keys===cachedAudioKeys&&previous.size===cachedAudioKeys.size&&previous.voice===voice&&previous.rate===rate)return previous.ready;
    const candidates=archiveVoiceCandidates({voice,wavenetVoice:chapterReader?.wavenetId});
    const ready=Core.splitForSingleTtsRequest(part.text,Core.LIMITS.TTS_SINGLE_REQUEST_MAX_CHARS).every(text=>candidates.some(candidate=>cachedAudioKeys.has(Core.makeAudioCacheKey('gemini-tts-v3',candidate.voice.replace(/^ar-XA-Chirp3-HD-/,''),1,text))||cachedAudioKeys.has(Core.makeAudioCacheKey('chirp3-v3',candidate.voice,rate,text))||cachedAudioKeys.has(Core.makeAudioCacheKey('wavenet-v1',candidate.wavenetVoice,rate,text))));
    localReadiness.set(part,{keys:cachedAudioKeys,size:cachedAudioKeys.size,voice,rate,ready});
    return ready;
  }

  function buildActiveBookChapters(force = false) {
    const book = window.BookLibrary.activeBook || {};
    const chunkOpts = getActiveChunkOptions();
    const sig = `${book.id || ''}|${settings.ttsEngine}|${chunkOpts.minWords}|${chunkOpts.targetWords}|${chunkOpts.maxWords}|${article.childElementCount}`;
    if (!force && bookStructure && bookStructureSignature === sig) {
      return bookStructure;
    }

    const allBlocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
    const toc = Array.isArray(book.toc) ? book.toc : [];
    const anchors = toc
      .map((item, idx) => ({
        id: item.id || `ch-${idx + 1}`,
        title: item.title || `الفصل ${idx + 1}`,
        el: item.id ? document.getElementById(item.id) : null
      }))
      .filter(a => a.el && article.contains(a.el));

    const rawChapters = [];
    if (!anchors.length) {
      const paragraphs = allBlocks
        .map((el, i) => ({ blockIndex: i, text: extractCleanBlockText(el).trim(), isHeading: /^H[1-4]$/.test(el.tagName) }))
        .filter(p => p.text);
      rawChapters.push({ id: 'book-full', title: book.title || 'الكتاب', paragraphs });
    } else {
      const buckets = anchors.map(a => ({ id: a.id, title: a.title, paragraphs: [] }));
      const preamble = [];
      let currentAnchorIdx = -1;

      for (let i = 0; i < allBlocks.length; i++) {
        const el = allBlocks[i];
        while (
          currentAnchorIdx + 1 < anchors.length &&
          (el === anchors[currentAnchorIdx + 1].el ||
            Boolean(anchors[currentAnchorIdx + 1].el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
        ) {
          currentAnchorIdx += 1;
        }
        const text = extractCleanBlockText(el).trim();
        if (!text) continue;
        if (currentAnchorIdx < 0) {
          preamble.push({ blockIndex: i, text, isHeading: /^H[1-4]$/.test(el.tagName) });
        } else {
          buckets[currentAnchorIdx].paragraphs.push({ blockIndex: i, text, isHeading: /^H[1-4]$/.test(el.tagName) });
        }
      }

      if (preamble.length) {
        rawChapters.push({ id: 'book-preamble', title: 'تمهيد الكتاب', paragraphs: preamble });
      }
      for (const b of buckets) {
        if (b.paragraphs.length) rawChapters.push(b);
      }
    }

    const contentChapters = Core.filterFrontMatterChapters ? Core.filterFrontMatterChapters(rawChapters) : rawChapters;
    rawAudioChapters = contentChapters;
    const planSignature = `${sig}|${settings.chirpVoice}|${settings.speakingRate}`;
    if (cachePlanSignature !== planSignature) { preservedChapterIds = null; cachePlanSignature = planSignature; }
    // Keep canonical request boundaries stable across reloads and reader changes.
    bookStructure = Core.buildChapterSegments(contentChapters, { ...chunkOpts, efficientPacking: true, preserveChapterIds: preservedChapterIds || contentChapters.map(ch=>ch.id) });
    bookStructureSignature = sig;
    return bookStructure;
  }

  async function prepareCacheSafePlan() {
    // Saved clips were generated from canonical word units, which may themselves
    // span multiple TTS requests. Repacking them changes the text/cache keys.
    // Preserve their boundaries deterministically instead of probing whole units
    // as though each were a single cached request.
    if(preservedChapterIds===null){preservedChapterIds=rawAudioChapters.map(ch=>ch.id);bookStructure=null;}
  }

  async function refreshCachedKeysAndChapters() {
    cachedAudioKeys = await cacheGetAllKeys();
    buildActiveBookChapters();
    await prepareCacheSafePlan();
    buildActiveBookChapters();
    renderBatchProgressUI();
    renderChaptersList();
  }

  // --- Batch Conversion (Convert Whole Book or Single Chapter at Once) ---
  const batchState = {
    running: false,
    abort: null,
    scope: 'book',
    targetChapterId: null,
    totalParts: 0,
    completedParts: 0,
    newlyConverted: 0,
    currentLabel: ''
  };

  function stopBatchConversion() {
    if (!batchState.running) return;
    batchState.running = false;
    if (batchState.abort) {
      batchState.abort.abort();
      batchState.abort = null;
    }
    setReadStatus('تم إيقاف التحويل مؤقتًا. يمكنك المتابعة لاحقًا من حيث توقفت.');
    renderBatchProgressUI();
    renderChaptersList();
  }

  async function startBatchConversion(scope = 'book', targetChapterId = null) {
    if (batchState.running) {
      stopBatchConversion();
      return;
    }
    const structure = buildActiveBookChapters();
    const targetChapters = scope === 'chapter' && targetChapterId
      ? structure.chapters.filter(c => c.id === targetChapterId)
      : structure.chapters;
    const queue = targetChapters.flatMap(c => c.parts);
    if (!queue.length) {
      setReadStatus('لا توجد فقرات نصية قابلة للتحويل في هذا الكتاب.');
      return;
    }

    cachedAudioKeys = await cacheGetAllKeys();
    batchState.running = true;
    batchState.scope = scope;
    batchState.targetChapterId = targetChapterId;
    batchState.totalParts = queue.length;
    batchState.completedParts = 0;
    batchState.newlyConverted = 0;
    batchState.abort = new AbortController();
    const signal = batchState.abort.signal;

    renderBatchProgressUI();
    renderChaptersList();

    try {
      for (let i = 0; i < queue.length; i++) {
        if (!batchState.running || signal.aborted) break;
        const part = queue[i];
        const partChapter = structure.chapters.find(c => c.id === part.chapterId);
        const partReader = partChapter?.reader || null;
        batchState.currentLabel = `${part.chapterTitle} — الجزء ${part.partNumber} من ${part.partCount}`;

        if (isPartCachedLocally(part, partReader)) {
          batchState.completedParts += 1;
          renderBatchProgressUI();
          continue;
        }

        setReadStatus(`فحص المحفوظ على الخادم أو تحويل المقطع عند الحاجة: ${batchState.currentLabel} (${i + 1} / ${queue.length})`);
        renderBatchProgressUI();

        let attempts = 0;
        let done = false;
        while (!done && batchState.running && !signal.aborted) {
          try {
            const res = await synthesizeClip(part.text, signal, {
              bypassDailyCap: Boolean(settings.bypassDailyCap),
              ...(partReader ? { voice: partReader.id, wavenetVoice: partReader.wavenetId } : {})
            });
            setReadStatus(`${res.source === 'network' ? 'تم توليد صوت جديد' : res.source === 'cloud-cache' ? 'جُلب مقطع محفوظ من الخادم دون تحويل جديد' : 'استُخدم مقطع محفوظ على جهازك'}: ${batchState.currentLabel}`);
            done = true;
            batchState.completedParts += 1;
            if (res.source === 'network') {
              batchState.newlyConverted += 1;
              // Gentle pacing so Google API never throttles batch bursts
              const waitMs = res.engine === 'gemini-tts' ? 2200 : 350;
              await new Promise(r => setTimeout(r, waitMs));
            }
          } catch (err) {
            if (err.name === 'AbortError' || !batchState.running) throw err;
            attempts += 1;
            const isRateLimit = err.code === 'QUOTA_GUARD' || /429/.test(err.message || '');
            if (isRateLimit && !err.limitScope && attempts <= 3) {
              const backoffSec = attempts * 8;
              setReadStatus(`تهدئة مؤقتة (${backoffSec} ثوانٍ) قبل متابعة تحويل: ${batchState.currentLabel}`);
              await new Promise(r => setTimeout(r, backoffSec * 1000));
              continue;
            }
            throw err;
          }
        }
        renderBatchProgressUI();
        renderChaptersList();
      }

      if (batchState.running && !signal.aborted) {
        batchState.running = false;
        batchState.abort = null;
        setReadStatus(
          scope === 'chapter'
            ? 'اكتمل تحويل الفصل صوتيًا بالكامل! اضغط «اقرأ» للاستماع الفوري.'
            : 'اكتمل تحويل الكتاب صوتيًا بالكامل وترتيب جميع الفصول والأجزاء!'
        );
        refreshRemoteStatus();
      }
    } catch (err) {
      batchState.running = false;
      batchState.abort = null;
      if (err?.name !== 'AbortError') {
        setReadStatus(`توقف التحويل عند ${batchState.currentLabel}: ${err.message} — الأجزاء السابقة محفوظة ولن تُعاد.`);
      }
    } finally {
      renderBatchProgressUI();
      renderChaptersList();
    }
  }

  // --- Post-Chapter Reflection (Clarification / Critique / Connection to Another Book) ---
  async function generateChapterReflection(chapter, mode = null, options = {}) {
    if (!chapter) return null;
    const book = window.BookLibrary.activeBook || {};
    const effectiveMode = mode || chapterReflectionModes.get(chapter.id) || settings.chapterReflectionMode || 'all';
    chapterReflectionModes.set(chapter.id, effectiveMode);

    if (!options.forceRefresh) {
      const existing = getSavedReflection(book.id, chapter.id, effectiveMode);
      if (existing?.text) return existing.text;
    }

    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (settings.geminiApiKey || '').trim();
    if (!proxyBase && !apiKey) {
      setReadStatus('أضف مفتاح Gemini أو رابط الوسيط من الإعدادات لتفعيل التوضيح والنقد بعد الفصول.');
      return null;
    }

    const chapterText = chapter.parts.map(p => p.text).join('\n');
    const libraryBooks = await getLibraryBookTitles();
    const payload = Core.buildChapterReflectionPayload({
      bookTitle: book.title || '',
      bookAuthor: book.author || '',
      chapterTitle: chapter.title,
      chapterText,
      mode: effectiveMode,
      libraryBooks
    });

    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(payload)));
    const reflectionKey=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
    if(options.cacheOnly){if(!proxyBase)return null;const r=await fetch(`${proxyBase}/chapter-reflection?key=${reflectionKey}`,{signal:options.signal});if(r.status===404)return null;if(!r.ok)throw Error('تعذر جلب نقاش الفصل');const data=await r.json();const text=data?.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('\n').trim();if(text)saveReflection(book.id,chapter.id,effectiveMode,text);return text||null;}
    chapterReflectionBusy.add(chapter.id);
    renderChaptersList();
    setReadStatus(`جارٍ إعداد التوضيح والنقد والربط لفصل «${chapter.title}»...`);

    try {
      let response;
      if (proxyBase) {
        response = await fetch(`${proxyBase}/discuss`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: options.signal,
          body: JSON.stringify({ model: settings.geminiModel, payload, reflectionKey, freeTierOnly: settings.ttsEngine === 'gemini-free' || options.freeTierOnly === true, bypassDailyCap: Boolean(settings.bypassDailyCap || options.autoTriggered) })
        });
      } else {
        const model = encodeURIComponent(settings.geminiModel || Core.GEMINI_MODELS[0].id);
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
          }
        );
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`تعذّر إنشاء تعليق الفصل (${response.status}): ${errBody.slice(0, 120)}`);
      }
      const data = await response.json();
      const reply = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n').trim();
      if (!reply) throw new Error('لم يرجع تعليق للفصل.');

      persistQuota(tracker.recordGeminiSpend(Date.now()));
      renderQuotaUI();
      saveReflection(book.id, chapter.id, effectiveMode, reply);
      return reply;
    } catch (err) {
      setReadStatus(err.message);
      return null;
    } finally {
      chapterReflectionBusy.delete(chapter.id);
      renderChaptersList();
    }
  }

  async function handleChapterCompleted(chapter) {
    const structure = buildActiveBookChapters();
    const nextChapter = structure.chapters.find(c => c.index > chapter.index && c.parts.length > 0);

    if (window.AudioEdition?.chapterEnded()) { stopReading(false); return; }
    if (settings.autoChapterReflection !== false) {
      expandedChapterId = chapter.id;
      const mode = chapterReflectionModes.get(chapter.id) || settings.chapterReflectionMode || 'all';
      const reflectionText = await generateChapterReflection(chapter, mode, { autoTriggered: true });
      if (reflectionText && playback.isPlaying) {
        elChunkPreview.textContent = `تعليق ما بعد الفصل (${chapter.title}):\n${reflectionText}`;
        setReadStatus(`يقرأ الآن: توضيح ونقد وربط فصل «${chapter.title}»`);
        renderChaptersList();
        await speakCommentaryChunks(reflectionText);
      }
    }

    if (!playback.isPlaying) return;
    if (settings.autoNextChapter && nextChapter) {
      playChapter(nextChapter.id, 0, 0, null, { preservePrefetch: true });
    } else {
      stopReading(true);
      setReadStatus(`انتهت قراءة فصل «${chapter.title}».`);
      renderChaptersList();
    }
  }

  async function speakCommentaryChunks(text) {
    const cleanFull = Core.cleanReplyForSpeech(text);
    if (!cleanFull) return;
    const chunkOpts = getActiveChunkOptions();
    const { chunks } = Core.chunkParagraphs([{ blockIndex: 0, text: cleanFull }], chunkOpts);
    for (let i = 0; i < chunks.length; i++) {
      if (!playback.isPlaying) break;
      activeAbort = new AbortController();
      const res = await synthesizeSelectedEngine(chunks[i].text, activeAbort.signal, { bypassDailyCap: Boolean(settings.bypassDailyCap) });
      if (!playback.isPlaying) break;
      await playBlobReliably(res.blob);
    }
  }

  // --- Playback State Machine (Reading Mode — Chapter & Paragraph Continuous Queue) ---
  const playback = {
    mode: 'chapter', // 'chapter' | 'page'
    chapterId: null,
    chapterIndex: -1,
    chapterTitle: '',
    isPlaying: false,
    isPaused: false,
    chunks: [],
    chunkIndex: 0,
    pageNumber: 1,
    lastBlockIndex: -1,
    activeEngine: 'chirp3'
  };

  function stopAudioHardware(preservePrefetch = false) {
    playbackGeneration += 1;
    if (cancelActivePlayback) cancelActivePlayback();
    if (activeAbort) { activeAbort.abort(); activeAbort = null; }
    if (!preservePrefetch && prefetchAbort) { prefetchAbort.abort(); prefetchAbort = null; }
    if (activeAudio) {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio = null;
    }
    if (activeAudioUrl) {
      URL.revokeObjectURL(activeAudioUrl);
      activeAudioUrl = null;
    }
    if (!preservePrefetch) {
      prefetchMap.clear();
      prefetchChain = Promise.resolve();
    }
  }

  function stopReading(resetPosition = false) {
    playback.isPlaying = false;
    playback.isPaused = false;
    playbackPhase = 'idle';
    if (resetPosition) {
      playback.chunks = [];
      playback.chunkIndex = 0;
      prefetchGate.reset();
    }
    stopAudioHardware();
    updateReadUI();
    renderChaptersList();
  }

  function pauseReading() {
    if (!playback.isPlaying) return;
    playback.isPlaying = false;
    playback.isPaused = true;
    playbackPhase = 'paused';
    if (!activeAudio) { playbackGeneration += 1; activeAbort?.abort(); }
    if (activeAudio && !activeAudio.paused) {
      activeAudio.pause();
    }
    updateReadUI();
    renderChaptersList();
  }

  function resumeReading() {
    if (!playback.isPaused) return;
    playback.isPlaying = true;
    playback.isPaused = false;
    if (activeAudio && activeAudio.paused && activeAudio.src && cancelActivePlayback) {
      const generation = playbackGeneration;
      activeAudio.play().then(() => { if (generation === playbackGeneration && playback.isPlaying) playbackPhase = 'playing'; }).catch(error => {
        if (generation !== playbackGeneration) return;
        pauseReading();
        setReadStatus(error.name === 'NotAllowedError' ? 'لم يسمح Safari بتشغيل الصوت. اضغط تشغيل للمحاولة مجددًا.' : 'تعذر استئناف الصوت. اضغط تشغيل لإعادة المحاولة.');
      });
      updateReadUI();
      renderChaptersList();
      return;
    }
    const offset = activeAudio?.currentTime || pendingPlaybackOffset;
    stopAudioHardware(); pendingPlaybackOffset = offset;
    playCurrentChunk();
  }

  function playChapter(chapterId, startPartIndex = 0, startTime = 0, startBlock = null, options = {}) {
    if (document.body.dataset.edition !== 'audio' && document.body.dataset.unifiedAudio !== 'true') openDock('read');
    const structure = buildActiveBookChapters();
    const chapter = structure.chapters.find(c => c.id === chapterId || c.mergedChapterIds?.includes(chapterId)) || structure.chapters[0];
    if (!chapter || !chapter.parts.length) {
      setReadStatus('لا يوجد نص مقروء في هذا الفصل.');
      return;
    }
    stopAudioHardware(Boolean(options.preservePrefetch));
    applyChapterReader(chapter);
    if (!options.preservePrefetch) prefetchGate.reset();
    primeAudioForMobile();
    pendingPlaybackOffset = Math.max(0, Number(startTime) || 0);
    playback.mode = 'chapter';
    playback.chapterId = chapter.id;
    playback.chapterIndex = chapter.index;
    playback.chapterTitle = chapter.title;
    playback.chunks = chapter.parts.map(part => ({ ...part }));
    // Always play the full canonical audio unit without slicing part.text so audio units never overlap.
    playback.startBlock = null;
    playback.startBlockPart = startPartIndex;
    playback.chunkIndex = Math.max(0, Math.min(chapter.parts.length - 1, startPartIndex));
    playback.lastBlockIndex = chapter.parts[chapter.parts.length - 1]?.blockIndexes?.slice(-1)[0] ?? -1;
    playback.pageNumber = app.state.currentPage;
    playback.isPlaying = true;
    playback.isPaused = false;
    expandedChapterId = chapter.id;
    renderChaptersList();
    playCurrentChunk();
  }

  function openChapter(chapterId) {
    openDock('read');
    expandedChapterId = chapterId;
    renderChaptersList();
  }

  function prefetchUpcomingChunks(aheadCount = PREFETCH_AHEAD) {
    if (!playback.isPlaying) return;
    if (!settings.proxyUrl && !settings.googleTtsApiKey && !settings.geminiApiKey) return;

    if (playback.mode !== 'chapter') {
      ensureLookaheadChunks(aheadCount);
    }

    const upcoming = [];
    const currentVoiceOpts = { voice: settings.chirpVoice, wavenetVoice: settings.wavenetVoice };
    for (let offset = 1; offset <= aheadCount; offset++) {
      const nextIdx = playback.chunkIndex + offset;
      if (nextIdx < playback.chunks.length) {
        upcoming.push({ text: playback.chunks[nextIdx].text, voiceOpts: currentVoiceOpts });
      } else if (playback.mode === 'chapter' && settings.autoNextChapter) {
        const structure = buildActiveBookChapters();
        let chIdx = structure.chapters.findIndex(c => c.id === playback.chapterId);
        let overflow = nextIdx - playback.chunks.length;
        while (chIdx >= 0 && chIdx + 1 < structure.chapters.length) {
          chIdx += 1;
          const nextCh = structure.chapters[chIdx];
          if (!nextCh?.parts?.length) continue;
          if (overflow < nextCh.parts.length) {
            const vOpts = nextCh.reader
              ? { voice: nextCh.reader.id, wavenetVoice: nextCh.reader.wavenetId }
              : currentVoiceOpts;
            upcoming.push({ text: nextCh.parts[overflow].text, voiceOpts: vOpts });
            break;
          }
          overflow -= nextCh.parts.length;
        }
      }
    }

    const keepKeys = new Set();
    if (playback.chunks[playback.chunkIndex]) {
      keepKeys.add(makePrefetchKey(playback.chunks[playback.chunkIndex].text, currentVoiceOpts));
    }
    for (const item of upcoming) keepKeys.add(makePrefetchKey(item.text, item.voiceOpts));
    for (const k of prefetchMap.keys()) {
      if (!keepKeys.has(k)) prefetchMap.delete(k);
    }

    if (!prefetchAbort || prefetchAbort.signal.aborted) {
      prefetchAbort = new AbortController();
    }
    const signal = prefetchAbort.signal;

    for (const item of upcoming) {
      const key = makePrefetchKey(item.text, item.voiceOpts);
      if (prefetchMap.has(key)) continue;

      const task = prefetchChain.then(async () => {
        if (signal.aborted || !playback.isPlaying) return null;
        try {
          const res = await synthesizeClip(item.text, signal, item.voiceOpts);
          if (res && res.source === 'network' && res.engine === 'gemini-tts' && !signal.aborted) {
            await new Promise(r => setTimeout(r, 800));
          }
          return res;
        } catch {
          return null;
        }
      });
      prefetchChain = task.then(() => {}, () => {});
      prefetchMap.set(key, task);
    }
  }

  async function playCurrentChunk() {
    if (!playback.isPlaying) return;
    if (playback.chunkIndex >= playback.chunks.length) {
      if (playback.mode === 'chapter') {
        const structure = buildActiveBookChapters();
        const completed = structure.chapters.find(c => c.id === playback.chapterId);
        if (completed) {
          await handleChapterCompleted(completed);
          return;
        }
      }
      // Seamlessly continue reading next logical blocks even while iPhone screen is locked
      if (settings.autoTurnPage && loadLogicalChunksFrom(playback.lastBlockIndex + 1)) {
        return playCurrentChunk();
      }
      stopReading(true);
      setReadStatus('انتهت قراءة الكتاب.');
      return;
    }

    const generation = playbackGeneration;
    playbackPhase = 'loading';
    const chunk = playback.chunks[playback.chunkIndex];
    syncVisualPageToChunk(chunk);
    updateReadUI();
    renderChaptersList();

    try {
      activeAbort = new AbortController();
      const key = makePrefetchKey(chunk.text);
      const pendingPrefetch = prefetchMap.get(key);
      audioDelivery = 'checking';
      if (!pendingPrefetch) setReadStatus('جارٍ البحث عن المقطع المحفوظ على جهازك أو الخادم…');
      const result = (pendingPrefetch && (await pendingPrefetch)) || (await synthesizeClip(chunk.text, activeAbort.signal));
      prefetchMap.delete(key);
      if (!playback.isPlaying || generation !== playbackGeneration) return;

      audioDelivery = result.source;
      playback.activeEngine = result.engine;
      const sourceLabel = result.source === 'cache'
        ? ' (محفوظ على جهازك)'
        : result.source === 'cloud-cache'
          ? ' (محفوظ سحابيًا)'
          : '';
      const chPrefix = playback.mode === 'chapter' && playback.chapterTitle ? `${playback.chapterTitle} — ` : '';
      setReadStatus(`يقرأ الآن: ${chPrefix}الجزء ${playback.chunkIndex + 1} من ${playback.chunks.length}${sourceLabel}`);
      renderBatchProgressUI();
      renderChaptersList();

      // Continuously prepare upcoming clips one-by-one into the next chapter for zero-gap transitions.
      prefetchUpcomingChunks(PREFETCH_AHEAD);
      refreshRemoteStatus();
      await playBlobReliably(result.blob, generation);
      if (!playback.isPlaying || generation !== playbackGeneration) return;
      prefetchGate.recordCompletedClip();
      playback.chunkIndex += 1;
      playCurrentChunk();
    } catch (err) {
      if (err.name === 'AbortError' || !playback.isPlaying || generation !== playbackGeneration) return;
      pauseReading();
      // Keep both the clip and its position available for a user-initiated retry.
      playbackPhase = 'error';
      setReadStatus(err.name === 'NotAllowedError'
        ? 'لم يسمح Safari بتشغيل الصوت. اضغط تشغيل للمتابعة.'
        : err instanceof TypeError ? 'تعذر الاتصال بخادم الصوت. تحقق من الشبكة واضغط إعادة المحاولة؛ المقاطع السابقة محفوظة.'
        : err.message || 'تعذر تحميل الصوت. تحقق من الاتصال واضغط تشغيل لإعادة المحاولة.');
      refreshRemoteStatus(true);
    }
  }

  function buildChunksBatch(startBlockIdx) {
    const allBlocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
    if (!allBlocks.length || startBlockIdx >= allBlocks.length) {
      return { chunks: [], lastBlockIndex: startBlockIdx - 1 };
    }
    const batch = [];
    let endIdx = startBlockIdx;
    for (let i = Math.max(0, startBlockIdx); i < allBlocks.length && batch.length < 24; i++) {
      endIdx = i;
      const text = extractCleanBlockText(allBlocks[i]).trim();
      if (text) batch.push({ blockIndex: i, text, isHeading: /^H[1-4]$/.test(allBlocks[i].tagName) });
    }
    const chunkOpts = getActiveChunkOptions();
    const packed = Core.buildChapterSegments([{ id: 'page', title: 'مقطع القراءة', paragraphs: batch }], { ...chunkOpts, efficientPacking: true });
    const chunks = packed.chapters[0]?.parts || [];
    const totalSavedByClean = packed.totalSavedByClean;
    if (totalSavedByClean > 0) {
      persistQuota(tracker.recordCleanSavings(totalSavedByClean));
      renderQuotaUI();
    }
    return { chunks, lastBlockIndex: endIdx };
  }

  function loadLogicalChunksFrom(startBlockIdx) {
    const { chunks, lastBlockIndex } = buildChunksBatch(startBlockIdx);
    playback.chunks = chunks;
    playback.chunkIndex = 0;
    playback.lastBlockIndex = lastBlockIndex;
    playback.pageNumber = app.state.currentPage;
    return chunks.length > 0;
  }

  function ensureLookaheadChunks(aheadCount = PREFETCH_AHEAD) {
    if (!settings.autoTurnPage) return;
    while (playback.chunks.length - 1 - playback.chunkIndex < aheadCount) {
      const nextStart = playback.lastBlockIndex + 1;
      const { chunks: moreChunks, lastBlockIndex } = buildChunksBatch(nextStart);
      if (!moreChunks.length) break;
      playback.chunks.push(...moreChunks);
      playback.lastBlockIndex = lastBlockIndex;
    }
  }

  function loadCurrentPageChunks() {
    const visible = getVisiblePageParagraphs();
    const startIdx = visible.length
      ? visible[0].blockIndex
      : (Number.isInteger(app.state.readingLocation?.block) ? app.state.readingLocation.block : 0);
    return loadLogicalChunksFrom(startIdx);
  }

  function syncVisualPageToChunk(chunk) {
    if (document.body.dataset.edition === 'audio' || !settings.autoTurnPage || document.hidden || !chunk?.blockIndexes?.length) return;
    const allBlocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
    const targetEl = allBlocks[chunk.blockIndexes[0]];
    if (!targetEl || !columnWindow) return;
    const viewport = columnWindow.getBoundingClientRect();
    const rect = targetEl.getBoundingClientRect();
    const alreadyVisible = rect.right > viewport.left + 8 && rect.left < viewport.right - 8;
    if (!alreadyVisible && typeof app.restoreProgress === 'function') {
      const fullBlocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li,figure,table')];
      const fullIdx = fullBlocks.indexOf(targetEl);
      if (fullIdx >= 0) {
        app.restoreProgress({ page: app.state.currentPage, location: { block: fullIdx, offset: 0 }, pause: app.state.pauseMarker });
        playback.pageNumber = app.state.currentPage;
      }
    }
  }

  function togglePlayPause() {
    primeAudioForMobile();
    if (playback.isPlaying) {
      pauseReading();
      return;
    }
    if (playback.isPaused && (playback.mode === 'chapter' || playback.pageNumber === app.state.currentPage) && playback.chunks.length) {
      resumeReading();
      return;
    }
    stopAudioHardware();
    applyChapterReader(chapter);
    prefetchGate.reset();
    loadCurrentPageChunks();
    if (!playback.chunks.length) {
      setReadStatus('لا يوجد نص مقروء في هذه الصفحة.');
      return;
    }
    playback.isPlaying = true;
    playback.isPaused = false;
    playCurrentChunk();
  }

  // --- Discussion Mode (Gemini Free Tier) ---
  const discussion = {
    history: [],
    cache: new Map(), // hash(bookId+excerpt+question) -> reply text
    busy: false
  };

  async function askGemini(questionText, options = {}) {
    const q = String(questionText || '').trim();
    const forceSpeak = Boolean(options.forceSpeak);
    if (!q || discussion.busy) return;
    if (settings.speakDiscussionReplies || forceSpeak) primeAudioForMobile();

    const book = window.BookLibrary.activeBook;
    let excerpt = getCurrentExcerptForDiscussion();
    if (Number.isInteger(options.blockIndex) && options.blockIndex >= 0) {
      const allBlocks = [...article.querySelectorAll('p,h1,h2,h3,h4,li')];
      const slice = allBlocks.slice(Math.max(0, options.blockIndex - 2), Math.min(allBlocks.length, options.blockIndex + 5))
        .map(el => el.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
      if (slice) excerpt = slice;
    }
    const cacheKey = Core.hashKey(`${book.id}|${settings.geminiModel}|${settings.conciseDiscussion ? 'c' : 'e'}|${excerpt.slice(0, 300)}|${q}`);

    appendChatMessage('user', q);

    if (discussion.cache.has(cacheKey)) {
      persistQuota(tracker.recordGeminiCacheHit());
      renderQuotaUI();
      const cachedReply = discussion.cache.get(cacheKey);
      appendChatMessage('model', cachedReply, true);
      if (settings.speakDiscussionReplies || forceSpeak) speakReplyText(cachedReply);
      return;
    }

    const check = tracker.canSpendGemini(Date.now(), !settings.bypassDailyCap);
    if (!check.allowed) {
      if (check.reason === 'cooldown') {
        const secs = Math.ceil(check.waitMs / 1000);
        appendChatMessage('model', `انتظر ${secs} ثوانٍ لحماية حد الطلبات في الدقيقة (RPM).`);
      } else {
        appendChatMessage('model', 'تم بلوغ الحد اليومي الآمن في Gemini. سيتجدد تلقائيًا غدًا.');
      }
      return;
    }

    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (settings.geminiApiKey || '').trim();
    if (!proxyBase && !apiKey) {
      appendChatMessage('model', 'أضف مفتاح Gemini (من Google AI Studio) أو رابط الوسيط من تبويب «الإعدادات» لبدء المناقشة.');
      return;
    }

    const payload = Core.buildGeminiPayload({
      bookTitle: book.title,
      bookAuthor: book.author,
      chapterTitle: app.state.currentChapterTitle,
      excerpt,
      question: q,
      history: discussion.history,
      concise: settings.conciseDiscussion
    });

    discussion.busy = true;
    if (forceSpeak) { replyLoading = true; notifyVoiceState(); }
    updateDiscussUI();
    const pendingEl = appendChatMessage('model', 'يفكّر Gemini...');

    try {
      let response;
      if (proxyBase) {
        response = await fetch(`${proxyBase}/discuss`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: settings.geminiModel, payload, bypassDailyCap: Boolean(settings.bypassDailyCap) })
        });
      } else {
        const model = encodeURIComponent(settings.geminiModel || Core.GEMINI_MODELS[0].id);
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
          }
        );
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`خطأ Gemini (${response.status}): ${errBody.slice(0, 140)}`);
      }

      const data = await response.json();
      const rawReply = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n').trim();
      const reply = (Core.stripDiscussionFraming ? Core.stripDiscussionFraming(rawReply) : rawReply) || rawReply;
      if (!reply) throw new Error('لم يرجع رد نصي من Gemini.');

      persistQuota(tracker.recordGeminiSpend(Date.now()));
      renderQuotaUI();

      discussion.history.push({ role: 'user', text: q });
      discussion.history.push({ role: 'model', text: reply });
      if (discussion.history.length > Core.LIMITS.GEMINI_MAX_HISTORY_TURNS * 2) {
        discussion.history = discussion.history.slice(-Core.LIMITS.GEMINI_MAX_HISTORY_TURNS * 2);
      }
      discussion.cache.set(cacheKey, reply);

      pendingEl.remove();
      appendChatMessage('model', reply, false);

      if (settings.speakDiscussionReplies || forceSpeak) {
        speakReplyText(reply);
      }
    } catch (err) {
      pendingEl.textContent = err.message;
      replyLoading = false;
      notifyVoiceState();
    } finally {
      discussion.busy = false;
      updateDiscussUI();
    }
  }

  // Unlock HTMLAudioElement with valid silent WAVs on user gesture so iOS keeps background playback alive
  let silentPrimeUrl = null;
  function buildSilentWavUrl(sampleRate, durationSec) {
    const sampleCount = Math.max(1, Math.floor(sampleRate * durationSec));
    const dataLen = sampleCount * 2;
    const buf = new ArrayBuffer(44 + dataLen);
    const v = new DataView(buf);
    const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); w(8, 'WAVE');
    w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, dataLen, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  function getSilentWavUrl() {
    if (!silentPrimeUrl) silentPrimeUrl = buildSilentWavUrl(24000, 0.05);
    return silentPrimeUrl;
  }

  function primeAudioForMobile() {
    // Never replace an existing clip when resuming at currentTime === 0.
    try {
      if (!sharedAudio.getAttribute('src')) {
        sharedAudio.src = getSilentWavUrl();
        sharedAudio.play().catch(() => {});
      }
    } catch {}
  }

  let replyPlaybackActive = false;
  let replyLoading = false;
  let discussionSessionActive = false;
  let lastReplyText = '';
  function notifyVoiceState() { window.dispatchEvent(new Event('reader-voice-state-changed')); }

  function exitDiscussionMode() {
    discussionSessionActive = false;
    replyLoading = false;
    replyPlaybackActive = false;
    stopAudioHardware();
    playback.isPlaying = false;
    playback.isPaused = false;
    playback.chapterId = null;
    updateDiscussAudioBtn();
    updateReadUI();
    notifyVoiceState();
  }

  async function speakReplyText(text) {
    stopAudioHardware();
    playback.isPlaying = false;
    playback.isPaused = false;
    updateReadUI();

    const cleanFull = Core.cleanReplyForSpeech(text);
    if (!cleanFull) { replyLoading = false; notifyVoiceState(); return; }
    lastReplyText = text;

    replyPlaybackActive = true;
    replyLoading = true;
    updateDiscussAudioBtn();
    notifyVoiceState();

    const activeChapter = playback.chapterId
      ? buildActiveBookChapters().chapters.find(c => c.id === playback.chapterId)
      : null;
    const chapterVoiceId = activeChapter?.reader?.id || settings.chirpVoice || Core.CHIRP3_VOICES[0].id;
    const discussionReader = Core.getDiscussionReader(chapterVoiceId);
    const discussionVoiceOpts = { voice: discussionReader.id, wavenetVoice: discussionReader.wavenetId };

    try {
      activeAbort = new AbortController();
      const res = await synthesizeClip(cleanFull, activeAbort.signal, discussionVoiceOpts);
      if (!replyPlaybackActive) return;
      replyLoading = false;
      notifyVoiceState();
      await playBlobReliably(res.blob);
    } catch (err) {
      if (err?.name !== 'AbortError') setReadStatus(err.message || 'تعذّر تشغيل صوت الرد.');
    } finally {
      replyLoading = false;
      replyPlaybackActive = false;
      updateDiscussAudioBtn();
      notifyVoiceState();
    }
  }

  function stopReplyAudio() {
    replyLoading = false;
    replyPlaybackActive = false;
    stopAudioHardware();
    updateDiscussAudioBtn();
    notifyVoiceState();
  }

  // --- Build Floating Dual-Mode Dock UI ---
  const dock = document.createElement('section');
  dock.id = 'voice-ai-dock';
  dock.hidden = true;
  dock.setAttribute('aria-label', 'القارئ الصوتي والمناقشة الذكية');
  dock.innerHTML = `
    <header class="vai-header">
      <div class="vai-tabs" role="tablist">
        <button type="button" class="vai-tab is-active" data-vai-tab="read" role="tab" aria-selected="true" aria-label="قراءة" title="قراءة">${icon('headphones')}</button>
        <button type="button" class="vai-tab" data-vai-tab="discuss" role="tab" aria-selected="false" aria-label="مناقشة" title="مناقشة">${icon('message')}</button>
        <button type="button" class="vai-tab" data-vai-tab="settings" role="tab" aria-selected="false" aria-label="الإعدادات" title="الإعدادات">${icon('settings')}</button>
      </div>
      <div class="vai-header-actions">
        <button type="button" class="vai-icon-btn" id="vai-close-btn" aria-label="إغلاق لوحة الصوت والمناقشة" title="إغلاق">${icon('x')}</button>
      </div>
    </header>
    <div class="vai-body">
      <!-- TAB 1: READING & CHAPTER AUDIO PLAYER -->
      <div class="vai-panel" data-vai-panel="read">
        <div class="vai-batch-card">
          <div class="vai-batch-top">
            <div class="vai-batch-info">
              <span class="vai-batch-title">تحويل الكتاب إلى صوت دفعة واحدة</span>
              <span class="vai-batch-sub" id="vai-batch-summary">جارٍ حساب الفصول والأجزاء...</span>
            </div>
            <button type="button" class="vai-batch-btn vai-text-btn" id="vai-batch-convert-btn">تحويل الكتاب كاملًا</button>
          </div>
          <div class="vai-progress"><div class="vai-progress-fill" id="vai-batch-bar"></div></div>
        </div>

        <div class="vai-player-card">
          <div class="vai-controls-row">
            <div class="vai-transport">
              <button type="button" class="vai-play-btn" id="vai-play-btn" aria-label="استماع" title="استماع">${icon('play')}</button>
              <button type="button" class="vai-circle-btn" id="vai-prev-chunk" title="الجزء السابق" aria-label="الجزء السابق">${icon('previous')}</button>
              <button type="button" class="vai-circle-btn" id="vai-next-chunk" title="الجزء التالي" aria-label="الجزء التالي">${icon('next')}</button>
              <button type="button" class="vai-circle-btn" id="vai-stop-btn" title="إيقاف" aria-label="إيقاف">${icon('stop')}</button>
            </div>
            <button type="button" class="vai-switch-pill" id="vai-switch-to-discuss" aria-label="ناقش الصفحة" title="ناقش الصفحة">${icon('message')}</button>
          </div>
          <div class="vai-status-line">
            <span class="vai-status-indicator"><span class="vai-live-dot" id="vai-live-dot"></span><span id="vai-read-status">اختر فصلًا من القائمة بالأسفل واضغط «اقرأ».</span></span>
            <span class="vai-chunk-badge" id="vai-chunk-counter"></span>
          </div>
          <div class="vai-chunk-preview" id="vai-chunk-preview">انقر على أي فصل لعرض زر «اقرأ» وأجزائه الصوتية المرتبة، مع التوضيح والنقد والربط بكتاب آخر بعد كل فصل.</div>
        </div>

        <div class="vai-chapters-section">
          <div class="vai-chapters-header">
            <h3 class="vai-chapters-heading">فصول الكتاب وأجزاؤه الصوتية</h3>
            <span class="vai-hint" id="vai-chapters-count-label"></span>
          </div>
          <div class="vai-chapters-list" id="vai-chapters-list"></div>
        </div>

        <div class="vai-quota-bar-wrap">
          <div class="vai-quota-row">
            <span id="vai-chirp-quota-text">الاستخدام الشهري: 0 / 900,000 حرف</span>
            <div class="vai-quota-actions">
              <span id="vai-cache-saved-text">توفير الكاش: 0 حرف</span>
              <button type="button" class="vai-bypass-btn" id="vai-bypass-daily-btn" aria-pressed="false" title="تجاوز الحد اليومي مع إبقاء السقف الشهري الآمن فعّالًا" aria-label="تجاوز الحد اليومي">${icon('zap')}</button>
            </div>
          </div>
          <div class="vai-progress"><div class="vai-progress-fill" id="vai-chirp-bar"></div></div>
        </div>
      </div>

      <!-- TAB 2: DISCUSSION (Gemini Free Tier) -->
      <div class="vai-panel" data-vai-panel="discuss" hidden>
        <div class="vai-controls-row" style="margin-bottom:8px;">
          <span class="vai-hint" id="vai-discuss-quota-text">استخدام Gemini اليوم: 0 / 20 طلب</span>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <button type="button" class="vai-bypass-btn" id="vai-discuss-bypass-btn" aria-pressed="false" title="تجاوز الحد اليومي للنقاش" aria-label="تجاوز الحد اليومي">${icon('zap')}</button>
            <button type="button" class="vai-secondary-btn" id="vai-stop-reply-audio" hidden aria-label="إيقاف الصوت" title="إيقاف الصوت">${icon('stop')}</button>
            <button type="button" class="vai-switch-pill" id="vai-switch-to-read" aria-label="العودة للقراءة" title="العودة للقراءة">${icon('headphones')}</button>
          </div>
        </div>
        <div class="vai-quick-prompts">
          <button type="button" class="vai-chip" data-vai-prompt="لخّص هذه الصفحة في 3 نقاط سريعة." aria-label="لخّص الصفحة" title="لخّص الصفحة">${icon('list')}</button>
          <button type="button" class="vai-chip" data-vai-prompt="ما الفكرة الأساسية التي يريد المؤلف إيصالها هنا؟" aria-label="الفكرة الرئيسية" title="الفكرة الرئيسية">${icon('search')}</button>
          <button type="button" class="vai-chip" data-vai-prompt="اطرح عليّ سؤالًا واحدًا لاختبار فهمي لهذا المقطع." aria-label="اختبر فهمي" title="اختبر فهمي">${icon('check')}</button>
          <button type="button" class="vai-chip" data-vai-prompt="أعطني مثالًا عمليًا يوضح ما ورد في هذه الصفحة." aria-label="مثال عملي" title="مثال عملي">${icon('library')}</button>
        </div>
        <div class="vai-chat-log" id="vai-chat-log"></div>
        <form class="vai-chat-form" id="vai-chat-form">
          <input type="text" class="vai-chat-input" id="vai-chat-input" placeholder="اسأل Gemini عن هذه الصفحة أو المقطع المحدد...">
          <button type="submit" class="vai-play-btn" id="vai-chat-send" aria-label="إرسال" title="إرسال">${icon('next')}</button>
        </form>
      </div>

      <!-- TAB 3: SETTINGS & ZERO-COST GUARDRAILS -->
      <div class="vai-panel" data-vai-panel="settings" hidden>
        <div class="vai-settings-grid">
          <p class="vai-hint">تُحفظ المفاتيح محليًا في متصفحك فقط ولا تُرفع لأي مستودع. يتوقف القارئ تلقائيًا عند بلوغ حد الاستخدام المحدد. <a href="docs/GOOGLE-VOICE-SETUP.md" target="_blank" rel="noopener">دليل الإعداد</a></p>
          <div class="vai-field">
            <label for="vai-set-proxy">رابط الوسيط السحابي (Cloudflare Worker — اختياري)</label>
            <input id="vai-set-proxy" type="url" dir="ltr" placeholder="https://goog-voice-bridge.your-subdomain.workers.dev">
          </div>
          <div class="vai-field">
            <label for="vai-set-tts-key">مفتاح Google Cloud TTS (Chirp 3 HD وWaveNet)</label>
            <input id="vai-set-tts-key" type="password" dir="ltr" placeholder="AIza... (اختياري عند استخدام الوسيط)">
          </div>
          <div class="vai-field">
            <label for="vai-set-gemini-key">مفتاح Gemini API (Google AI Studio — للمناقشة)</label>
            <input id="vai-set-gemini-key" type="password" dir="ltr" placeholder="AIza...">
          </div>
          <div class="vai-field">
            <label for="vai-set-engine">محرك القراءة الصوتية</label>
            <select id="vai-set-engine">
              <option value="gemini-free">Gemini TTS — المشاريع المجانية فقط (دون بديل مدفوع)</option>
              <option value="auto">تلقائي: Chirp 3 HD ثم WaveNet (يتوقف عند نفاد الحصتين)</option>
              <option value="gemini-then-chirp3">تلقائي: Gemini TTS ثم Chirp 3 HD</option>
              <option value="chirp3">Google Cloud Chirp 3: HD فقط</option>
              <option value="wavenet">Google Cloud WaveNet فقط</option>
              <option value="gemini-tts">Gemini TTS (قد يكون مدفوعًا)</option>
            </select>
          </div>
          <div class="vai-field">
            <label for="vai-set-voice">صوت القراءة العربية</label>
            <select id="vai-set-voice">${Core.CHIRP3_VOICES.map(v => `<option value="${v.id}">${v.label}</option>`).join('')}</select>
          </div>
          <div class="vai-field">
            <label for="vai-set-wavenet-voice">صوت WaveNet العربي</label>
            <select id="vai-set-wavenet-voice">
              <option value="ar-XA-Wavenet-A">A — نسائي</option>
              <option value="ar-XA-Wavenet-B">B — رجالي</option>
              <option value="ar-XA-Wavenet-C">C — رجالي</option>
              <option value="ar-XA-Wavenet-D">D — نسائي</option>
            </select>
          </div>
          <div class="vai-field">
            <label for="vai-set-model">نموذج المناقشة (Gemini)</label>
            <select id="vai-set-model">${Core.GEMINI_MODELS.map(m => `<option value="${m.id}">${m.label}</option>`).join('')}</select>
          </div>
          <div class="vai-field">
            <label for="vai-set-rate">سرعة القراءة (<span id="vai-rate-label">1.0x</span>)</label>
            <input id="vai-set-rate" type="range" min="0.75" max="1.6" step="0.05" value="1">
          </div>
          <label class="vai-check-row"><input type="checkbox" id="vai-set-autoturn">تقليب الصفحة تلقائيًا عند انتهاء قراءتها</label>
          <label class="vai-check-row"><input type="checkbox" id="vai-set-auto-reflection">إضافة توضيح ونقد وربط مع كتاب آخر تلقائيًا بعد كل فصل</label>
          <div class="vai-field">
            <label for="vai-set-reflection-mode">نوع التعليق بعد كل فصل</label>
            <select id="vai-set-reflection-mode">
              <option value="all">الكل معًا (توضيح + نقد + ربط بكتاب آخر)</option>
              <option value="explain">توضيح وتبسيط الفكرة</option>
              <option value="critique">نقد موضوعي للفصل</option>
              <option value="connect">ربط مع كتاب آخر</option>
            </select>
          </div>
          <label class="vai-check-row"><input type="checkbox" id="vai-set-auto-next-ch">الانتقال تلقائيًا للفصل التالي بعد انتهاء التعليق</label>
          <label class="vai-check-row"><input type="checkbox" id="vai-set-concise">إجابات Gemini مختصرة</label>
          <label class="vai-check-row"><input type="checkbox" id="vai-set-speak-reply">قراءة ردود Gemini صوتيًا تلقائيًا (تستهلك من رصيد الصوت)</label>
          <div class="vai-settings-actions">
            <button type="button" class="vai-play-btn" id="vai-save-settings" aria-label="حفظ الإعدادات" title="حفظ الإعدادات">${icon('check')}</button>
            <button type="button" class="vai-secondary-btn" id="vai-clear-cache" aria-label="مسح كاش الصوت" title="مسح كاش الصوت">${icon('x')}</button>
            <button type="button" class="vai-secondary-btn" id="vai-clear-chat" aria-label="مسح المحادثة" title="مسح المحادثة">${icon('x')}</button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(dock);

  // Keep the dock above the on-screen keyboard and inside the visible viewport.
  function fitDockToViewport() {
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    const keyboardInset = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    dock.style.setProperty('--vai-viewport-height', `${height}px`);
    dock.style.setProperty('--vai-keyboard-inset', `${keyboardInset}px`);
  }
  window.visualViewport?.addEventListener('resize', fitDockToViewport);
  window.visualViewport?.addEventListener('scroll', fitDockToViewport);
  window.addEventListener('resize', fitDockToViewport);
  fitDockToViewport();

  // --- UI Helpers ---
  const elPlayBtn = dock.querySelector('#vai-play-btn');
  const elReadStatus = dock.querySelector('#vai-read-status');
  const elChunkCounter = dock.querySelector('#vai-chunk-counter');
  const elChunkPreview = dock.querySelector('#vai-chunk-preview');
  const elChirpQuotaText = dock.querySelector('#vai-chirp-quota-text');
  const elCacheSavedText = dock.querySelector('#vai-cache-saved-text');
  const elChirpBar = dock.querySelector('#vai-chirp-bar');
  const elDiscussQuotaText = dock.querySelector('#vai-discuss-quota-text');
  const elChatLog = dock.querySelector('#vai-chat-log');
  const elChatInput = dock.querySelector('#vai-chat-input');
  const elChatSend = dock.querySelector('#vai-chat-send');
  const elLiveDot = dock.querySelector('#vai-live-dot');
  const elStopReplyBtn = dock.querySelector('#vai-stop-reply-audio');
  const elBypassDailyBtn = dock.querySelector('#vai-bypass-daily-btn');
  const elDiscussBypassBtn = dock.querySelector('#vai-discuss-bypass-btn');
  const elBatchSummary = dock.querySelector('#vai-batch-summary');
  const elBatchConvertBtn = dock.querySelector('#vai-batch-convert-btn');
  const elBatchBar = dock.querySelector('#vai-batch-bar');
  const elChaptersList = dock.querySelector('#vai-chapters-list');
  const elChaptersCountLabel = dock.querySelector('#vai-chapters-count-label');

  function renderBatchProgressUI() {
    if (!elBatchSummary || !elBatchConvertBtn || !elBatchBar) return;
    const structure = buildActiveBookChapters();
    const allParts = structure.chapters.flatMap(c => c.parts);
    const total = allParts.length;
    const readyCount = allParts.filter(isPartCachedLocally).length;
    const pct = total ? Math.round((readyCount / total) * 100) : 0;

    if (batchState.running) {
      const bPct = batchState.totalParts ? Math.round((batchState.completedParts / batchState.totalParts) * 100) : 0;
      elBatchSummary.textContent = `جارٍ التحويل: ${batchState.completedParts} من ${batchState.totalParts} جزء (${bPct}%)`;
      elBatchBar.style.width = `${bPct}%`;
      elBatchConvertBtn.textContent = 'إيقاف التحويل';
      elBatchConvertBtn.classList.add('is-running');
    } else {
      elBatchSummary.textContent = total
        ? `المقاطع الجاهزة: ${readyCount} من ${total} جزء (${pct}%) — الفقرات متصلة داخل كل فصل`
        : 'لا توجد أجزاء نصية في هذا الكتاب.';
      elBatchBar.style.width = `${pct}%`;
      elBatchConvertBtn.textContent = readyCount === total && total > 0 ? 'الكتاب جاهز كاملًا ✓' : 'تحويل الكتاب كاملًا';
      elBatchConvertBtn.classList.remove('is-running');
    }
    if (elChaptersCountLabel) {
      elChaptersCountLabel.textContent = `${structure.chapters.length} فصل • ${total} جزء`;
    }
  }

  function renderChaptersList() {
    if (!elChaptersList || dock.hidden) return;
    const structure = buildActiveBookChapters();
    const book = window.BookLibrary.activeBook || {};
    elChaptersList.innerHTML = '';

    structure.chapters.forEach((ch, idx) => {
      const readyInCh = ch.parts.filter(p => isPartCachedLocally(p, ch.reader)).length;
      const allReady = ch.parts.length > 0 && readyInCh === ch.parts.length;
      const isExpanded = expandedChapterId === ch.id;
      const isPlayingCh = playback.mode === 'chapter' && playback.chapterId === ch.id && (playback.isPlaying || playback.isPaused);

      const card = document.createElement('div');
      card.className = `vai-chapter-card ${isExpanded ? 'is-expanded' : ''} ${isPlayingCh ? 'is-playing' : ''}`;

      const rowBtn = document.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = 'vai-chapter-row-btn';
      rowBtn.setAttribute('aria-expanded', String(isExpanded));

      const leftSpan = document.createElement('span');
      leftSpan.className = 'vai-chapter-row-title';
      const numBadge = document.createElement('span');
      numBadge.className = 'vai-chapter-num';
      numBadge.textContent = String(idx + 1);
      const titleText = document.createElement('span');
      titleText.textContent = ch.title;
      leftSpan.append(numBadge, titleText);

      const metaSpan = document.createElement('span');
      metaSpan.className = `vai-chapter-meta ${allReady ? 'is-ready' : ''}`;
      const readerTag = ch.reader ? `القارئ: ${ch.reader.name} · ` : '';
      metaSpan.textContent = `${readerTag}${allReady ? `جاهز (${ch.parts.length})` : `${readyInCh} / ${ch.parts.length} أجزاء`}`;

      rowBtn.append(leftSpan, metaSpan);
      rowBtn.addEventListener('click', () => {
        expandedChapterId = expandedChapterId === ch.id ? null : ch.id;
        renderChaptersList();
      });
      card.appendChild(rowBtn);

      if (isExpanded) {
        const body = document.createElement('div');
        body.className = 'vai-chapter-body';

        // Primary actions: prominent «اقرأ» button + convert chapter + jump to text
        const actions = document.createElement('div');
        actions.className = 'vai-chapter-actions';

        const readBtn = document.createElement('button');
        readBtn.type = 'button';
        readBtn.className = 'vai-read-chapter-btn vai-text-btn';
        const isCurrentlyPlayingThis = playback.mode === 'chapter' && playback.chapterId === ch.id && playback.isPlaying;
        readBtn.innerHTML = `${icon(isCurrentlyPlayingThis ? 'pause' : 'play')}<span>${isCurrentlyPlayingThis ? 'إيقاف مؤقت' : 'اقرأ'}</span>`;
        readBtn.addEventListener('click', () => {
          if (isCurrentlyPlayingThis) {
            pauseReading();
          } else if (playback.mode === 'chapter' && playback.chapterId === ch.id && playback.isPaused) {
            resumeReading();
          } else {
            playChapter(ch.id, 0);
          }
        });

        const convertChBtn = document.createElement('button');
        convertChBtn.type = 'button';
        convertChBtn.className = 'vai-outline-btn vai-text-btn';
        const isBatchingThis = batchState.running && batchState.scope === 'chapter' && batchState.targetChapterId === ch.id;
        convertChBtn.textContent = isBatchingThis ? 'إيقاف تحويل الفصل' : (allReady ? 'الفصل محوّل ✓' : 'تحويل الفصل صوتيًا');
        convertChBtn.addEventListener('click', () => startBatchConversion('chapter', ch.id));

        const openPageBtn = document.createElement('button');
        openPageBtn.type = 'button';
        openPageBtn.className = 'vai-outline-btn vai-text-btn';
        openPageBtn.textContent = 'تصفّح النص';
        openPageBtn.addEventListener('click', () => {
          const chInfo = (app.state.chapterPages || []).find(c => c.id === ch.id);
          if (chInfo && typeof app.openReader === 'function') {
            app.openReader(chInfo.page);
          }
        });

        actions.append(readBtn, convertChBtn, openPageBtn);
        body.appendChild(actions);

        // Ordered audio parts inside this chapter (intact paragraphs)
        const partsList = document.createElement('div');
        partsList.className = 'vai-parts-list';
        ch.parts.forEach((part, pIdx) => {
          const pReady = isPartCachedLocally(part);
          const isCurrentPart = playback.mode === 'chapter' && playback.chapterId === ch.id && playback.chunkIndex === pIdx;
          const pBtn = document.createElement('button');
          pBtn.type = 'button';
          pBtn.className = `vai-part-btn ${isCurrentPart ? 'is-current' : ''}`;

          const pMain = document.createElement('span');
          pMain.className = 'vai-part-main';
          const pLabel = document.createElement('span');
          pLabel.className = 'vai-part-label';
          pLabel.textContent = `الجزء ${part.partNumber} من ${part.partCount} (${part.paragraphCount} ${part.paragraphCount === 1 ? 'فقرة' : 'فقرات'})`;
          const pSnippet = document.createElement('span');
          pSnippet.className = 'vai-part-snippet';
          pSnippet.textContent = part.preview;
          pMain.append(pLabel, pSnippet);

          const pState = document.createElement('span');
          pState.className = `vai-part-state ${pReady ? 'is-ready' : ''}`;
          pState.textContent = isCurrentPart && playback.isPlaying ? 'يُقرأ الآن' : (pReady ? 'جاهز ✓' : 'تشغيل');

          pBtn.append(pMain, pState);
          pBtn.addEventListener('click', () => playChapter(ch.id, pIdx));
          partsList.appendChild(pBtn);
        });
        body.appendChild(partsList);

        // Post-Chapter Commentary (Clarification / Critique / Book Connection)
        const activeMode = chapterReflectionModes.get(ch.id) || settings.chapterReflectionMode || 'all';
        const savedRef = getSavedReflection(book.id, ch.id, activeMode);
        const isBusyRef = chapterReflectionBusy.has(ch.id);

        const refBox = document.createElement('div');
        refBox.className = 'vai-reflection-box';

        const refHead = document.createElement('div');
        refHead.className = 'vai-reflection-header';
        const refTitle = document.createElement('span');
        refTitle.className = 'vai-reflection-title';
        refTitle.textContent = 'بعد قراءة الفصل: توضيح • نقد • ربط مع كتاب آخر';

        const modeWrap = document.createElement('div');
        modeWrap.className = 'vai-reflection-modes';
        [
          { id: 'all', label: 'الكل' },
          { id: 'explain', label: 'توضيح' },
          { id: 'critique', label: 'نقد' },
          { id: 'connect', label: 'ربط بكتاب آخر' }
        ].forEach(m => {
          const mBtn = document.createElement('button');
          mBtn.type = 'button';
          mBtn.className = `vai-mode-pill ${activeMode === m.id ? 'is-active' : ''}`;
          mBtn.textContent = m.label;
          mBtn.addEventListener('click', () => {
            chapterReflectionModes.set(ch.id, m.id);
            renderChaptersList();
          });
          modeWrap.appendChild(mBtn);
        });
        refHead.append(refTitle, modeWrap);
        refBox.appendChild(refHead);

        const refText = document.createElement('p');
        refText.className = 'vai-reflection-text';
        if (isBusyRef) {
          refText.textContent = 'جارٍ كتابة التوضيح والنقد والربط لهذا الفصل...';
        } else if (savedRef?.text) {
          refText.textContent = savedRef.text;
        } else {
          refText.textContent = 'سيُضاف تلقائيًا بعد انتهاء قراءة الفصل، أو يمكنك توليده الآن.';
        }
        refBox.appendChild(refText);

        const refActions = document.createElement('div');
        refActions.className = 'vai-reflection-actions';

        const genBtn = document.createElement('button');
        genBtn.type = 'button';
        genBtn.className = 'vai-outline-btn vai-text-btn';
        genBtn.disabled = isBusyRef;
        genBtn.textContent = savedRef?.text ? 'تحديث التعليق' : 'إنشاء التعليق الآن';
        genBtn.addEventListener('click', async () => {
          await generateChapterReflection(ch, activeMode, { forceRefresh: Boolean(savedRef?.text) });
          renderChaptersList();
        });
        refActions.appendChild(genBtn);

        if (savedRef?.text) {
          const listenRefBtn = document.createElement('button');
          listenRefBtn.type = 'button';
          listenRefBtn.className = 'vai-outline-btn vai-text-btn';
          listenRefBtn.textContent = 'استماع للتعليق';
          listenRefBtn.addEventListener('click', () => {
            primeAudioForMobile();
            speakReplyText(savedRef.text);
          });
          refActions.appendChild(listenRefBtn);
        }

        refBox.appendChild(refActions);
        body.appendChild(refBox);
        card.appendChild(body);
      }

      elChaptersList.appendChild(card);
    });
  }

  function toggleBypassDailyCap() {
    const next = !settings.bypassDailyCap;
    saveSettings({ bypassDailyCap: next });
    setReadStatus(
      next
        ? 'تم تفعيل تجاوز الحد اليومي (مع بقاء السقف الشهري الآمن فعّالًا).'
        : 'تمت إعادة تفعيل الحد اليومي الآمن.'
    );
  }

  function updateDiscussAudioBtn() {
    if (elStopReplyBtn) elStopReplyBtn.hidden = !replyPlaybackActive;
  }

  function setReadStatus(msg) {
    elReadStatus.textContent = msg;
  }

  function updateReadUI() {
    elPlayBtn.innerHTML = icon(playback.isPlaying ? 'pause' : 'play');
    elPlayBtn.title = playback.isPlaying ? 'إيقاف مؤقت' : playback.isPaused ? 'متابعة القراءة' : 'استماع';
    elPlayBtn.setAttribute('aria-label', elPlayBtn.title);
    if (elLiveDot) elLiveDot.classList.toggle('is-playing', playback.isPlaying);
    updateMediaSession(playback.isPlaying);
    if (playback.chunks.length) {
      const idx = Math.min(playback.chunkIndex, playback.chunks.length - 1);
      elChunkCounter.textContent = playback.mode === 'chapter'
        ? `الجزء ${idx + 1} / ${playback.chunks.length}`
        : `مقطع ${idx + 1} / ${playback.chunks.length}`;
      elChunkPreview.textContent = playback.chunks[idx].text;
    } else {
      elChunkCounter.textContent = '';
    }
  }

  function updateDiscussUI() {
    elChatSend.disabled = discussion.busy;
  }

  function renderQuotaUI() {
    const snap = tracker.getSnapshot(Date.now());
    const fmt = n => Number(n || 0).toLocaleString('en-US');
    const bypassed = Boolean(settings.bypassDailyCap);
    const remoteUsage = remoteStatus?.usage;
    const usingGeminiTts = ['gemini-tts', 'gemini-free'].includes(settings.ttsEngine);
    elChirpBar.hidden = settings.ttsEngine === 'gemini-free';

    if (usingGeminiTts && remoteUsage) {
      const isFree = settings.ttsEngine === 'gemini-free';
      const used = Number(isFree ? remoteUsage.geminiFreeTtsDailyRequests : remoteUsage.geminiTtsDailyRequests) || 0;
      const cap = Number(remoteUsage.geminiTtsDailyCap) || 30;
      const pct = Math.min(100, Math.round((used / Math.max(1, cap)) * 100));
      elChirpQuotaText.textContent = isFree
        ? `Gemini المجاني: ${remoteStatus?.geminiTtsAccounts?.projectCount || 0} مشروع — ${fmt(used)} محاولة اليوم؛ حدود Google مستقلة لكل مشروع`
        : remoteStatus?.audioDailyLimitEnabled === false
        ? `Gemini TTS اليوم: ${used} طلب — دون حد يومي داخل التطبيق`
        : bypassed
        ? `Gemini TTS اليوم: ${used} صفحة (الحد اليومي مفتوح)`
        : `Gemini TTS اليوم: ${used} / ${cap} صفحة`;
      elCacheSavedText.textContent = `تم توفير: ${fmt(snap.chirpSavedCacheChars + snap.chirpSavedCleanChars)} حرف`;
      elChirpBar.style.width = `${pct}%`;
    } else {
      const usedM = remoteUsage ? Number(remoteUsage.chirpMonthlyChars) : snap.chirpMonthlyChars;
      const capM = remoteUsage ? Number(remoteUsage.chirpMonthlyCap) : snap.safeMonthlyCap;
      const usedD = remoteUsage ? Number(remoteUsage.chirpDailyChars) : snap.chirpDailyChars;
      const capD = remoteUsage ? Number(remoteUsage.chirpDailyCap) : snap.safeDailyCap;
      const pct = Math.min(100, Math.round((usedM / Math.max(1, capM)) * 100));
      const dailyLabel = remoteStatus?.audioDailyLimitEnabled === false || bypassed ? `${fmt(usedD)} — مفتوح` : `${fmt(usedD)} / ${fmt(capD)}`;
      elChirpQuotaText.textContent = `Chirp 3 HD: ${fmt(usedM)} / ${fmt(capM)} حرف شهريًا — WaveNet: ${fmt(remoteUsage?.wavenetMonthlyChars)} / ${fmt(remoteUsage?.wavenetMonthlyCap || 3600000)} حرف شهريًا`;
      elCacheSavedText.textContent = `تم توفير: ${fmt(snap.chirpSavedCacheChars + snap.chirpSavedCleanChars)} حرف`;
      elChirpBar.style.width = `${pct}%`;
    }

    const gemUsed = remoteUsage ? Number(remoteUsage.geminiDailyRequests) : snap.geminiDailyRequests;
    const gemCap = remoteUsage ? Number(remoteUsage.geminiDailyCap) : snap.geminiDailyCap;
    const discussDailyLabel = bypassed ? `${gemUsed} (الحد اليومي مفتوح)` : `${gemUsed} / ${gemCap} طلب`;
    elDiscussQuotaText.textContent = `استخدام Gemini اليوم: ${discussDailyLabel} (توفير الكاش: ${snap.geminiSavedCacheRequests})`;
    [elBypassDailyBtn, elDiscussBypassBtn].forEach(btn => {
      if (!btn) return;
      btn.classList.toggle('is-active', bypassed);
      btn.setAttribute('aria-pressed', String(bypassed));
      btn.innerHTML = icon(bypassed ? 'check' : 'zap');
      btn.title = bypassed ? 'إلغاء تجاوز الحد اليومي' : 'تجاوز الحد اليومي';
      btn.setAttribute('aria-label', btn.title);
    });
  }

  function appendChatMessage(role, text, fromCache = false) {
    const div = document.createElement('div');
    div.className = `vai-msg ${role === 'user' ? 'vai-msg-user' : 'vai-msg-model'}`;
    div.textContent = text;
    if (role === 'model' && !text.startsWith('يفكّر')) {
      const actions = document.createElement('div');
      actions.className = 'vai-msg-actions';
      const quickGroup = document.createElement('div');
      quickGroup.className = 'vai-msg-quick';
      const quickItems = [
        ['تلخيص', 'لخّص هذه الصفحة في 3 نقاط سريعة.'],
        ['الفكرة', 'ما الفكرة الأساسية التي يريد المؤلف إيصالها هنا؟'],
        ['سؤال', 'اطرح عليّ سؤالًا واحدًا لاختبار فهمي لهذا المقطع.'],
        ['مثال', 'أعطني مثالًا عمليًا يوضح ما ورد في هذه الصفحة.']
      ];
      for (const [label, prompt] of quickItems) {
        const qBtn = document.createElement('button');
        qBtn.type = 'button';
        qBtn.className = 'vai-msg-text-btn';
        qBtn.textContent = label;
        qBtn.addEventListener('click', () => askGemini(prompt, { forceSpeak: discussionSessionActive }));
        quickGroup.appendChild(qBtn);
      }
      actions.appendChild(quickGroup);
      const listenBtn = document.createElement('button');
      listenBtn.type = 'button';
      listenBtn.className = 'vai-secondary-btn';
      listenBtn.innerHTML = icon('volume');
      listenBtn.title = fromCache ? 'استماع (من الكاش)' : 'استماع للرد';
      listenBtn.setAttribute('aria-label', listenBtn.title);
      listenBtn.addEventListener('click', () => speakReplyText(text));
      actions.appendChild(listenBtn);
      div.appendChild(actions);
    }
    elChatLog.appendChild(div);
    elChatLog.scrollTop = elChatLog.scrollHeight;
    return div;
  }

  function switchTab(tabName) {
    if (window.ReaderSettings && (tabName === 'settings' || tabName === 'discuss')) { window.ReaderSettings.open(tabName === 'settings' ? 'services' : 'discuss', tabName === 'discuss'); return; }
    if (tabName === 'discuss' && playback.isPlaying) {
      pauseReading();
    }
    dock.classList.toggle('is-expanded', true);
    dock.querySelectorAll('.vai-tab').forEach(btn => {
      const active = btn.dataset.vaiTab === tabName;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    dock.querySelectorAll('.vai-panel').forEach(panel => {
      panel.hidden = panel.dataset.vaiPanel !== tabName;
    });
    if (tabName === 'read') refreshCachedKeysAndChapters();
    if (tabName === 'settings') populateSettingsForm();
    if (tabName === 'discuss' && matchMedia('(pointer: fine)').matches) elChatInput.focus({ preventScroll: true });
  }

  function populateSettingsForm() {
    document.querySelector('#vai-set-proxy').value = settings.proxyUrl || '';
    document.querySelector('#vai-set-tts-key').value = settings.googleTtsApiKey || '';
    document.querySelector('#vai-set-gemini-key').value = settings.geminiApiKey || '';
    document.querySelector('#vai-set-engine').value = settings.ttsEngine || 'auto';
    document.querySelector('#vai-set-wavenet-voice').value = settings.wavenetVoice || 'ar-XA-Wavenet-B';
    document.querySelector('#vai-set-voice').value = settings.chirpVoice;
    document.querySelector('#vai-set-model').value = settings.geminiModel;
    document.querySelector('#vai-set-rate').value = settings.speakingRate;
    document.querySelector('#vai-rate-label').textContent = `${Number(settings.speakingRate).toFixed(2)}x`;
    document.querySelector('#vai-set-autoturn').checked = !!settings.autoTurnPage;
    document.querySelector('#vai-set-auto-reflection').checked = settings.autoChapterReflection !== false;
    document.querySelector('#vai-set-reflection-mode').value = settings.chapterReflectionMode || 'all';
    document.querySelector('#vai-set-auto-next-ch').checked = settings.autoNextChapter !== false;
    document.querySelector('#vai-set-concise').checked = !!settings.conciseDiscussion;
    document.querySelector('#vai-set-speak-reply').checked = !!settings.speakDiscussionReplies;
  }

  function openDock(tabName = 'read') {
    if (window.ReaderSettings && (tabName === 'settings' || tabName === 'discuss')) { window.ReaderSettings.open(tabName === 'settings' ? 'services' : 'discuss', tabName === 'discuss'); return; }
    dock.hidden = false;
    renderQuotaUI();
    refreshRemoteStatus();
    refreshCachedKeysAndChapters();
    switchTab(tabName);
    const panel = document.getElementById('reader-tools-panel');
    if (panel) panel.hidden = true;
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && playback.isPlaying && playback.chunks[playback.chunkIndex]) {
      syncVisualPageToChunk(playback.chunks[playback.chunkIndex]);
    }
  });

  // --- Wire Events ---
  dock.querySelectorAll('.vai-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.vaiTab));
  });
  dock.querySelector('#vai-close-btn').addEventListener('click', () => {
    pauseReading();
    dock.hidden = true;
  });
  dock.querySelector('#vai-play-btn').addEventListener('click', togglePlayPause);
  dock.querySelector('#vai-stop-btn').addEventListener('click', () => stopReading(true));
  dock.querySelector('#vai-prev-chunk').addEventListener('click', () => {
    if (!playback.chunks.length) loadCurrentPageChunks();
    playback.chunkIndex = Math.max(0, playback.chunkIndex - 1);
    prefetchGate.reset();
    stopAudioHardware();
    playback.isPlaying = true;
    playback.isPaused = false;
    playCurrentChunk();
  });
  dock.querySelector('#vai-next-chunk').addEventListener('click', () => {
    if (!playback.chunks.length) loadCurrentPageChunks();
    playback.chunkIndex = Math.min(playback.chunks.length - 1, playback.chunkIndex + 1);
    prefetchGate.reset();
    stopAudioHardware();
    playback.isPlaying = true;
    playback.isPaused = false;
    playCurrentChunk();
  });
  dock.querySelector('#vai-switch-to-discuss').addEventListener('click', () => switchTab('discuss'));
  dock.querySelector('#vai-switch-to-read').addEventListener('click', () => {
    stopReplyAudio();
    switchTab('read');
  });
  if (elStopReplyBtn) elStopReplyBtn.addEventListener('click', stopReplyAudio);
  if (elBypassDailyBtn) elBypassDailyBtn.addEventListener('click', toggleBypassDailyCap);
  if (elDiscussBypassBtn) elDiscussBypassBtn.addEventListener('click', toggleBypassDailyCap);

  dock.querySelectorAll('.vai-chip').forEach(chip => {
    chip.addEventListener('click', () => askGemini(chip.dataset.vaiPrompt));
  });
  dock.querySelector('#vai-chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = elChatInput.value;
    elChatInput.value = '';
    askGemini(val);
  });

  document.querySelector('#vai-set-rate').addEventListener('input', (e) => {
    document.querySelector('#vai-rate-label').textContent = `${Number(e.target.value).toFixed(2)}x`;
  });
  document.querySelector('#vai-save-settings').addEventListener('click', () => {
    saveSettings({
      proxyUrl: document.querySelector('#vai-set-proxy').value.trim(),
      googleTtsApiKey: document.querySelector('#vai-set-tts-key').value.trim(),
      geminiApiKey: document.querySelector('#vai-set-gemini-key').value.trim(),
      ttsEngine: document.querySelector('#vai-set-engine').value,
      wavenetVoice: document.querySelector('#vai-set-wavenet-voice').value,
      chirpVoice: document.querySelector('#vai-set-voice').value,
      geminiModel: document.querySelector('#vai-set-model').value,
      speakingRate: Number(document.querySelector('#vai-set-rate').value) || 1,
      autoTurnPage: document.querySelector('#vai-set-autoturn').checked,
      autoChapterReflection: document.querySelector('#vai-set-auto-reflection').checked,
      chapterReflectionMode: document.querySelector('#vai-set-reflection-mode').value,
      autoNextChapter: document.querySelector('#vai-set-auto-next-ch').checked,
      conciseDiscussion: document.querySelector('#vai-set-concise').checked,
      speakDiscussionReplies: document.querySelector('#vai-set-speak-reply').checked
    });
    bookStructure = null;
    refreshCachedKeysAndChapters();
    setReadStatus('تم حفظ الإعدادات بنجاح.');
    if (!window.ReaderSettings?.isOpen) switchTab('read');
  });
  if (elBatchConvertBtn) {
    elBatchConvertBtn.addEventListener('click', () => startBatchConversion('book'));
  }
  document.querySelector('#vai-clear-cache').addEventListener('click', async () => {
    await cacheClearAll();
    cachedAudioKeys = new Set();
    renderBatchProgressUI();
    renderChaptersList();
    setReadStatus('تم مسح الذاكرة المؤقتة للصوت.');
  });
  document.querySelector('#vai-clear-chat').addEventListener('click', () => {
    discussion.history = [];
    discussion.cache.clear();
    elChatLog.innerHTML = '';
  });

  // Wire toolbar entry buttons in index.html
  const btnRead = document.getElementById('btn-voice-read');
  const btnDiscuss = document.getElementById('btn-gemini-discuss');
  if (btnRead) btnRead.addEventListener('click', () => openDock('read'));
  if (btnDiscuss) btnDiscuss.addEventListener('click', () => openDock('discuss'));

  // Sync chapter reader automatically when user navigates into a new chapter while reading
  let lastSyncedReadingChapterId = null;
  window.addEventListener('reader-progress-changed', () => {
    if (playback.isPaused && playback.mode === 'page' && playback.pageNumber !== app.state.currentPage) {
      playback.chunks = [];
      playback.chunkIndex = 0;
      prefetchGate.reset();
    }
    if (!playback.isPlaying) {
      const curTitle = app.state.currentChapterTitle;
      const structure = buildActiveBookChapters();
      const matched = structure.chapters.find(ch => ch.title === curTitle);
      if (matched && matched.id !== lastSyncedReadingChapterId) {
        lastSyncedReadingChapterId = matched.id;
        applyChapterReader(matched);
      }
    }
  });

  renderQuotaUI();
  await refreshCachedKeysAndChapters();
  window.ReaderVoice = {
    async *editionSources({cacheOnly=false,signal,inspect=false}={}) {
      for(const chapter of buildActiveBookChapters().chapters){
        for(const [partIndex,part] of chapter.parts.entries()){if(signal?.aborted)throw new DOMException('Aborted','AbortError');yield {chapterNumber:chapter.index+1,paragraphNumber:partIndex+1,id:part.id,title:chapter.title,kind:'قراءة',text:part.text,voice:chapter.reader?.id};}
        const text=await generateChapterReflection(chapter,'all',{cacheOnly,signal,freeTierOnly:true});
        if(!text && !cacheOnly)throw Error(`تعذر تجهيز نقاش «${chapter.title}». حُفظ ما اكتمل، ويمكن استئناف الصناعة.`);
        if(inspect&&!text)yield {chapterNumber:chapter.index+1,paragraphNumber:chapter.parts.length,kind:'نقاش',missing:true,title:chapter.title};
        if(text)yield {chapterNumber:chapter.index+1,paragraphNumber:chapter.parts.length,id:`${chapter.id}-discussion`,title:chapter.title,kind:'نقاش',text:Core.cleanReplyForSpeech(text),voice:Core.getDiscussionReader(chapter.reader?.id)?.id};
      }
    },
    async synthesizeEditionSource(source,{cacheOnly=false,signal,probeOnly=false}={}) {
      const voiceId=source.voice||settings.chirpVoice||Core.CHIRP3_VOICES[0].id,geminiVoice=voiceId.replace(/^ar-XA-Chirp3-HD-/,''),reader=Core.CHIRP3_VOICES.find(v=>v.id===voiceId),wave=reader?.wavenetId||settings.wavenetVoice||'ar-XA-Wavenet-B',rate=Number(settings.speakingRate)||1;
      const results=[];
      for(const text of Core.splitForSingleTtsRequest(source.text,Core.LIMITS.TTS_SINGLE_REQUEST_MAX_CHARS)){
        if(signal?.aborted)throw new DOMException('Aborted','AbortError');
        if(cacheOnly&&probeOnly){if(!(await findArchivedCandidates(text,signal,{voice:voiceId,wavenetVoice:wave})).length)throw Object.assign(Error('الصوت غير محفوظ'),{status:404});continue;}
        const saved=await recoverArchivedSlice(text,signal,{voice:voiceId,wavenetVoice:wave});
        if(!saved&&cacheOnly)throw Object.assign(Error('الصوت غير محفوظ'),{status:404});
        results.push(saved||await synthesizeSelectedEngine(text,signal,{voice:voiceId,forceEngine:'gemini-free',freeTierOnly:true}));
      }
      if(cacheOnly&&probeOnly)return {cached:true};
      return {blob:await concatAudioBlobs(results.map(result=>result.blob)),source:results.some(result=>result.source==='network')?'network':'cloud-cache',engine:results[0]?.engine,voice:results[0]?.voice||voiceId};
    },
    get archive(){return remoteStatus?.audioArchive||null;},
    findUnitForBlock(blockIndex) {
      if (!Number.isInteger(blockIndex) || blockIndex < 0) return null;
      const structure = buildActiveBookChapters();
      for (const ch of structure.chapters) {
        const idx = ch.parts.findIndex(part => part.blockIndexes.includes(blockIndex));
        if (idx >= 0) {
          const part = ch.parts[idx];
          return {
            chapterId: ch.id,
            chapterNumber: (ch.index || 0) + 1,
            chapterTitle: ch.title,
            reader: ch.reader || null,
            partIndex: idx,
            partNumber: idx + 1,
            partCount: ch.parts.length,
            wordCount: part.wordCount,
            estimatedMinutes: part.estimatedMinutes,
            blockIndexes: [...part.blockIndexes],
            cached: isPartCachedLocally(part, ch.reader)
          };
        }
      }
      return null;
    },
    playFromBlock(blockIndex) {
      if (!Number.isInteger(blockIndex) || blockIndex < 0) return false;
      const chapter = buildActiveBookChapters().chapters.find(ch => ch.parts.some(part => part.blockIndexes.includes(blockIndex)));
      if (!chapter) return false;
      const index = chapter.parts.findIndex(part => part.blockIndexes.includes(blockIndex));
      // Play the exact canonical audio unit containing blockIndex (no overlapping slices)
      playChapter(chapter.id, index, 0);
      return true;
    },
    populateSettingsForm,
    resolveChapterId(id) { const chapter = buildActiveBookChapters().chapters.find(ch => ch.id === id || ch.mergedChapterIds?.includes(id)); return chapter?.id || id; },
    refreshStatus: () => refreshRemoteStatus(true),
    get quota() {
      const local = tracker.getSnapshot(Date.now());
      const usage = remoteStatus?.usage;
      const now = new Date();
      const dailyReset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
      const monthlyReset = new Date(Date.UTC(new Date(now.getTime() - 8 * 3600000).getUTCFullYear(), new Date(now.getTime() - 8 * 3600000).getUTCMonth() + 1, 1, 8));
      return { usage: usage || null, local, updatedAt: remoteStatusAt, stale: remoteStatusError || !remoteStatusAt || Date.now() - remoteStatusAt > 120000,
        persistent: remoteStatus?.kvPersistent === true, configured: remoteStatus?.secretsConfigured || null,
        geminiFree: remoteStatus?.geminiTtsAccounts || null, freeGeminiSelected: settings.ttsEngine === 'gemini-free',
        audioDailyLimitEnabled: remoteStatus?.audioDailyLimitEnabled !== false, bypassDaily: true, dailyReset: dailyReset.toISOString(), monthlyReset: monthlyReset.toISOString(),
        batch: { running: batchState.running, total: batchState.totalParts, completed: batchState.completedParts, generated: batchState.newlyConverted, current: batchState.currentLabel } };
    },
    getChapterParts(chapterId) {
      const chapter = buildActiveBookChapters().chapters.find(ch => ch.id === chapterId || ch.mergedChapterIds?.includes(chapterId));
      return chapter ? chapter.parts.map((part, index) => ({ index, number: index + 1, id: part.id, text: part.text, wordCount: part.wordCount || Core.countWords(part.text), estimatedMinutes: part.estimatedMinutes || Math.max(0.5, Math.round(((part.wordCount || Core.countWords(part.text)) / Core.LIMITS.WORDS_PER_MINUTE) * 10) / 10), preview: part.text.replace(/\s+/g, ' ').trim().slice(0, 110), blockIndexes: [...part.blockIndexes], cached: isPartCachedLocally(part, chapter.reader) })) : [];
    },
    getChapterReader(chapterId) {
      const chapter = buildActiveBookChapters().chapters.find(ch => ch.id === chapterId || ch.mergedChapterIds?.includes(chapterId));
      return chapter?.reader || null;
    },
    get chapters() { return buildActiveBookChapters().chapters.map(ch => ({ id: ch.id, title: ch.title, reader: ch.reader || null, parts: ch.parts.length, cached: ch.parts.filter(p => isPartCachedLocally(p, ch.reader)).length })); },
    get snapshot() {
      const activeCh = playback.chapterId ? buildActiveBookChapters().chapters.find(c => c.id === playback.chapterId) : null;
      const reader = activeCh?.reader || Core.CHIRP3_VOICES.find(v => v.id === settings.chirpVoice) || Core.CHIRP3_VOICES[0];
      const discussionReader = Core.getDiscussionReader(reader.id);
      return { blockIndexes: [...(playback.chunks[playback.chunkIndex]?.blockIndexes || [])], startBlock: playback.chunkIndex === playback.startBlockPart ? playback.startBlock : null, chapterId: playback.chapterId, part: playback.chunkIndex, playing: playback.isPlaying, paused: playback.isPaused, replyLoading, replyPlaying: replyPlaybackActive && !replyLoading, inDiscussion: discussionSessionActive, readerName: reader.name, discussionReaderName: discussionReader.name, text: playback.chunks[playback.chunkIndex]?.text || '', phase: playbackPhase, source: audioDelivery, storageAvailable: audioStorageAvailable, time: activeAudio?.currentTime || pendingPlaybackOffset || 0, duration: Number.isFinite(activeAudio?.duration) ? activeAudio.duration : 0, status: elReadStatus.textContent };
    },
    discussAndSpeak(questionText, options = {}) {
      discussionSessionActive = true;
      notifyVoiceState();
      return askGemini(questionText, { ...options, forceSpeak: true });
    },
    replayLastReply() { if (lastReplyText) return speakReplyText(lastReplyText); },
    exitDiscussionMode,
    stopReplyAudio,
    pause: pauseReading,
    get playbackRate() { return sharedAudio.playbackRate; },
    seekWhenReady(time) { pendingPlaybackOffset = Math.max(0, Number(time) || 0); },
    seek(time) { if (activeAudio && Number.isFinite(activeAudio.duration)) activeAudio.currentTime = Math.max(0, Math.min(activeAudio.duration, time)); },
    setPlaybackRate(rate) { sharedAudio.playbackRate = rate; sharedAudio.defaultPlaybackRate = rate; },
    openDock, switchTab, stopReading, togglePlayPause, playChapter, openChapter, startBatchConversion };
  window.dispatchEvent(new Event('reader-voice-ready'));
})();
