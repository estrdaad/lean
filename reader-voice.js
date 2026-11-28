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
      ttsEngine: 'auto',                  // 'auto' (Chirp 3 -> Gemini TTS) | 'chirp3' | 'gemini-tts'
      chirpVoice: Core.CHIRP3_VOICES[0].id,
      geminiModel: Core.GEMINI_MODELS[0].id,
      speakingRate: 1.0,
      chirpMonthlyCap: Core.LIMITS.CHIRP3_SAFE_MONTHLY_CAP,
      chirpDailyCap: Core.LIMITS.CHIRP3_SAFE_DAILY_CAP,
      geminiDailyCap: Core.LIMITS.GEMINI_SAFE_DAILY_REQUESTS,
      bypassDailyCap: false,              // Allows exceeding daily cap while preserving monthly $0 cap
      autoTurnPage: true,
      conciseDiscussion: false,           // Expanded in-depth discussion replies by default
      speakDiscussionReplies: true,       // Automatically synthesize & speak discussion replies
      autoChapterReflection: true,        // Automatically generate & speak clarification/critique/book link after each chapter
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
  function openCacheDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          const store = db.createObjectStore(DB_STORE, { keyPath: 'key' });
          store.createIndex('touchedAt', 'touchedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  async function cacheGetAudio(key) {
    const db = await openCacheDB();
    if (!db) return null;
    const rec = await new Promise((resolve) => {
      try {
        const tx = db.transaction(DB_STORE, 'readwrite');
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
    if (!db || !blob) return;
    let bytes;
    try {
      bytes = new Uint8Array(await blob.arrayBuffer());
    } catch {
      return;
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
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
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

  // --- Live Cloudflare KV Status Sync ---
  let remoteStatus = null;
  async function refreshRemoteStatus() {
    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    if (!proxyBase) return;
    try {
      const res = await fetch(`${proxyBase}/status`, { cache: 'no-store' });
      if (!res.ok) return;
      remoteStatus = await res.json();
      renderQuotaUI();
    } catch {}
  }

  // --- Audio Synthesis Backends (Chirp 3 HD + Free Browser Fallback) ---
  let sharedAudio = document.createElement('audio');
  sharedAudio.preload = 'auto';
  sharedAudio.setAttribute('playsinline', '');
  sharedAudio.hidden = true;
  document.body.appendChild(sharedAudio);

  // Silent looping keep-alive track so iOS Safari never suspends background audio between chunks on lock screen
  let keepAliveAudio = document.createElement('audio');
  keepAliveAudio.preload = 'auto';
  keepAliveAudio.loop = true;
  keepAliveAudio.volume = 0.01;
  keepAliveAudio.setAttribute('playsinline', '');
  keepAliveAudio.hidden = true;
  document.body.appendChild(keepAliveAudio);

  let audioCtx = null;
  let activeWebAudioSource = null;
  let activeAudio = null;
  let activeAudioUrl = null;
  let activeAbort = null;
  const PREFETCH_AHEAD = 2;
  const prefetchGate = Core.createPrefetchGate({
    requiredConsecutive: 3,
    windowMs: 10 * 60 * 1000
  });
  let prefetchAbort = null;
  let prefetchChain = Promise.resolve();
  let prefetchMap = new Map(); // prefetchKey -> Promise<{ blob, source, engine } | null>

  function makePrefetchKey(text) {
    return Core.makeAudioCacheKey(settings.ttsEngine || 'auto', settings.chirpVoice, settings.speakingRate, text);
  }

  async function normalizeAudioBlob(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const isRiff = bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
    const isMp3 = bytes.length >= 3 && ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
    const type = isRiff ? 'audio/wav' : (isMp3 ? 'audio/mpeg' : (blob.type || 'audio/wav'));
    return { blob: new Blob([bytes], { type }), buffer: buf };
  }

  function playBufferWithWebAudio(arrayBuffer) {
    return new Promise((resolve, reject) => {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return reject(new Error('المتصفح لا يدعم تشغيل هذا الملف الصوتي.'));
      if (!audioCtx) audioCtx = new Ctx();
      audioCtx.resume().catch(() => {});
      audioCtx.decodeAudioData(arrayBuffer.slice(0), (decoded) => {
        const src = audioCtx.createBufferSource();
        src.buffer = decoded;
        src.connect(audioCtx.destination);
        activeWebAudioSource = src;
        src.onended = () => {
          if (activeWebAudioSource === src) activeWebAudioSource = null;
          resolve();
        };
        src.start(0);
      }, () => reject(new Error('تعذّر فك ترميز المقطع الصوتي.')));
    });
  }

  async function playBlobReliably(rawBlob) {
    const { blob, buffer } = await normalizeAudioBlob(rawBlob);
    if (activeAudioUrl) URL.revokeObjectURL(activeAudioUrl);
    activeAudioUrl = URL.createObjectURL(blob);
    activeAudio = sharedAudio;
    activeAudio.muted = false;
    activeAudio.src = activeAudioUrl;
    try {
      await new Promise((resolve, reject) => {
        activeAudio.onended = resolve;
        activeAudio.onerror = () => reject(new Error('AUDIO_ELEMENT_ERROR'));
        const p = activeAudio.play();
        if (p && typeof p.then === 'function') {
          p.then(() => updateMediaSession(true)).catch(reject);
        } else {
          updateMediaSession(true);
        }
      });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      // Only fall back to Web Audio API if HTMLAudioElement itself failed to decode
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      await playBufferWithWebAudio(buffer);
    }
  }

  function updateMediaSession(isPlayingNow) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    try {
      const book = window.BookLibrary.activeBook || {};
      navigator.mediaSession.metadata = new MediaMetadata({
        title: app.state.currentChapterTitle || book.title || 'مكتبة القراءة',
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
      navigator.mediaSession.setActionHandler('stop', () => stopReading(false));
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        if (!playback.chunks.length) return;
        playback.chunkIndex = Math.min(playback.chunks.length - 1, playback.chunkIndex + 1);
        prefetchGate.reset();
        stopAudioHardware();
        playback.isPlaying = true;
        playback.isPaused = false;
        startKeepAlive();
        playCurrentChunk();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        if (!playback.chunks.length) return;
        playback.chunkIndex = Math.max(0, playback.chunkIndex - 1);
        prefetchGate.reset();
        stopAudioHardware();
        playback.isPlaying = true;
        playback.isPaused = false;
        startKeepAlive();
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
    if (status === 429 && isGemini) {
      msg = 'تم بلوغ حد الاستخدام المؤقت لـ Gemini TTS (429). انتظر دقيقة ثم أعد المحاولة، أو أضف مفتاح Google Cloud TTS (Chirp 3 HD) من الإعدادات.';
    } else if (status === 429) {
      msg = `تم بلوغ حد الاستخدام الآمن لـ ${engineLabel} (429).`;
    } else {
      const detail = parsed?.detail || parsed?.error || errText.slice(0, 140);
      msg = `خطأ ${engineLabel} (${status}): ${detail}`;
    }
    const err = new Error(msg);
    err.code = status === 429 ? 'QUOTA_GUARD' : 'API_ERROR';
    err.alreadyTriedGemini = isGemini;
    return err;
  }

  async function synthesizeChirp3(text, signal, opts = {}) {
    const voice = settings.chirpVoice || Core.CHIRP3_VOICES[0].id;
    const rate = Number(settings.speakingRate) || 1.0;
    const cacheKey = Core.makeAudioCacheKey('chirp3-v3', voice, rate, text);

    const cached = await cacheGetAudio(cacheKey);
    if (cached) {
      persistQuota(tracker.recordChirpCacheHit(text.length));
      renderQuotaUI();
      return { blob: cached, source: 'cache', engine: 'chirp3' };
    }

    const bypassDaily = Boolean(opts.bypassDailyCap || settings.bypassDailyCap);
    const check = tracker.canSpendChirp(text.length, Date.now(), !bypassDaily);
    if (!check.allowed) {
      const err = new Error(
        check.reason === 'monthly_cap'
          ? 'تم بلوغ الحد الشهري الآمن لـ Chirp 3 HD.'
          : 'تم بلوغ الحد اليومي الآمن لتوزيع الاستخدام على الشهر.'
      );
      err.code = 'QUOTA_GUARD';
      throw err;
    }

    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (settings.googleTtsApiKey || '').trim();
    if (!proxyBase && !apiKey) {
      const err = new Error('لم يتم إدخال مفتاح Google Cloud TTS أو رابط الوسيط بعد.');
      err.code = 'NO_CREDENTIALS';
      throw err;
    }

    let response;
    if (proxyBase) {
      response = await fetch(`${proxyBase}/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice, speakingRate: rate, bypassDailyCap: bypassDaily }),
        signal
      });
    } else {
      response = await fetch(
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
      throw formatTtsError('Chirp 3 HD', response.status, errText, response.headers.get('x-tts-engine'));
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

    const servedEngine = response.headers.get('x-tts-engine') === 'gemini-tts' ? 'gemini-tts' : 'chirp3';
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
    await cachePutAudio(cacheKey, blob);
    cachedAudioKeys.add(cacheKey);
    return { blob, source: fromCloudCache ? 'cloud-cache' : 'network', engine: servedEngine };
  }

  async function synthesizeGeminiTts(text, signal, opts = {}) {
    const voice = (settings.chirpVoice || Core.CHIRP3_VOICES[0].id).replace(/^ar-XA-Chirp3-HD-/, '');
    const cacheKey = Core.makeAudioCacheKey('gemini-tts-v3', voice, 1.0, text);

    const cached = await cacheGetAudio(cacheKey);
    if (cached) {
      persistQuota(tracker.recordChirpCacheHit(text.length));
      renderQuotaUI();
      return { blob: cached, source: 'cache', engine: 'gemini-tts' };
    }

    const bypassDaily = Boolean(opts.bypassDailyCap || settings.bypassDailyCap);
    const proxyBase = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (settings.geminiApiKey || '').trim();
    if (!proxyBase && !apiKey) {
      const err = new Error('لم يتم إعداد مفتاح Gemini أو الوسيط السحابي.');
      err.code = 'NO_CREDENTIALS';
      throw err;
    }

    let response;
    if (proxyBase) {
      response = await fetch(`${proxyBase}/tts-gemini`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice, bypassDailyCap: bypassDaily }),
        signal
      });
    } else {
      response = await fetch(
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
    await cachePutAudio(cacheKey, blob);
    cachedAudioKeys.add(cacheKey);
    return { blob, source: fromCloudCache ? 'cloud-cache' : 'network', engine: 'gemini-tts' };
  }

  async function synthesizeSelectedEngine(text, signal, opts = {}) {
    const mode = settings.ttsEngine || 'auto';
    if (mode === 'gemini-tts') return synthesizeGeminiTts(text, signal, opts);
    if (mode === 'chirp3') return synthesizeChirp3(text, signal, opts);
    try {
      return await synthesizeChirp3(text, signal, opts);
    } catch (err) {
      if (err.name === 'AbortError' || err.alreadyTriedGemini) throw err;
      return synthesizeGeminiTts(text, signal, opts);
    }
  }

  // --- Chapter-Based Audio Structure, Local Readiness & Batch Conversion ---
  let cachedAudioKeys = new Set();
  let bookStructure = null;
  let bookStructureSignature = '';
  let expandedChapterId = null;
  const chapterReflectionModes = new Map(); // chapterId -> 'all' | 'explain' | 'critique' | 'connect'
  const chapterReflectionBusy = new Set();

  function getActiveChunkOptions() {
    const useFullPageChunks = settings.ttsEngine === 'gemini-tts' || (settings.ttsEngine !== 'chirp3' && !settings.googleTtsApiKey);
    return useFullPageChunks
      ? { targetChars: Core.LIMITS.GEMINI_TTS_TARGET_CHARS, maxChars: Core.LIMITS.GEMINI_TTS_MAX_CHARS }
      : { targetChars: 1100, maxChars: 1800 };
  }

  function isPartCachedLocally(part) {
    if (!part || !part.text) return false;
    const voice = settings.chirpVoice || Core.CHIRP3_VOICES[0].id;
    const rate = Number(settings.speakingRate) || 1.0;
    const chirpKey = Core.makeAudioCacheKey('chirp3-v3', voice, rate, part.text);
    const geminiVoice = voice.replace(/^ar-XA-Chirp3-HD-/, '');
    const geminiKey = Core.makeAudioCacheKey('gemini-tts-v3', geminiVoice, 1.0, part.text);
    return cachedAudioKeys.has(chirpKey) || cachedAudioKeys.has(geminiKey);
  }

  function buildActiveBookChapters(force = false) {
    const book = window.BookLibrary.activeBook || {};
    const chunkOpts = getActiveChunkOptions();
    const sig = `${book.id || ''}|${settings.ttsEngine}|${chunkOpts.targetChars}|${chunkOpts.maxChars}|${article.childElementCount}`;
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
        .map((el, i) => ({ blockIndex: i, text: extractCleanBlockText(el).trim() }))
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
          preamble.push({ blockIndex: i, text });
        } else {
          buckets[currentAnchorIdx].paragraphs.push({ blockIndex: i, text });
        }
      }

      if (preamble.length) {
        rawChapters.push({ id: 'book-preamble', title: 'تمهيد الكتاب', paragraphs: preamble });
      }
      for (const b of buckets) {
        if (b.paragraphs.length) rawChapters.push(b);
      }
    }

    bookStructure = Core.buildChapterSegments(rawChapters, chunkOpts);
    bookStructureSignature = sig;
    return bookStructure;
  }

  async function refreshCachedKeysAndChapters() {
    cachedAudioKeys = await cacheGetAllKeys();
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
        batchState.currentLabel = `${part.chapterTitle} — الجزء ${part.partNumber} من ${part.partCount}`;

        if (isPartCachedLocally(part)) {
          batchState.completedParts += 1;
          renderBatchProgressUI();
          continue;
        }

        setReadStatus(`جارٍ التحويل: ${batchState.currentLabel} (${i + 1} / ${queue.length})`);
        renderBatchProgressUI();

        let attempts = 0;
        let done = false;
        while (!done && batchState.running && !signal.aborted) {
          try {
            const res = await synthesizeSelectedEngine(part.text, signal, { bypassDailyCap: true });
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
            if (isRateLimit && attempts <= 3) {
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

    chapterReflectionBusy.add(chapter.id);
    renderChaptersList();
    setReadStatus(`جارٍ إعداد التوضيح والنقد والربط لفصل «${chapter.title}»...`);

    try {
      let response;
      if (proxyBase) {
        response = await fetch(`${proxyBase}/discuss`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: settings.geminiModel, payload, bypassDailyCap: Boolean(settings.bypassDailyCap || options.autoTriggered) })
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
      playChapter(nextChapter.id, 0);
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

  function stopAudioHardware() {
    if (activeAbort) { activeAbort.abort(); activeAbort = null; }
    if (prefetchAbort) { prefetchAbort.abort(); prefetchAbort = null; }
    if (activeWebAudioSource) {
      try { activeWebAudioSource.onended = null; activeWebAudioSource.stop(); } catch {}
      activeWebAudioSource = null;
    }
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
    stopKeepAlive();
    prefetchMap.clear();
    prefetchChain = Promise.resolve();
  }

  function stopReading(resetPosition = false) {
    playback.isPlaying = false;
    playback.isPaused = false;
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
    stopKeepAlive();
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
    startKeepAlive();
    if (activeAudio && activeAudio.paused && activeAudio.src) {
      activeAudio.play().catch(() => playCurrentChunk());
      updateReadUI();
      renderChaptersList();
      return;
    }
    playCurrentChunk();
  }

  function playChapter(chapterId, startPartIndex = 0) {
    primeAudioForMobile();
    openDock('read');
    const structure = buildActiveBookChapters();
    const chapter = structure.chapters.find(c => c.id === chapterId) || structure.chapters[0];
    if (!chapter || !chapter.parts.length) {
      setReadStatus('لا يوجد نص مقروء في هذا الفصل.');
      return;
    }
    stopAudioHardware();
    prefetchGate.reset();
    playback.mode = 'chapter';
    playback.chapterId = chapter.id;
    playback.chapterIndex = chapter.index;
    playback.chapterTitle = chapter.title;
    playback.chunks = chapter.parts;
    playback.chunkIndex = Math.max(0, Math.min(chapter.parts.length - 1, startPartIndex));
    playback.lastBlockIndex = chapter.parts[chapter.parts.length - 1]?.blockIndexes?.slice(-1)[0] ?? -1;
    playback.pageNumber = app.state.currentPage;
    playback.isPlaying = true;
    playback.isPaused = false;
    expandedChapterId = chapter.id;
    startKeepAlive();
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

    // Prune stale prefetch entries outside the active lookahead window
    const keepKeys = new Set();
    for (let offset = 0; offset <= aheadCount; offset++) {
      const idx = playback.chunkIndex + offset;
      if (idx < playback.chunks.length) keepKeys.add(makePrefetchKey(playback.chunks[idx].text));
    }
    for (const k of prefetchMap.keys()) {
      if (!keepKeys.has(k)) prefetchMap.delete(k);
    }

    if (!prefetchAbort || prefetchAbort.signal.aborted) {
      prefetchAbort = new AbortController();
    }
    const signal = prefetchAbort.signal;

    for (let offset = 1; offset <= aheadCount; offset++) {
      const nextIdx = playback.chunkIndex + offset;
      if (nextIdx >= playback.chunks.length) break;
      const nextText = playback.chunks[nextIdx].text;
      const key = makePrefetchKey(nextText);
      if (prefetchMap.has(key)) continue;

      const task = prefetchChain.then(async () => {
        if (signal.aborted || !playback.isPlaying) return null;
        try {
          const res = await synthesizeSelectedEngine(nextText, signal);
          if (res && res.source === 'network' && res.engine === 'gemini-tts' && !signal.aborted) {
            await new Promise(r => setTimeout(r, 1200));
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

    const chunk = playback.chunks[playback.chunkIndex];
    syncVisualPageToChunk(chunk);
    updateReadUI();
    renderChaptersList();

    try {
      activeAbort = new AbortController();
      const key = makePrefetchKey(chunk.text);
      const pendingPrefetch = prefetchMap.get(key);
      if (!pendingPrefetch) setReadStatus('جارٍ تجهيز الصوت...');
      const result = (pendingPrefetch && (await pendingPrefetch)) || (await synthesizeSelectedEngine(chunk.text, activeAbort.signal));
      prefetchMap.delete(key);
      if (!playback.isPlaying) return;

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

      // Keep 2 upcoming clips prepared in cloud storage & local cache only after 3 consecutive clips within 10 min
      if (prefetchGate.isUnlocked()) {
        prefetchUpcomingChunks(PREFETCH_AHEAD);
      }
      refreshRemoteStatus();
      await playBlobReliably(result.blob);
      if (!playback.isPlaying) return;
      prefetchGate.recordCompletedClip();
      playback.chunkIndex += 1;
      playCurrentChunk();
    } catch (err) {
      if (err.name === 'AbortError' || !playback.isPlaying) return;
      stopReading(false);
      setReadStatus(err.message);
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
      if (text) batch.push({ blockIndex: i, text });
    }
    const useFullPageChunks = settings.ttsEngine === 'gemini-tts' || (settings.ttsEngine !== 'chirp3' && !settings.googleTtsApiKey);
    const chunkOpts = useFullPageChunks
      ? { targetChars: Core.LIMITS.GEMINI_TTS_TARGET_CHARS, maxChars: Core.LIMITS.GEMINI_TTS_MAX_CHARS }
      : { targetChars: Core.LIMITS.CHUNK_TARGET_CHARS, maxChars: Core.LIMITS.CHUNK_MAX_CHARS };
    const { chunks, totalSavedByClean } = Core.chunkParagraphs(batch, chunkOpts);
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
    if (!settings.autoTurnPage || document.hidden || !chunk?.blockIndexes?.length) return;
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
    if (playback.isPaused && playback.pageNumber === app.state.currentPage && playback.chunks.length) {
      resumeReading();
      return;
    }
    stopAudioHardware();
    prefetchGate.reset();
    loadCurrentPageChunks();
    if (!playback.chunks.length) {
      setReadStatus('لا يوجد نص مقروء في هذه الصفحة.');
      return;
    }
    playback.isPlaying = true;
    playback.isPaused = false;
    startKeepAlive();
    playCurrentChunk();
  }

  // --- Discussion Mode (Gemini Free Tier) ---
  const discussion = {
    history: [],
    cache: new Map(), // hash(bookId+excerpt+question) -> reply text
    busy: false
  };

  async function askGemini(questionText) {
    const q = String(questionText || '').trim();
    if (!q || discussion.busy) return;
    if (settings.speakDiscussionReplies) primeAudioForMobile();

    const book = window.BookLibrary.activeBook;
    const excerpt = getCurrentExcerptForDiscussion();
    const cacheKey = Core.hashKey(`${book.id}|${settings.geminiModel}|${settings.conciseDiscussion ? 'c' : 'e'}|${excerpt.slice(0, 300)}|${q}`);

    appendChatMessage('user', q);

    if (discussion.cache.has(cacheKey)) {
      persistQuota(tracker.recordGeminiCacheHit());
      renderQuotaUI();
      const cachedReply = discussion.cache.get(cacheKey);
      appendChatMessage('model', cachedReply, true);
      if (settings.speakDiscussionReplies) speakReplyText(cachedReply);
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
      const reply = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n').trim();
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

      if (settings.speakDiscussionReplies) {
        speakReplyText(reply);
      }
    } catch (err) {
      pendingEl.textContent = err.message;
    } finally {
      discussion.busy = false;
      updateDiscussUI();
    }
  }

  // Unlock HTMLAudioElement with valid silent WAVs on user gesture so iOS keeps background playback alive
  let silentPrimeUrl = null;
  let keepAliveSilentUrl = null;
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

  function getKeepAliveSilentWavUrl() {
    if (!keepAliveSilentUrl) keepAliveSilentUrl = buildSilentWavUrl(8000, 1.0);
    return keepAliveSilentUrl;
  }

  function startKeepAlive() {
    try {
      if (!keepAliveAudio.src) keepAliveAudio.src = getKeepAliveSilentWavUrl();
      if (keepAliveAudio.paused) {
        const p = keepAliveAudio.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch {}
  }

  function stopKeepAlive() {
    try {
      if (!keepAliveAudio.paused) keepAliveAudio.pause();
    } catch {}
  }

  function primeAudioForMobile() {
    try {
      startKeepAlive();
      if (sharedAudio.paused && !sharedAudio.currentTime) {
        sharedAudio.src = getSilentWavUrl();
        const p = sharedAudio.play();
        if (p && typeof p.then === 'function') p.catch(() => {});
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      }
    } catch {}
  }

  let replyPlaybackActive = false;

  async function speakReplyText(text) {
    stopAudioHardware();
    playback.isPlaying = false;
    playback.isPaused = false;
    updateReadUI();

    const cleanFull = Core.cleanReplyForSpeech(text);
    if (!cleanFull) return;
    const { chunks } = Core.chunkParagraphs([{ blockIndex: 0, text: cleanFull }]);
    if (!chunks.length) return;

    replyPlaybackActive = true;
    updateDiscussAudioBtn();

    let nextPrefetch = null;
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (!replyPlaybackActive) break;
        const piece = chunks[i].text;
        activeAbort = new AbortController();
        const res = (nextPrefetch && (await nextPrefetch)) || (await synthesizeSelectedEngine(piece, activeAbort.signal));
        nextPrefetch = null;
        if (!replyPlaybackActive) break;

        // Prefetch next chunk of the reply while playing current one (Chirp 3 HD only to protect Gemini TTS RPM)
        if (i + 1 < chunks.length && res.engine !== 'gemini-tts') {
          prefetchAbort = new AbortController();
          nextPrefetch = synthesizeSelectedEngine(chunks[i + 1].text, prefetchAbort.signal).catch(() => null);
        }

        await playBlobReliably(res.blob);
      }
    } catch (err) {
      if (err?.name !== 'AbortError') setReadStatus(err.message || 'تعذّر تشغيل صوت الرد.');
    } finally {
      replyPlaybackActive = false;
      updateDiscussAudioBtn();
    }
  }

  function stopReplyAudio() {
    replyPlaybackActive = false;
    stopAudioHardware();
    updateDiscussAudioBtn();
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
            <label for="vai-set-tts-key">مفتاح Google Cloud TTS (للقراءة بـ Chirp 3 HD)</label>
            <input id="vai-set-tts-key" type="password" dir="ltr" placeholder="AIza... (اختياري عند استخدام الوسيط)">
          </div>
          <div class="vai-field">
            <label for="vai-set-gemini-key">مفتاح Gemini API (Google AI Studio — للمناقشة)</label>
            <input id="vai-set-gemini-key" type="password" dir="ltr" placeholder="AIza...">
          </div>
          <div class="vai-field">
            <label for="vai-set-engine">محرك القراءة الصوتية</label>
            <select id="vai-set-engine">
              <option value="auto">تلقائي: Chirp 3 HD ← Gemini TTS</option>
              <option value="chirp3">Google Cloud Chirp 3: HD فقط</option>
              <option value="gemini-tts">Gemini 3.8 Flash-Lite TTS</option>
            </select>
          </div>
          <div class="vai-field">
            <label for="vai-set-voice">صوت القراءة العربية (Chirp 3: HD)</label>
            <select id="vai-set-voice">${Core.CHIRP3_VOICES.map(v => `<option value="${v.id}">${v.label}</option>`).join('')}</select>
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
    if (!elChaptersList) return;
    const structure = buildActiveBookChapters();
    const book = window.BookLibrary.activeBook || {};
    elChaptersList.innerHTML = '';

    structure.chapters.forEach((ch, idx) => {
      const readyInCh = ch.parts.filter(isPartCachedLocally).length;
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
      metaSpan.textContent = allReady ? `جاهز (${ch.parts.length})` : `${readyInCh} / ${ch.parts.length} أجزاء`;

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
    const usingGeminiTts = settings.ttsEngine === 'gemini-tts' ||
      (remoteStatus?.secretsConfigured && !remoteStatus.secretsConfigured.googleTts);

    if (usingGeminiTts && remoteUsage) {
      const used = Number(remoteUsage.geminiTtsDailyRequests) || 0;
      const cap = Number(remoteUsage.geminiTtsDailyCap) || 30;
      const pct = Math.min(100, Math.round((used / Math.max(1, cap)) * 100));
      elChirpQuotaText.textContent = bypassed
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
      const dailyLabel = bypassed ? `${fmt(usedD)} — مفتوح` : `${fmt(usedD)} / ${fmt(capD)}`;
      elChirpQuotaText.textContent = `Chirp 3 HD الشهري: ${fmt(usedM)} / ${fmt(capM)} حرف (اليوم: ${dailyLabel})`;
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
    dock.querySelector('#vai-set-proxy').value = settings.proxyUrl || '';
    dock.querySelector('#vai-set-tts-key').value = settings.googleTtsApiKey || '';
    dock.querySelector('#vai-set-gemini-key').value = settings.geminiApiKey || '';
    dock.querySelector('#vai-set-engine').value = settings.ttsEngine || 'auto';
    dock.querySelector('#vai-set-voice').value = settings.chirpVoice;
    dock.querySelector('#vai-set-model').value = settings.geminiModel;
    dock.querySelector('#vai-set-rate').value = settings.speakingRate;
    dock.querySelector('#vai-rate-label').textContent = `${Number(settings.speakingRate).toFixed(2)}x`;
    dock.querySelector('#vai-set-autoturn').checked = !!settings.autoTurnPage;
    dock.querySelector('#vai-set-auto-reflection').checked = settings.autoChapterReflection !== false;
    dock.querySelector('#vai-set-reflection-mode').value = settings.chapterReflectionMode || 'all';
    dock.querySelector('#vai-set-auto-next-ch').checked = settings.autoNextChapter !== false;
    dock.querySelector('#vai-set-concise').checked = !!settings.conciseDiscussion;
    dock.querySelector('#vai-set-speak-reply').checked = !!settings.speakDiscussionReplies;
  }

  function openDock(tabName = 'read') {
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
    startKeepAlive();
    playCurrentChunk();
  });
  dock.querySelector('#vai-next-chunk').addEventListener('click', () => {
    if (!playback.chunks.length) loadCurrentPageChunks();
    playback.chunkIndex = Math.min(playback.chunks.length - 1, playback.chunkIndex + 1);
    prefetchGate.reset();
    stopAudioHardware();
    playback.isPlaying = true;
    playback.isPaused = false;
    startKeepAlive();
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

  dock.querySelector('#vai-set-rate').addEventListener('input', (e) => {
    dock.querySelector('#vai-rate-label').textContent = `${Number(e.target.value).toFixed(2)}x`;
  });
  dock.querySelector('#vai-save-settings').addEventListener('click', () => {
    saveSettings({
      proxyUrl: dock.querySelector('#vai-set-proxy').value.trim(),
      googleTtsApiKey: dock.querySelector('#vai-set-tts-key').value.trim(),
      geminiApiKey: dock.querySelector('#vai-set-gemini-key').value.trim(),
      ttsEngine: dock.querySelector('#vai-set-engine').value,
      chirpVoice: dock.querySelector('#vai-set-voice').value,
      geminiModel: dock.querySelector('#vai-set-model').value,
      speakingRate: Number(dock.querySelector('#vai-set-rate').value) || 1,
      autoTurnPage: dock.querySelector('#vai-set-autoturn').checked,
      autoChapterReflection: dock.querySelector('#vai-set-auto-reflection').checked,
      chapterReflectionMode: dock.querySelector('#vai-set-reflection-mode').value,
      autoNextChapter: dock.querySelector('#vai-set-auto-next-ch').checked,
      conciseDiscussion: dock.querySelector('#vai-set-concise').checked,
      speakDiscussionReplies: dock.querySelector('#vai-set-speak-reply').checked
    });
    bookStructure = null;
    refreshCachedKeysAndChapters();
    setReadStatus('تم حفظ الإعدادات بنجاح.');
    switchTab('read');
  });
  if (elBatchConvertBtn) {
    elBatchConvertBtn.addEventListener('click', () => startBatchConversion('book'));
  }
  dock.querySelector('#vai-clear-cache').addEventListener('click', async () => {
    await cacheClearAll();
    cachedAudioKeys = new Set();
    renderBatchProgressUI();
    renderChaptersList();
    setReadStatus('تم مسح الذاكرة المؤقتة للصوت.');
  });
  dock.querySelector('#vai-clear-chat').addEventListener('click', () => {
    discussion.history = [];
    discussion.cache.clear();
    elChatLog.innerHTML = '';
  });

  // Wire toolbar entry buttons in index.html
  const btnRead = document.getElementById('btn-voice-read');
  const btnDiscuss = document.getElementById('btn-gemini-discuss');
  if (btnRead) btnRead.addEventListener('click', () => openDock('read'));
  if (btnDiscuss) btnDiscuss.addEventListener('click', () => openDock('discuss'));

  // Stop active reading if user manually turns the page while paused
  window.addEventListener('reader-progress-changed', () => {
    if (playback.isPaused && playback.mode === 'page' && playback.pageNumber !== app.state.currentPage) {
      playback.chunks = [];
      playback.chunkIndex = 0;
      prefetchGate.reset();
    }
  });

  renderQuotaUI();
  refreshCachedKeysAndChapters();
  window.ReaderVoice = { openDock, switchTab, stopReading, togglePlayPause, playChapter, openChapter, startBatchConversion };
})();
