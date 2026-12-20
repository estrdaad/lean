import { getR2Audio, putR2Audio, audioArchiveStatus, hasR2Audio } from './r2-audio.mjs';
import { googleBillingMonthKey } from './audio-quota.mjs';
import { synthesizeFreeGemini, freeGeminiStatus, freeDiscussionAccount } from './gemini-accounts.mjs';
import { ttsAccounts, ttsQuotaName, ttsCounterKey, ttsMonthlyCap } from './tts-accounts.mjs';
export { AudioQuota } from './audio-quota.mjs';
/**
 * Zero-cost Cloudflare Worker proxy for:
 *  - POST /tts     -> Google Cloud Text-to-Speech (Chirp 3: HD, ar-XA)
 *  - POST /discuss -> Google AI Studio Gemini API (Free Tier)
 *
 * Enforces hard monthly/daily caps (in KV if bound, or per-isolate memory fallback),
 * caches MP3 responses on Cloudflare Edge Cache, and locks down CORS origins.
 */

const SAFE_DAILY_CHARS = 30000;
const SAFE_GEMINI_DAILY_REQ = 20;
const SAFE_GEMINI_TTS_DAILY_REQ = 30;
const MAX_TTS_TEXT_CHARS = 700;
const MAX_GEMINI_TTS_TEXT_CHARS = 2200;
const AUDIO_KV_TTL_SECONDS = 180 * 86400; // 180 days persistent cross-device audio cache
const MAX_KV_AUDIO_BYTES = 10 * 1024 * 1024; // Safe cap well under KV's 25 MiB limit
const GEMINI_TTS_MODELS = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts',
  'gemini-2.5-flash-preview-tts',
  'gemini-3.1-flash-tts'
];
const ALLOWED_GEMINI_VOICES = new Set(['Charon', 'Orus', 'Fenrir', 'Aoede', 'Kore', 'Leda']);
const ALLOWED_VOICES = new Set([
  'ar-XA-Chirp3-HD-Charon',
  'ar-XA-Chirp3-HD-Orus',
  'ar-XA-Chirp3-HD-Fenrir',
  'ar-XA-Chirp3-HD-Aoede',
  'ar-XA-Chirp3-HD-Kore',
  'ar-XA-Chirp3-HD-Leda'
]);
const ALLOWED_MODELS = new Set([
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash'
]);

const memQuota = new Map();

function utcMonthKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function utcDayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function getCounter(env, key) {
  if (env.QUOTA_KV) {
    const val = await env.QUOTA_KV.get(key);
    return Number(val) || 0;
  }
  return memQuota.get(key) || 0;
}

async function addCounter(env, key, delta, ttlSeconds) {
  const next = (await getCounter(env, key)) + delta;
  if (env.QUOTA_KV) {
    await env.QUOTA_KV.put(key, String(next), { expirationTtl: ttlSeconds });
  } else {
    memQuota.set(key, next);
  }
  return next;
}

function getAudioKv(env) {
  return env?.AUDIO_KV || env?.QUOTA_KV || null;
}

async function getKvCachedAudio(env, key) {
  const kv = getAudioKv(env);
  if (!kv) return null;
  try {
    if (typeof kv.getWithMetadata === 'function') {
      const { value, metadata } = await kv.getWithMetadata(key, { type: 'arrayBuffer' });
      if (!value) return null;
      return { bytes: value, metadata: metadata || {} };
    }
    const value = await kv.get(key, { type: 'arrayBuffer' });
    if (!value) return null;
    return { bytes: value, metadata: {} };
  } catch {
    return null;
  }
}

async function putKvCachedAudio(env, key, bytes, metadata) {
  const kv = getAudioKv(env);
  if (!kv || !bytes) return false;
  const byteLength = bytes.byteLength ?? bytes.length ?? 0;
  if (!byteLength || byteLength > MAX_KV_AUDIO_BYTES) return false;
  const ttl = Math.max(3600, Number(env.AUDIO_CACHE_TTL_SECONDS) || AUDIO_KV_TTL_SECONDS);
  try {
    const buf = bytes instanceof ArrayBuffer
      ? bytes
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    await kv.put(key, buf, { expirationTtl: ttl, metadata });
    return true;
  } catch {
    return false;
  }
}

function bytesToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    binary += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isDriveArchiveConfigured(env) {
  return Boolean(env?.GDRIVE_BRIDGE_URL && env?.GDRIVE_BRIDGE_TOKEN);
}

async function getDriveArchivedAudio(env, key, driveOnly=false) {
  const stored = driveOnly ? null : await getR2Audio(env, key);
  if (stored) return stored;
  if (!isDriveArchiveConfigured(env)) return null;
  try {
    const url = new URL(env.GDRIVE_BRIDGE_URL);
    url.searchParams.set('key', key);
    url.searchParams.set('token', env.GDRIVE_BRIDGE_TOKEN);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let resp;
    try {
      resp = await fetch(url.toString(), { method: 'GET', redirect: 'follow', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    if (!data?.found || !data.dataBase64) return null;
    const restoredBytes = base64ToBytes(data.dataBase64);
    if(!driveOnly)await putR2Audio(env, key, restoredBytes, { contentType: data.contentType || 'audio/mpeg', engine: data.engine || '', model: data.model || '' });
    return {
      bytes: restoredBytes,
      metadata: {
        contentType: data.contentType || 'audio/mpeg',
        engine: data.engine || '',
        model: data.model || ''
      }
    };
  } catch {
    return null;
  }
}

async function putDriveArchivedAudio(env, key, bytes, metadata = {}) {
  const r2Stored=await putR2Audio(env, key, bytes, metadata);
  if (!isDriveArchiveConfigured(env) || !bytes) return r2Stored;
  const byteLength = bytes.byteLength ?? bytes.length ?? 0;
  if (!byteLength || byteLength > MAX_KV_AUDIO_BYTES) return r2Stored;
  try {
    const resp = await fetch(env.GDRIVE_BRIDGE_URL, {
      method: 'POST',
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: env.GDRIVE_BRIDGE_TOKEN,
        key,
        contentType: metadata.contentType || 'audio/mpeg',
        engine: metadata.engine || '',
        model: metadata.model || '',
        dataBase64: bytesToBase64(bytes)
      })
    });
    const result=await resp.json().catch(()=>null);
    return r2Stored || (resp.ok && result?.ok===true);
  } catch {
    return r2Stored;
  }
}

function corsHeaders(request, env) {
  const origin = request.headers.get('origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || 'https://estrdaad.github.io,http://localhost:8087,http://127.0.0.1:8087')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const matched = allowed.includes(origin) ? origin : allowed[0];
  return {
    'access-control-allow-origin': matched,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-expose-headers': 'x-cache, x-tts-engine, x-tts-model',
    'vary': 'origin'
  };
}

function jsonResp(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }
  });
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function handleTts(request, env, cors, ctx) {
  let body;
  try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON.' }, 400, cors); }

  const text = String(body.text || '').trim();
  if (!text || text.length > MAX_GEMINI_TTS_TEXT_CHARS) {
    return jsonResp({ error: `Text must be 1..${MAX_GEMINI_TTS_TEXT_CHARS} characters.` }, 400, cors);
  }
  const isWaveNet = body.engine === 'wavenet';
  const engine = isWaveNet ? 'wavenet' : 'chirp3';
  const waveVoices = ['ar-XA-Wavenet-A', 'ar-XA-Wavenet-B', 'ar-XA-Wavenet-C', 'ar-XA-Wavenet-D'];
  const voice = isWaveNet ? (waveVoices.includes(body.voice) ? body.voice : waveVoices[1]) : (ALLOWED_VOICES.has(body.voice) ? body.voice : 'ar-XA-Chirp3-HD-Charon');
  const speakingRate = Math.min(1.6, Math.max(0.75, Number(body.speakingRate) || 1.0));

  // Check Cloudflare Edge Cache first, then persistent KV audio cache (0 characters spent on hit!)
  const cacheKeyHash = await sha256Hex(`${voice}|${speakingRate.toFixed(2)}|${text}`);
  const kvAudioKey = `audio:${engine}:${cacheKeyHash}`;
  const cacheUrl = new Request(`https://tts-cache.local/${cacheKeyHash}.mp3`);
  const edgeCache = typeof caches !== 'undefined' ? caches.default : null;
  if (edgeCache) {
    const cached = await edgeCache.match(cacheUrl);
    if (cached) {
      const h = new Headers(cached.headers);
      Object.entries(cors).forEach(([k, v]) => h.set(k, v));
      h.set('x-cache', 'HIT');
      return new Response(cached.body, { status: 200, headers: h });
    }
  }

  const kvCached = await getKvCachedAudio(env, kvAudioKey);
  if (kvCached) {
    const kvResp = new Response(kvCached.bytes, {
      status: 200,
      headers: {
        'content-type': kvCached.metadata?.contentType || 'audio/mpeg',
        'cache-control': 'public, max-age=2592000',
        'x-cache': 'HIT-KV',
        'x-tts-engine': engine,
        ...cors
      }
    });
    if (edgeCache) {
      await edgeCache.put(cacheUrl, kvResp.clone());
    }
    return kvResp;
  }

  const driveCached = await getDriveArchivedAudio(env, kvAudioKey);
  if (driveCached) {
    const contentType = driveCached.metadata?.contentType || 'audio/mpeg';
    const restoreTask = putKvCachedAudio(env, kvAudioKey, driveCached.bytes, { contentType, engine });
    if (ctx?.waitUntil) ctx.waitUntil(restoreTask); else await restoreTask;
    const driveResp = new Response(driveCached.bytes, {
      status: 200,
      headers: {
        'content-type': contentType,
        'cache-control': 'public, max-age=2592000',
        'x-cache': 'HIT-DRIVE',
        'x-tts-engine': engine,
        ...cors
      }
    });
    if (edgeCache) {
      await edgeCache.put(cacheUrl, driveResp.clone());
    }
    return driveResp;
  }

  if (body.cacheOnly === true) return jsonResp({error:"Audio not generated yet."},404,cors);

  let accounts;
  try { accounts = ttsAccounts(env); }
  catch { return jsonResp({ error: 'Invalid TTS accounts configuration.' }, 503, cors); }
  if (!accounts.length) return jsonResp({ error: 'Google TTS credentials are not configured.' }, 503, cors);

  const monthlyCap = ttsMonthlyCap(env, engine);
  const dailyCap = Math.min(monthlyCap, Number(env.CHIRP_DAILY_CAP) || SAFE_DAILY_CHARS);
  const skippedGroups = new Set(), skippedProjects = new Set();
  let failure = { error: `Monthly zero-cost ${engine} cap reached for all configured accounts.`, status: 429 };
  let data;
  for (const account of accounts) {
    if (skippedGroups.has(account.quotaGroup) || skippedProjects.has(account.projectId)) continue;
    const monthKey = ttsCounterKey(account.quotaGroup, engine, 'm', googleBillingMonthKey());
    const dayKey = ttsCounterKey(account.quotaGroup, engine, 'd', utcDayKey());
    const [usedMonth, usedDay] = await Promise.all([getCounter(env, monthKey), getCounter(env, dayKey)]);
    if (usedMonth + text.length > monthlyCap) { skippedGroups.add(account.quotaGroup); continue; }
    if (env.AUDIO_DAILY_LIMIT_DISABLED !== 'true' && body.bypassDailyCap !== true && usedDay + text.length > dailyCap) {
      skippedGroups.add(account.quotaGroup);
      failure = { error: 'Daily zero-cost TTS cap reached.', status: 429 };
      continue;
    }
    // Atomic per billing group. Retain reservations even when Google fails.
    if (!env.AUDIO_QUOTA) return jsonResp({ error: 'Audio quota protection unavailable; synthesis blocked.' }, 503, cors);
    let reservation;
    try {
      reservation = await env.AUDIO_QUOTA.get(env.AUDIO_QUOTA.idFromName(ttsQuotaName(account.quotaGroup))).fetch('https://quota/reserve', {
        method: 'POST', body: JSON.stringify({ engine, chars: text.length, month: googleBillingMonthKey(), seed: usedMonth, cap: monthlyCap })
      });
    } catch { return jsonResp({ error: 'Audio quota protection unavailable; synthesis blocked.' }, 503, cors); }
    if (reservation.status === 429) { skippedGroups.add(account.quotaGroup); continue; }
    if (!reservation.ok) return jsonResp({ error: 'Audio quota protection unavailable; synthesis blocked.' }, 503, cors);

    let upstream;
    try {
      upstream = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(account.apiKey)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: { text }, voice: { languageCode: 'ar-XA', name: voice }, audioConfig: { audioEncoding: 'MP3', speakingRate } }),
        signal: AbortSignal.timeout(40000)
      });
    } catch {
      // Do not multiply uncertain synthesis calls on network failure/timeouts.
      return jsonResp({ error: 'Google TTS request timed out or could not connect.' }, 504, cors);
    }
    if (!upstream.ok) {
      failure = { error: 'Upstream Google TTS error for configured accounts.', status: upstream.status };
      // A bad key can be replaced within a project; rate limits affect the project.
      if (upstream.status === 429 || upstream.status >= 500) skippedProjects.add(account.projectId);
      if ([401, 403, 429].includes(upstream.status) || upstream.status >= 500) continue;
      return jsonResp(failure, upstream.status, cors);
    }
    try { data = await upstream.json(); } catch { return jsonResp({ error: 'Invalid Google TTS response.' }, 502, cors); }
    if (!data.audioContent) return jsonResp({ error: 'No audio returned.' }, 502, cors);
    await Promise.all([addCounter(env, monthKey, text.length, 35 * 86400), addCounter(env, dayKey, text.length, 2 * 86400)]);
    break;
  }
  if (!data) return jsonResp(failure, failure.status, cors);

  const bin = atob(data.audioContent);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

  await putKvCachedAudio(env, kvAudioKey, bytes, { contentType: 'audio/mpeg', engine });
  const archiveTask = putDriveArchivedAudio(env, kvAudioKey, bytes, { contentType: 'audio/mpeg', engine });
  if (ctx?.waitUntil) ctx.waitUntil(archiveTask); else archiveTask.catch(() => {});

  const audioResp = new Response(bytes, {
    status: 200,
    headers: {
      'content-type': 'audio/mpeg',
      'cache-control': 'public, max-age=2592000',
      'x-cache': 'MISS',
      'x-tts-engine': engine,
      ...cors
    }
  });

  if (edgeCache) {
    await edgeCache.put(cacheUrl, audioResp.clone());
  }
  return audioResp;
}

export async function handleDiscuss(request, env, cors) {
  let body;
  try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON.' }, 400, cors); }

  let discussionKey=env.GEMINI_API_KEY;
  if(body.freeTierOnly===true){try{discussionKey=(await freeDiscussionAccount(env)).apiKey;}catch{return jsonResp({error:'Free discussion account unavailable.'},503,cors);}}
  if(!discussionKey)return jsonResp({error:'Discussion credentials unavailable.'},503,cors);
  const payload = body.payload;
  if (!payload || !Array.isArray(payload.contents) || !payload.contents.length) {
    return jsonResp({ error: 'Invalid discussion payload.' }, 400, cors);
  }

  // Enforce hard daily request cap for Gemini Free Tier (unless explicitly bypassed)
  const dayKey = `gemini:d:${utcDayKey()}`;
  const dailyCap = Number(env.GEMINI_DAILY_CAP) || SAFE_GEMINI_DAILY_REQ;
  const usedDay = await getCounter(env, dayKey);
  if (body.bypassDailyCap !== true && usedDay >= dailyCap) {
    return jsonResp({ error: 'Daily free-tier Gemini discussion cap reached.' }, 429, cors);
  }

  // Enforce safe output cap server-side while allowing rich expanded discussions
  const safePayload = {
    ...payload,
    generationConfig: {
      ...(payload.generationConfig || {}),
      maxOutputTokens: Math.min(1400, Number(payload.generationConfig?.maxOutputTokens) || 1200)
    }
  };

  const reflectionKey=body.reflectionKey;
  if(reflectionKey && (!/^[a-f0-9]{64}$/.test(reflectionKey)||reflectionKey!==await sha256Hex(JSON.stringify(payload))))return jsonResp({error:'Invalid reflection key'},400,cors);
  if(reflectionKey){const saved=await getAudioKv(env)?.get(`reflection:${reflectionKey}`);if(saved)return new Response(saved,{headers:{'content-type':'application/json',...cors}});}
  const primaryModel = body.freeTierOnly===true ? 'gemini-3.5-flash-lite' : ALLOWED_MODELS.has(body.model) ? body.model : 'gemini-flash-lite-latest';
  const fallbackChain = [primaryModel, 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-3.8-flash']
    .filter((m, idx, arr) => arr.indexOf(m) === idx);

  let upstream = null;
  let text = '';
  for (const candidateModel of fallbackChain) {
    upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(discussionKey)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(safePayload)
      }
    );
    text = await upstream.text();
    if (upstream.ok) break;
    if (![404, 429, 500, 503].includes(upstream.status)) break;
  }
  if (!upstream || !upstream.ok) {
    return jsonResp({ error: 'Upstream Gemini error', status: upstream?.status || 502 }, upstream?.status || 502, cors);
  }

  if(reflectionKey)await getAudioKv(env)?.put(`reflection:${reflectionKey}`,text);
  await addCounter(env, dayKey, 1, 2 * 86400);
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors }
  });
}

export async function handleGeminiTts(request, env, cors, ctx) {
  let body;
  try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON.' }, 400, cors); }

  const text = String(body.text || '').trim();
  if (!text || text.length > MAX_GEMINI_TTS_TEXT_CHARS) {
    return jsonResp({ error: `Text must be 1..${MAX_GEMINI_TTS_TEXT_CHARS} characters.` }, 400, cors);
  }
  const rawVoice = String(body.voice || 'Charon').replace(/^ar-XA-Chirp3-HD-/, '');
  const voiceName = ALLOWED_GEMINI_VOICES.has(rawVoice) ? rawVoice : 'Charon';

  const cacheKeyHash = await sha256Hex(`gemini-tts-v3|${voiceName}|${text}`);
  const kvAudioKey = `audio:gemini-tts:${cacheKeyHash}`;
  const cacheUrl = new Request(`https://tts-cache.local/${cacheKeyHash}.wav`);
  const edgeCache = typeof caches !== 'undefined' ? caches.default : null;
  if (edgeCache) {
    const cached = await edgeCache.match(cacheUrl);
    if (cached) {
      const h = new Headers(cached.headers);
      Object.entries(cors).forEach(([k, v]) => h.set(k, v));
      h.set('x-cache', 'HIT');
      h.set('x-tts-engine', 'gemini-tts');
      return new Response(cached.body, { status: 200, headers: h });
    }
  }

  const kvCached = await getKvCachedAudio(env, kvAudioKey);
  if (kvCached) {
    const headers = {
      'content-type': kvCached.metadata?.contentType || 'audio/wav',
      'cache-control': 'public, max-age=2592000',
      'x-cache': 'HIT-KV',
      'x-tts-engine': 'gemini-tts',
      ...cors
    };
    if (kvCached.metadata?.model) headers['x-tts-model'] = kvCached.metadata.model;
    const kvResp = new Response(kvCached.bytes, { status: 200, headers });
    if (edgeCache) {
      await edgeCache.put(cacheUrl, kvResp.clone());
    }
    return kvResp;
  }

  const driveCached = await getDriveArchivedAudio(env, kvAudioKey);
  if (driveCached) {
    const contentType = driveCached.metadata?.contentType || 'audio/wav';
    const model = driveCached.metadata?.model || '';
    const restoreTask = putKvCachedAudio(env, kvAudioKey, driveCached.bytes, { contentType, engine: 'gemini-tts', ...(model ? { model } : {}) });
    if (ctx?.waitUntil) ctx.waitUntil(restoreTask); else await restoreTask;
    const headers = {
      'content-type': contentType,
      'cache-control': 'public, max-age=2592000',
      'x-cache': 'HIT-DRIVE',
      'x-tts-engine': 'gemini-tts',
      ...cors
    };
    if (model) headers['x-tts-model'] = model;
    const driveResp = new Response(driveCached.bytes, { status: 200, headers });
    if (edgeCache) {
      await edgeCache.put(cacheUrl, driveResp.clone());
    }
    return driveResp;
  }

  if (body.cacheOnly === true) return jsonResp({error:"Audio not generated yet."},404,cors);

  const useFreePool = body.freeTierOnly === true || Boolean(env.GEMINI_TTS_ACCOUNTS);
  let freeResult = null;
  if (useFreePool) {
    freeResult = await synthesizeFreeGemini(text, voiceName, env);
    if (freeResult.status !== 200) return jsonResp({ error: freeResult.error, engine: 'gemini-tts',diagnostics:freeResult.diagnostics }, freeResult.status, { ...cors, 'x-tts-engine': 'gemini-tts' });
  } else if (!env.GEMINI_API_KEY) {
    return jsonResp({ error: 'GEMINI_API_KEY secret is not configured.' }, 503, cors);
  }

  const dayKey = `gemini_tts:d:${utcDayKey()}`;
  const dailyCap = Number(env.GEMINI_TTS_DAILY_CAP) || SAFE_GEMINI_TTS_DAILY_REQ;
  const usedDay = useFreePool ? 0 : await getCounter(env, dayKey);
  if (!useFreePool && env.AUDIO_DAILY_LIMIT_DISABLED !== 'true' && body.bypassDailyCap !== true && usedDay >= dailyCap) {
    return jsonResp(
      { error: 'Daily free-tier Gemini TTS cap reached.', engine: 'gemini-tts' },
      429,
      { ...cors, 'x-tts-engine': 'gemini-tts' }
    );
  }

  let upstream = null;
  let upstreamText = '';
  let usedModel = GEMINI_TTS_MODELS[0];
  for (const candidateModel of (useFreePool ? [] : GEMINI_TTS_MODELS)) {
    usedModel = candidateModel;
    upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
          }
        })
      }
    );
    upstreamText = await upstream.text();
    if (upstream.ok) break;
    if (![404, 429, 500, 503].includes(upstream.status)) break;
  }
  if (!useFreePool && (!upstream || !upstream.ok)) {
    let detail = '';
    try {
      const parsed = JSON.parse(upstreamText);
      detail = parsed?.error?.message || '';
    } catch {}
    const retryAfter = upstream?.headers?.get('retry-after') || undefined;
    return jsonResp(
      {
        error: 'Upstream Gemini TTS error',
        engine: 'gemini-tts',
        model: usedModel,
        status: upstream?.status || 502,
        ...(detail ? { detail: detail.slice(0, 220) } : {}),
        ...(retryAfter ? { retryAfter } : {})
      },
      upstream?.status || 502,
      { ...cors, 'x-tts-engine': 'gemini-tts' }
    );
  }

  if (useFreePool) usedModel = freeResult.model;
  let data;
  try { data = useFreePool ? freeResult.data : JSON.parse(upstreamText); } catch { return jsonResp({ error: 'Invalid JSON from Gemini TTS.', engine: 'gemini-tts' }, 502, { ...cors, 'x-tts-engine': 'gemini-tts' }); }
  const inline = data?.candidates?.[0]?.content?.parts?.find(part => part.inlineData?.data)?.inlineData;
  if (!inline?.data) return jsonResp({ error: 'No audio returned from Gemini TTS.', engine: 'gemini-tts' }, 502, { ...cors, 'x-tts-engine': 'gemini-tts' });

  if (!useFreePool) await addCounter(env, dayKey, 1, 2 * 86400);

  const bin = atob(inline.data);
  let bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const hasRiff = bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
  const rawMime = inline.mimeType || 'audio/wav';
  let contentType = rawMime;
  if (!hasRiff && /pcm|l16|wav/i.test(rawMime)) {
    const rateMatch = /rate=(\d+)/i.exec(rawMime);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const out = new Uint8Array(44 + bytes.length);
    const v = new DataView(out.buffer);
    const w = (off, s) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
    w(0, 'RIFF'); v.setUint32(4, 36 + bytes.length, true); w(8, 'WAVE');
    w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, bytes.length, true);
    out.set(bytes, 44);
    bytes = out;
    contentType = 'audio/wav';
  }

  await putKvCachedAudio(env, kvAudioKey, bytes, {
    contentType,
    engine: 'gemini-tts',
    model: usedModel
  });
  const archiveTask = putDriveArchivedAudio(env, kvAudioKey, bytes, {
    contentType,
    engine: 'gemini-tts',
    model: usedModel
  });
  if (ctx?.waitUntil) ctx.waitUntil(archiveTask); else archiveTask.catch(() => {});

  const audioResp = new Response(bytes, {
    status: 200,
    headers: {
      'content-type': contentType,
      'cache-control': 'public, max-age=2592000',
      'x-cache': 'MISS',
      'x-tts-engine': 'gemini-tts',
      'x-tts-model': usedModel,
      ...cors
    }
  });
  if (edgeCache) await edgeCache.put(cacheUrl, audioResp.clone());
  return audioResp;
}

export async function migrateArchivedAudio(request,env,cors){
  if(!env.AUDIO_MIGRATION_TOKEN || request.headers.get('authorization')!==`Bearer ${env.AUDIO_MIGRATION_TOKEN}`)return jsonResp({error:'Unauthorized'},401,cors);
  const body=await request.json();
  if(!/^audio:(chirp3|gemini-tts|wavenet):[a-f0-9]{64}$/.test(body.key||''))return jsonResp({error:'Invalid audio key'},400,cors);
  const source=body.source==='drive'?await getDriveArchivedAudio(env,body.key,true):await getKvCachedAudio(env,body.key);
  if(!source)return jsonResp({error:'Source unavailable'},404,cors);
  const digest=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
  const expected=await digest(source.bytes);const previous=await getR2Audio(env,body.key);
  if(previous&&await digest(previous.bytes)===expected)return jsonResp({verified:true,existed:true,bytes:source.bytes.byteLength,sha256:expected},200,cors);
  if(!await putR2Audio(env,body.key,source.bytes,{...source.metadata,sha256:expected}))return jsonResp({error:'R2 guard stopped migration',archive:await audioArchiveStatus(env)},409,cors);
  const saved=await getR2Audio(env,body.key);
  if(!saved||saved.bytes.byteLength!==source.bytes.byteLength||await digest(saved.bytes)!==expected)return jsonResp({error:'Verification failed'},502,cors);
  return jsonResp({verified:true,bytes:saved.bytes.byteLength,sha256:expected},200,cors);
}

// Cache inspection never calls a speech provider or changes a quota counter.
async function handleAudioCacheStatus(request, env, cors) {
  let body;
  try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON' }, 400, cors); }
  if (!Array.isArray(body.hashes) || body.hashes.length > 24 || body.hashes.some(item => !/^[a-f0-9]{64}$/.test(item?.chirp || '') || !/^[a-f0-9]{64}$/.test(item?.gemini || '') || (item?.wavenet !== undefined && !/^[a-f0-9]{64}$/.test(item.wavenet)))) {
    return jsonResp({ error: 'Expected up to 24 pairs of SHA-256 audio keys.' }, 400, cors);
  }
  const kv = getAudioKv(env);
  // R2 is the primary archive. Never enumerate KV to check a known exact key:
  // the free KV list allowance is much smaller than its read allowance.
  const cached = await Promise.all(body.hashes.map(async hashes => {
    const keys = [`audio:chirp3:${hashes.chirp}`, `audio:gemini-tts:${hashes.gemini}`];
    if (hashes.wavenet) keys.push(`audio:wavenet:${hashes.wavenet}`);
    for (const key of keys) if (await hasR2Audio(env,key)) return true;
    if (!kv?.get) return env.AUDIO_R2 ? false : null;
    try {
      for (const key of keys) {
        const stream = await kv.get(key, { type: 'stream' });
        if (stream) { await stream.cancel?.(); return true; }
      }
      return false;
    } catch { return null; }
  }));
  if (cached.some(found => found === null)) return jsonResp({available:false,cached,error:'Audio storage inspection unavailable. No synthesis was requested.'},503,cors);
  return jsonResp({ available: true, cached }, 200, cors);
}

async function ttsAccountStatus(env) {
  let accounts, configurationError = false;
  try { accounts = ttsAccounts(env); } catch { accounts = []; configurationError = true; }
  const groups = [...new Set(accounts.map(account => account.quotaGroup))];
  if (!groups.length) groups.push('default');
  const balances = [];
  // Bound concurrent Durable Object reads without imposing a configured key limit.
  for (const id of groups) {
    let reserved = null;
    if (env.AUDIO_QUOTA) {
      try {
        const response = await env.AUDIO_QUOTA.get(env.AUDIO_QUOTA.idFromName(ttsQuotaName(id))).fetch(`https://quota/status?month=${googleBillingMonthKey()}`);
        if (response.ok) reserved = await response.json();
      } catch { /* Readable status; generation still fails closed. */ }
    }
    const [chirp, wave, daily] = await Promise.all([
      getCounter(env, ttsCounterKey(id, 'chirp3', 'm', googleBillingMonthKey())),
      getCounter(env, ttsCounterKey(id, 'wavenet', 'm', googleBillingMonthKey())),
      getCounter(env, ttsCounterKey(id, 'chirp3', 'd', utcDayKey()))
    ]);
    const groupAccounts = accounts.filter(account => account.quotaGroup === id);
    balances.push({ id, projectIds: [...new Set(groupAccounts.map(account => account.projectId))], keyCount: groupAccounts.length,
      quotaProtectionReady: Boolean(reserved),
      chirpMonthlyChars: Math.max(chirp, reserved?.chirp3 || 0), wavenetMonthlyChars: Math.max(wave, reserved?.wavenet || 0),
      chirpMonthlyCap: ttsMonthlyCap(env, 'chirp3'), wavenetMonthlyCap: ttsMonthlyCap(env, 'wavenet'), chirpDailyChars: daily });
  }
  const sum = field => balances.reduce((total, group) => total + group[field], 0);
  return { keyCount: accounts.length, projectCount: new Set(accounts.map(account => account.projectId)).size,
    configurationError, groups: balances, quotaProtectionReady: !configurationError && balances.every(group => group.quotaProtectionReady),
    usage: Object.fromEntries(['chirpMonthlyChars', 'wavenetMonthlyChars', 'chirpMonthlyCap', 'wavenetMonthlyCap', 'chirpDailyChars'].map(field => [field, sum(field)])) };
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if(request.method==='POST'&&url.pathname==='/admin/migrate-audio')return migrateArchivedAudio(request,env,cors);
    if(request.method==='GET' && url.pathname==='/chapter-reflection'){const key=url.searchParams.get('key')||'';if(!/^[a-f0-9]{64}$/.test(key))return jsonResp({error:'Invalid key'},400,cors);const saved=await getAudioKv(env)?.get(`reflection:${key}`);return saved?new Response(saved,{headers:{'content-type':'application/json',...cors}}):jsonResp({error:'Not prepared'},404,cors);}
    if (request.method === 'POST' && url.pathname === '/audio-cache-status') return handleAudioCacheStatus(request, env, cors);
    if (request.method === 'POST' && url.pathname === '/tts') return handleTts(request, env, cors, ctx);
    if (request.method === 'POST' && url.pathname === '/tts-gemini') return handleGeminiTts(request, env, cors, ctx);
    if (request.method === 'POST' && url.pathname === '/discuss') return handleDiscuss(request, env, cors);
    if (request.method === 'GET' && url.pathname === '/status') {
      const [accounts, usedGemini, usedGeminiTts, geminiFree] = await Promise.all([
        ttsAccountStatus(env), getCounter(env, `gemini:d:${utcDayKey()}`), getCounter(env, `gemini_tts:d:${utcDayKey()}`), freeGeminiStatus(env)
      ]);
      return jsonResp({
        quotaProtectionReady: accounts.quotaProtectionReady,
        ttsAccounts: { keyCount: accounts.keyCount, projectCount: accounts.projectCount, configurationError: accounts.configurationError, groups: accounts.groups },
        geminiTtsAccounts: geminiFree,
        status: 'ok',
        kvPersistent: Boolean(env.QUOTA_KV),
        audioCachePersistent: Boolean(getAudioKv(env)),
        driveArchiveConfigured: isDriveArchiveConfigured(env),
        audioArchive: await audioArchiveStatus(env),
        audioDailyLimitEnabled: env.AUDIO_DAILY_LIMIT_DISABLED !== 'true',
        secretsConfigured: {
          googleTts: accounts.keyCount > 0 && !accounts.configurationError,
          gemini: Boolean(env.GEMINI_API_KEY),
          geminiTtsFree: geminiFree.configured && !geminiFree.configurationError,
          googleDrive: isDriveArchiveConfigured(env)
        },
        usage: {
          ...accounts.usage,
          chirpDailyCap: env.AUDIO_DAILY_LIMIT_DISABLED === 'true' ? null : Number(env.CHIRP_DAILY_CAP) || SAFE_DAILY_CHARS,
          geminiDailyRequests: usedGemini,
          geminiDailyCap: Number(env.GEMINI_DAILY_CAP) || SAFE_GEMINI_DAILY_REQ,
          geminiTtsDailyRequests: usedGeminiTts,
          geminiFreeTtsDailyRequests: geminiFree.projects.every(project => project.usage) ? geminiFree.projects.reduce((sum, project) => sum + project.usage.requests, 0) : null,
          geminiTtsDailyCap: env.AUDIO_DAILY_LIMIT_DISABLED === 'true' ? null : Number(env.GEMINI_TTS_DAILY_CAP) || SAFE_GEMINI_TTS_DAILY_REQ
        }
      }, 200, cors);
    }
    return jsonResp({ status: 'ok', endpoints: ['GET /status', 'POST /tts', 'POST /tts-gemini', 'POST /discuss'] }, 200, cors);
  }
};
