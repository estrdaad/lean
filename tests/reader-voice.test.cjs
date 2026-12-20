const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../reader-voice-core.js');

test('cleanTextForTTS strips tatweel, footnotes, decorative lines, and extra spaces', () => {
  const raw = 'الفـصـل الأول   [1]  ***  هذا   نص   تجريبي  (2)   .';
  const res = Core.cleanTextForTTS(raw);
  assert.equal(res.text, 'الفصل الأول هذا نص تجريبي.');
  assert.ok(res.savedChars > 10);
});

test('cleanReplyForSpeech strips markdown headings, bullets, and list markers', () => {
  const raw = '### الفكرة الرئيسية\n- **أولاً**: اختبار الفرضيات.\n1. ثانياً: التعلم السريع.';
  const clean = Core.cleanReplyForSpeech(raw);
  assert.equal(clean, 'الفكرة الرئيسية أولاً: اختبار الفرضيات. ثانياً: التعلم السريع.');
});

test('chunkParagraphs merges short paragraphs and splits overly long ones safely', () => {
  const longSentence = 'هذه جملة عربية واضحة للاختبار. '.repeat(35);
  const { chunks, totalSavedByClean } = Core.chunkParagraphs([
    { blockIndex: 0, text: 'عنوان قصير' },
    { blockIndex: 1, text: 'فقرة أولى قصيرة.' },
    { blockIndex: 2, text: longSentence }
  ]);
  assert.ok(chunks.length >= 2);
  assert.deepEqual(chunks[0].blockIndexes, [0, 1]);
  for (const c of chunks) {
    assert.ok(c.text.length <= Core.LIMITS.CHUNK_MAX_CHARS, `Chunk exceeded max: ${c.text.length}`);
  }
  assert.ok(totalSavedByClean >= 0);
});

test('makeAudioCacheKey is deterministic and distinguishes voice, rate, and text', () => {
  const k1 = Core.makeAudioCacheKey('chirp3', 'ar-XA-Chirp3-HD-Charon', 1.0, 'مرحبا');
  const k2 = Core.makeAudioCacheKey('chirp3', 'ar-XA-Chirp3-HD-Charon', 1, 'مرحبا');
  const k3 = Core.makeAudioCacheKey('chirp3', 'ar-XA-Chirp3-HD-Aoede', 1.0, 'مرحبا');
  const k4 = Core.makeAudioCacheKey('chirp3', 'ar-XA-Chirp3-HD-Charon', 1.25, 'مرحبا');
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
});

test('QuotaTracker strictly enforces $0/month Chirp 3 HD monthly & daily caps and rolls over', () => {
  const day1 = Date.UTC(2026, 10, 10, 12, 0, 0);
  const day2 = Date.UTC(2026, 10, 11, 12, 0, 0);
  const nextMonth = Date.UTC(2026, 11, 1, 0, 1, 0);

  const tracker = Core.createQuotaTracker({}, {
    chirpMonthlyCap: 50000,
    chirpDailyCap: 10000
  });

  assert.equal(tracker.canSpendChirp(9000, day1).allowed, true);
  tracker.recordChirpSpend(9000, day1);

  // Exceeds daily cap
  const dailyBlocked = tracker.canSpendChirp(2000, day1);
  assert.equal(dailyBlocked.allowed, false);
  assert.equal(dailyBlocked.reason, 'daily_cap');

  // Next day resets daily cap while preserving monthly usage
  assert.equal(tracker.canSpendChirp(9000, day2).allowed, true);
  tracker.recordChirpSpend(41000, day2); // total 50,000 == monthlyCap

  // Exceeds monthly cap
  const monthlyBlocked = tracker.canSpendChirp(1, day2, false);
  assert.equal(monthlyBlocked.allowed, false);
  assert.equal(monthlyBlocked.reason, 'monthly_cap');

  // Cache hits never increase spend
  const snap = tracker.recordChirpCacheHit(500, day2);
  assert.equal(snap.chirpSavedCacheChars, 500);
  assert.equal(snap.estimatedMonthlyCostUsd, 0);

  // Next UTC month resets monthly cap
  assert.equal(tracker.canSpendChirp(1000, nextMonth).allowed, true);
});

test('QuotaTracker enforces Gemini Free Tier daily cap and RPM cooldown', () => {
  const t0 = Date.UTC(2026, 10, 10, 10, 0, 0);
  const tracker = Core.createQuotaTracker({}, {
    geminiDailyCap: 2,
    geminiMinIntervalMs: 5000
  });

  assert.equal(tracker.canSpendGemini(t0).allowed, true);
  tracker.recordGeminiSpend(t0);

  // Cooldown active 2s later
  const cool = tracker.canSpendGemini(t0 + 2000);
  assert.equal(cool.allowed, false);
  assert.equal(cool.reason, 'cooldown');
  assert.equal(cool.waitMs, 3000);

  // Allowed after cooldown
  assert.equal(tracker.canSpendGemini(t0 + 6000).allowed, true);
  tracker.recordGeminiSpend(t0 + 6000);

  // Blocked after reaching daily cap
  const blocked = tracker.canSpendGemini(t0 + 20000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'daily_cap');

  // Allowed when daily cap is explicitly bypassed (after cooldown)
  const bypassed = tracker.canSpendGemini(t0 + 20000, false);
  assert.equal(bypassed.allowed, true);
});

test('buildGeminiPayload caps excerpt length, history turns, and output tokens', () => {
  const hugeExcerpt = 'أ'.repeat(5000);
  const longHistory = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'model',
    text: `رسالة رقم ${i}`
  }));

  const payload = Core.buildGeminiPayload({
    bookTitle: 'الشركة الناشئة المرنة',
    bookAuthor: 'إريك ريس',
    chapterTitle: 'الفصل الأول',
    excerpt: hugeExcerpt,
    question: 'ما الفكرة الأساسية؟',
    history: longHistory,
    concise: true
  });

  assert.equal(payload.generationConfig.maxOutputTokens, Core.LIMITS.GEMINI_MAX_OUTPUT_TOKENS);
  assert.equal(payload.contents.length, Core.LIMITS.GEMINI_MAX_HISTORY_TURNS + 1);
  const lastText = payload.contents[payload.contents.length - 1].parts[0].text;
  assert.ok(lastText.length < 1000);

  const expanded = Core.buildGeminiPayload({
    bookTitle: 'الشركة الناشئة المرنة',
    question: 'اشرح بالتفصيل',
    concise: false
  });
  assert.equal(expanded.generationConfig.maxOutputTokens, Core.LIMITS.GEMINI_EXPANDED_OUTPUT_TOKENS);
});

test('voice-bridge worker rejects over-limit text and enforces missing secret safety', async () => {
  const worker = (await import('../voice-bridge/worker.mjs')).default;
  const reqNoKey = new Request('https://worker.test/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://estrdaad.github.io' },
    body: JSON.stringify({ text: 'مرحبا' })
  });
  const resNoKey = await worker.fetch(reqNoKey, {});
  assert.equal(resNoKey.status, 503);

  const reqTooLong = new Request('https://worker.test/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://estrdaad.github.io' },
    body: JSON.stringify({ text: 'ب'.repeat(2201) })
  });
  const resTooLong = await worker.fetch(reqTooLong, { GOOGLE_TTS_API_KEY: 'dummy' });
  assert.equal(resTooLong.status, 400);
});

test('voice-bridge worker falls back across Gemini TTS models on 429 and returns x-tts-engine header', async () => {
  const worker = (await import('../voice-bridge/worker.mjs')).default;
  const origFetch = global.fetch;
  const calledUrls = [];
  global.fetch = async (url) => {
    calledUrls.push(String(url));
    if (calledUrls.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Quota exceeded for model' } }), { status: 429 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { data: 'UklGRg==', mimeType: 'audio/wav' } }] } }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const req = new Request('https://worker.test/tts-gemini', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://estrdaad.github.io' },
      body: JSON.stringify({ text: 'اختبار الصوت' })
    });
    const res = await worker.fetch(req, { GEMINI_API_KEY: 'test-key' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-tts-engine'), 'gemini-tts');
    assert.equal(calledUrls.length, 2);
    assert.ok(calledUrls[0].includes('gemini-3.8-flash-lite-tts'));
    assert.ok(calledUrls[1].includes('gemini-3.8-flash-tts'));
  } finally {
    global.fetch = origFetch;
  }
});

test('voice-bridge worker stores and serves TTS audio from Cloudflare KV across devices with 0 extra quota', async () => {
  const worker = (await import('../voice-bridge/worker.mjs')).default;
  const origFetch = global.fetch;
  const kvStore = new Map();
  const mockKv = {
    async get(key, opts) {
      const entry = kvStore.get(key);
      if (!entry) return null;
      return opts?.type === 'arrayBuffer' ? entry.value : String(entry.value);
    },
    async getWithMetadata(key) {
      const entry = kvStore.get(key);
      if (!entry) return { value: null, metadata: null };
      return { value: entry.value, metadata: entry.metadata || null };
    },
    async put(key, value, opts) {
      kvStore.set(key, { value, metadata: opts?.metadata || null, ttl: opts?.expirationTtl });
    }
  };

  let upstreamCalls = 0;
  global.fetch = async () => {
    upstreamCalls++;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { data: 'UklGRg==', mimeType: 'audio/wav' } }] } }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const env = { GEMINI_API_KEY: 'test-key', QUOTA_KV: mockKv };
    const makeReq = () => new Request('https://worker.test/tts-gemini', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://estrdaad.github.io' },
      body: JSON.stringify({ text: 'فقرة محفوظة في السحابة', voice: 'Charon' })
    });

    // First device: MISS -> calls upstream & persists to KV
    const res1 = await worker.fetch(makeReq(), env);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-cache'), 'MISS');
    assert.equal(upstreamCalls, 1);

    // Second device: HIT-KV -> served directly from KV without calling upstream or spending quota
    const res2 = await worker.fetch(makeReq(), env);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('x-cache'), 'HIT-KV');
    assert.equal(res2.headers.get('x-tts-engine'), 'gemini-tts');
    assert.equal(res2.headers.get('content-type'), 'audio/wav');
    assert.ok((res2.headers.get('access-control-expose-headers') || '').includes('x-cache'));
    assert.equal(upstreamCalls, 1);

    // /status reports persistent audio cache
    const statusRes = await worker.fetch(new Request('https://worker.test/status'), env);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.audioCachePersistent, true);
    assert.equal(statusJson.usage.geminiTtsDailyRequests, 1);
  } finally {
    global.fetch = origFetch;
  }
});

test('createPrefetchGate unlocks only after 3 consecutive clips within 10 minutes and resets on navigation', () => {
  const gate = Core.createPrefetchGate({ requiredConsecutive: 3, windowMs: 10 * 60 * 1000 });
  const t0 = Date.UTC(2026, 10, 26, 10, 0, 0);

  assert.equal(gate.isUnlocked(t0), false);
  assert.equal(gate.recordCompletedClip(t0), false);
  assert.equal(gate.recordCompletedClip(t0 + 60_000), false);
  assert.equal(gate.isUnlocked(t0 + 60_000), false);

  // 3rd consecutive clip within 10 minutes unlocks prefetch
  assert.equal(gate.recordCompletedClip(t0 + 120_000), true);
  assert.equal(gate.isUnlocked(t0 + 180_000), true);

  // Expires after 10 minutes from the earliest of the 3 clips
  assert.equal(gate.isUnlocked(t0 + 10 * 60 * 1000 + 1), false);

  // Manual navigation resets streak completely
  gate.recordCompletedClip(t0 + 20 * 60 * 1000);
  gate.recordCompletedClip(t0 + 21 * 60 * 1000);
  gate.recordCompletedClip(t0 + 22 * 60 * 1000);
  assert.equal(gate.isUnlocked(t0 + 22 * 60 * 1000), true);
  gate.reset();
  assert.equal(gate.isUnlocked(t0 + 22 * 60 * 1000), false);
  assert.equal(gate.count(t0 + 22 * 60 * 1000), 0);
});

test('buildChapterSegments keeps every chapter ordered and keeps whole paragraphs intact in continuous parts', () => {
  const p1 = 'الفقرة الأولى من الفصل الأول تتحدث عن التجربة والتعلم السريع.';
  const p2 = 'الفقرة الثانية متوسطة الطول وتكمل الفكرة نفسها دون انقطاع في المعنى. '.repeat(6).trim();
  const p3 = 'الفقرة الثالثة جديدة ويجب أن تبدأ في جزء مستقل إذا تجاوزت السعة المستهدفة دون قص الفقرة السابقة. '.repeat(6).trim();
  const p4 = 'فقرة قصيرة في الفصل الثاني.';

  const res = Core.buildChapterSegments([
    {
      id: 'ch-1',
      title: 'الفصل الأول',
      paragraphs: [
        { blockIndex: 0, text: p1 },
        { blockIndex: 1, text: p2 },
        { blockIndex: 2, text: p3 }
      ]
    },
    {
      id: 'ch-2',
      title: 'الفصل الثاني',
      paragraphs: [
        { blockIndex: 3, text: p4 }
      ]
    }
  ], { targetChars: 500, maxChars: 900 });

  assert.equal(res.chapters.length, 2);
  assert.equal(res.chapters[0].parts.length, 2);
  assert.equal(res.chapters[1].parts.length, 1);
  assert.equal(res.totalParts, 3);
  // Every paragraph under maxChars remains intact inside a single part
  assert.ok(res.chapters[0].parts[0].text.includes(p1));
  assert.ok(res.chapters[0].parts[0].text.includes(p2));
  assert.ok(res.chapters[0].parts[1].text.includes(p3));
  assert.equal(res.chapters[0].parts[0].partNumber, 1);
  assert.equal(res.chapters[0].parts[1].partNumber, 2);
  assert.equal(res.chapters[1].parts[0].globalIndex, 2);
});

test('buildChapterReflectionPayload includes clarification, critique, book connection, and library books', () => {
  const payload = Core.buildChapterReflectionPayload({
    bookTitle: 'الشركة الناشئة المرنة',
    bookAuthor: 'إريك ريس',
    chapterTitle: 'الفصل الأول: البداية',
    chapterText: 'نص الفصل الكامل حول ريادة الأعمال والتعلم الموثق.',
    mode: 'all',
    libraryBooks: ['الشركة الناشئة المرنة', 'من جيد إلى عظيم', 'المبادئ']
  });

  const sysText = payload.systemInstruction.parts[0].text;
  const userText = payload.contents[0].parts[0].text;
  assert.ok(sysText.includes('توضيح'));
  assert.ok(sysText.includes('نقد'));
  assert.ok(sysText.includes('ربط'));
  assert.ok(userText.includes('من جيد إلى عظيم'));
  assert.ok(userText.includes('المبادئ'));
  assert.ok(!userText.includes('كتب أخرى في مكتبة القارئ يمكن الربط بها إذا كان الرابط حقيقيًا ومفيدًا: الشركة الناشئة المرنة'));
});

test('audio daily limits can be removed server-side while monthly and discussion limits remain', async () => {
  const worker = (await import('../voice-bridge/worker.mjs')).default;
  const originalFetch = global.fetch;
  const env = { AUDIO_DAILY_LIMIT_DISABLED: 'true', GEMINI_API_KEY: 'test', GOOGLE_TTS_API_KEY: 'test', QUOTA_KV: { async get(key) { return key.startsWith('audio:') ? null : '900000'; }, async getWithMetadata() { return { value: null }; }, async put() {} } };
  global.fetch = async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: 'UklGRg==', mimeType: 'audio/wav' } }] } }] }), { headers: { 'content-type': 'application/json' } });
  const request = path => new Request(`https://worker.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'اختبار الحد', payload: {} }) });
  try {
    assert.equal((await worker.fetch(request('/tts-gemini'), env)).status, 200);
    assert.equal((await worker.fetch(request('/tts'), env)).status, 429);
    const status = await (await worker.fetch(new Request('https://worker.test/status'), env)).json();
    assert.equal(status.audioDailyLimitEnabled, false);
    assert.equal(status.usage.geminiTtsDailyCap, null);
    assert.equal(status.usage.chirpDailyCap, null);
    assert.equal(status.usage.geminiDailyCap, 20);
    assert.equal(status.usage.chirpMonthlyCap, 900000);
  } finally { global.fetch = originalFetch; }
});

test('efficient audio packing combines a heading with a full-size following paragraph without tiny requests', () => {
  const heading = 'عنوان الفصل';
  const body = 'هذه جملة عربية متصلة تختبر دمج العنوان مع محتوى طويل دون فقد أي كلمة. '.repeat(42).trim();
  const result = Core.buildChapterSegments([{id:'chapter',title:heading,paragraphs:[{text:heading,blockIndex:0,isHeading:true},{text:body,blockIndex:1}]}],{targetChars:1800,maxChars:2150,efficientPacking:true});
  const parts = result.chapters[0].parts;
  const normalize = text => text.replace(/\s+/g,' ').trim();
  assert.equal(normalize(parts.map(p=>p.text).join(' ')),normalize(heading+' '+body));
  assert.ok(parts[0].text.startsWith(heading));
  assert.ok(parts.every(p=>p.text.length >= 200 && p.text.length <= 2150));
});

test('efficient audio packing carries title-only TOC sections forward and preserves their navigation aliases', () => {
  const body = 'هذا متن الفصل الذي يلي عنوان الجزء ويجب أن يظهر معه في طلب واحد. '.repeat(12).trim();
  const result = Core.buildChapterSegments([
    {id:'part',title:'الجزء الثاني',paragraphs:[{text:'الجزء الثاني',blockIndex:0,isHeading:true}]},
    {id:'chapter',title:'الفصل الأول',paragraphs:[{text:'الفصل الأول',blockIndex:1,isHeading:true},{text:body,blockIndex:2}]}
  ],{efficientPacking:true});
  assert.equal(result.chapters.length,1);
  assert.equal(result.totalParts,1);
  assert.equal(result.chapters[0].id,'chapter');
  assert.deepEqual(result.chapters[0].mergedChapterIds,['part']);
  assert.ok(result.chapters[0].parts[0].text.startsWith('الجزء الثاني الفصل الأول'));
  assert.ok(result.chapters[0].parts[0].text.endsWith(body));
});

test('efficient audio packing repairs short tails and retains existing full-size text and cache keys', () => {
  const full = 'نص محفوظ كامل لا ينبغي تغيير حدوده أو مفتاح التخزين. '.repeat(30).trim();
  const remainder = 'نهاية قصيرة.';
  const original = Core.buildChapterSegments([{id:'ch',paragraphs:[{text:full,blockIndex:0}]}]);
  const efficient = Core.buildChapterSegments([{id:'ch',paragraphs:[{text:full,blockIndex:0}]}],{efficientPacking:true});
  assert.equal(efficient.chapters[0].parts[0].text,original.chapters[0].parts[0].text);
  assert.equal(Core.makeAudioCacheKey('engine','voice',1,efficient.chapters[0].parts[0].text),Core.makeAudioCacheKey('engine','voice',1,original.chapters[0].parts[0].text));
  const text = 'فقرة طويلة تتجاوز السعة وتحتاج إلى تقسيم مضبوط. '.repeat(100).trim()+' '+remainder;
  const result = Core.buildChapterSegments([{id:'ch',paragraphs:[{text,blockIndex:0}]}],{maxChars:2150,efficientPacking:true});
  assert.ok(result.chapters[0].parts.every(p=>p.text.length>=200&&p.text.length<=2150));
  assert.equal(result.chapters[0].parts.map(p=>p.text).join(' ').replace(/\s+/g,' '),text.replace(/\s+/g,' '));
});

test('cache-preserving packing retains every existing request boundary including short chapter titles', () => {
  const chapters = [
    {id:'title',paragraphs:[{text:'الجزء الأول',blockIndex:0,isHeading:true}]},
    {id:'body',paragraphs:[{text:'عنوان الفصل',blockIndex:1,isHeading:true},{text:'نص محفوظ يجب الاحتفاظ بطلب تحويله الأصلي دون تعديل. '.repeat(60).trim(),blockIndex:2}]}
  ];
  const legacy = Core.buildChapterSegments(chapters);
  const protectedPlan = Core.buildChapterSegments(chapters,{efficientPacking:true,preserveChapterIds:['title','body']});
  assert.deepEqual(protectedPlan.chapters.map(ch=>ch.parts.map(p=>p.text)),legacy.chapters.map(ch=>ch.parts.map(p=>p.text)));
  assert.deepEqual(protectedPlan.chapters.map(ch=>ch.id),['title','body']);
});

test('cloud audio inspection checks existing keys without downloading audio or calling the provider', async () => {
  const worker = (await import('../voice-bridge/worker.mjs')).default;
  const text = 'عنوان محفوظ';
  const key = 'audio:gemini-tts:' + require('node:crypto').createHash('sha256').update(`gemini-tts-v3|Charon|${text}`).digest('hex');
  let upstreamCalls=0, reads=0, writes=0;
  const previousFetch=global.fetch;
  global.fetch=async()=>{upstreamCalls++;throw new Error('Synthesis forbidden');};
  const env={QUOTA_KV:{async list(){throw Error('KV list() limit exceeded for the day.');},async get(requested,options){reads++;assert.equal(options.type,'stream');return requested===key?{async cancel(){}}:null;},async put(){writes++;}}};
  try {
    const response=await worker.fetch(new Request('https://worker.test/audio-cache-status',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({hashes:[{chirp:'1'.repeat(64),gemini:key.split(':').pop()},{chirp:'2'.repeat(64),gemini:'3'.repeat(64)}]})}),env);
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{available:true,cached:[true,false]});
    assert.equal(reads,4);
    assert.equal(upstreamCalls,0);
    assert.equal(writes,0);
  } finally {global.fetch=previousFetch;}
});

test('voice-bridge worker restores expired KV audio from Google Drive archive and re-caches in KV with 0 TTS quota', async () => {
  const worker = (await import('../voice-bridge/worker.mjs')).default;
  const previousFetch = global.fetch;
  const kvStore = new Map();
  let driveGetCalls = 0, ttsUpstreamCalls = 0;
  const archivedWav = Buffer.from('RIFF....WAVEfmt ').toString('base64');
  global.fetch = async (url) => {
    const s = String(url);
    if (s.startsWith('https://drive-bridge.test')) {
      driveGetCalls++;
      return new Response(JSON.stringify({ found: true, dataBase64: archivedWav, contentType: 'audio/wav', engine: 'gemini-tts', model: 'gemini-3.8-flash-lite-tts' }), { headers: { 'content-type': 'application/json' } });
    }
    ttsUpstreamCalls++;
    throw new Error('Should not call TTS provider when found in Google Drive archive');
  };
  const env = {
    GEMINI_API_KEY: 'test',
    GDRIVE_BRIDGE_URL: 'https://drive-bridge.test/exec',
    GDRIVE_BRIDGE_TOKEN: 'secret-token',
    QUOTA_KV: {
      async get(key) { return kvStore.get(key)?.value || null; },
      async getWithMetadata(key) { return kvStore.get(key) || { value: null, metadata: null }; },
      async put(key, value, opts) { kvStore.set(key, { value, metadata: opts?.metadata || {} }); }
    }
  };
  try {
    const req = () => new Request('https://worker.test/tts-gemini', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'مقطع محفوظ في درايف', voice: 'Charon' }) });
    const res1 = await worker.fetch(req(), env);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-cache'), 'HIT-DRIVE');
    assert.equal(driveGetCalls, 1);
    assert.equal(ttsUpstreamCalls, 0);
    // Second request hits KV directly without touching Google Drive again
    const res2 = await worker.fetch(req(), env);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('x-cache'), 'HIT-KV');
    assert.equal(driveGetCalls, 1);
  } finally { global.fetch = previousFetch; }
});

test('chapter reader rotation assigns distinct alternating readers per chapter and a different voice for discussion', () => {
  const chapters = Array.from({ length: 6 }, (_, i) => ({
    id: `ch-${i + 1}`,
    title: `الفصل ${i + 1}`,
    paragraphs: [{ blockIndex: i, text: `نص الفصل رقم ${i + 1} `.repeat(30).trim() }]
  }));
  const built = Core.buildChapterSegments(chapters, {
    minChars: Core.LIMITS.AUDIO_CLIP_MIN_CHARS,
    targetChars: Core.LIMITS.AUDIO_CLIP_TARGET_CHARS,
    maxChars: Core.LIMITS.AUDIO_CLIP_MAX_CHARS,
    respectParagraphBoundary: true,
    efficientPacking: true
  });

  assert.equal(built.chapters.length, 6);
  for (let i = 0; i < built.chapters.length; i++) {
    const reader = built.chapters[i].reader;
    assert.ok(reader && reader.id && reader.name && reader.wavenetId);
    if (i > 0) {
      assert.notEqual(reader.id, built.chapters[i - 1].reader.id, 'Consecutive chapters must rotate readers');
    }
    const discussReader = Core.getDiscussionReader(reader.id);
    assert.notEqual(discussReader.id, reader.id, 'Discussion speaker must differ from chapter reader');
    assert.notEqual(discussReader.wavenetId, reader.wavenetId, 'Discussion WaveNet voice must differ from chapter reader');
    assert.notEqual(discussReader.gender, reader.gender, 'Discussion speaker should contrast gender with chapter reader');
  }
});

test('2-5 minute audio clip packing respects paragraph and chapter boundaries and splits safely for upstream APIs', () => {
  const makePara = (idx, repeats) => ({
    blockIndex: idx,
    text: `فقرة رقم ${idx} تتناول مفاهيم الابتكار والإدارة الحديثة بأسلوب عربي واضح ومترابط. `.repeat(repeats).trim()
  });
  // ~700 chars per paragraph -> 3-4 paragraphs should form a 2-5 min clip (1600-3600 chars)
  const paragraphs = Array.from({ length: 10 }, (_, i) => makePara(i, 10));
  const built = Core.buildChapterSegments(
    [{ id: 'ch-long', title: 'فصل طويل', paragraphs }],
    {
      minChars: Core.LIMITS.AUDIO_CLIP_MIN_CHARS,
      targetChars: Core.LIMITS.AUDIO_CLIP_TARGET_CHARS,
      maxChars: Core.LIMITS.AUDIO_CLIP_MAX_CHARS,
      respectParagraphBoundary: true,
      efficientPacking: true
    }
  );
  const parts = built.chapters[0].parts;
  assert.ok(parts.length >= 2);
  // Every non-final part must be within 2-5 min range (1600..3600 chars), and final part <= 3600 chars
  parts.forEach((part, idx) => {
    assert.ok(part.text.length <= Core.LIMITS.AUDIO_CLIP_MAX_CHARS, `Part ${idx} exceeded 5 min cap: ${part.text.length}`);
    if (idx < parts.length - 1) {
      assert.ok(part.text.length >= Core.LIMITS.AUDIO_CLIP_MIN_CHARS, `Part ${idx} under 2 min floor: ${part.text.length}`);
    }
    // Splitting for single TTS request must keep every slice <= 2100 chars and preserve all words
    const slices = Core.splitForSingleTtsRequest(part.text);
    assert.ok(slices.every(s => s.length <= Core.LIMITS.TTS_SINGLE_REQUEST_MAX_CHARS));
    assert.equal(slices.join(' ').replace(/\s+/g, ' ').trim(), part.text.replace(/\s+/g, ' ').trim());
  });
  // No paragraph should be split across two parts
  for (const para of paragraphs) {
    assert.ok(parts.some(p => p.text.includes(para.text)), `Paragraph ${para.blockIndex} was split across parts`);
  }
});

test('word-count audio unit system guarantees 2-5 min range (260-650 words) with zero overlapping blocks', () => {
  const makeWordPara = (idx, wordTotal) => {
    const words = Array.from({ length: wordTotal }, (_, w) => `كلمة${idx}_${w}`);
    return { blockIndex: idx, text: words.join(' ') + '.' };
  };
  // 12 paragraphs of ~110 words each = 1320 words total (~10 minutes)
  const paragraphs = Array.from({ length: 12 }, (_, i) => makeWordPara(i, 110));
  const built = Core.buildChapterSegments(
    [{ id: 'ch-words', title: 'فصل الكلمات', paragraphs }],
    {
      useWordUnits: true,
      minWords: Core.LIMITS.AUDIO_CLIP_MIN_WORDS,
      targetWords: Core.LIMITS.AUDIO_CLIP_TARGET_WORDS,
      maxWords: Core.LIMITS.AUDIO_CLIP_MAX_WORDS,
      respectParagraphBoundary: true,
      efficientPacking: true
    }
  );
  const units = built.chapters[0].parts;
  assert.ok(units.length >= 2);
  const seenBlocks = new Set();
  units.forEach((unit, idx) => {
    assert.ok(unit.wordCount <= Core.LIMITS.AUDIO_CLIP_MAX_WORDS, `Unit ${idx} exceeded 5 min word max: ${unit.wordCount}`);
    if (idx < units.length - 1) {
      assert.ok(unit.wordCount >= Core.LIMITS.AUDIO_CLIP_MIN_WORDS, `Unit ${idx} under 2 min word min: ${unit.wordCount}`);
    }
    assert.ok(unit.estimatedMinutes >= 0.5 && unit.estimatedMinutes <= 5.1);
    for (const b of unit.blockIndexes) {
      assert.equal(seenBlocks.has(b), false, `Block ${b} appeared in multiple audio units (overlap!)`);
      seenBlocks.add(b);
    }
  });
  assert.equal(seenBlocks.size, paragraphs.length, 'Every paragraph block must belong to exactly one canonical audio unit');
});
