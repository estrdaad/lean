// This pool is intentionally separate from the legacy, possibly billed Gemini key.
export const FREE_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export function geminiDayKey(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}
export function geminiResetAt(now = Date.now()) {
  const [year, month, day] = geminiDayKey(now).split('-').map(Number);
  const target = Date.UTC(year, month - 1, day + 1, 8);
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(new Date(target)));
  return target - hour * 3600000;
}
export function geminiAccounts(env) {
  if (!env.GEMINI_TTS_ACCOUNTS) return [];
  let entries;
  try { entries = JSON.parse(env.GEMINI_TTS_ACCOUNTS); } catch { throw new Error('Invalid free Gemini accounts configuration.'); }
  if (!Array.isArray(entries)) throw new Error('Invalid free Gemini accounts configuration.');
  const keys = new Map(), result = [];
  for (const entry of entries) {
    if (typeof entry?.projectId !== 'string' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(entry.projectId) || typeof entry.apiKey !== 'string' || !entry.apiKey.trim() || entry.freeTier !== true) throw new Error('Invalid free Gemini accounts configuration.');
    for (const field of ['dailyRequestLimit', 'requestsPerMinute']) {
      if (entry[field] != null && (!Number.isSafeInteger(entry[field]) || entry[field] <= 0)) throw new Error('Invalid free Gemini request limits.');
    }
    if (entry.accountName != null && (typeof entry.accountName !== 'string' || !entry.accountName.trim() || entry.accountName.length > 120)) throw new Error('Invalid Gemini account name.');
    const apiKey = entry.apiKey.trim();
    if (keys.has(apiKey)) {
      if (keys.get(apiKey) !== entry.projectId) throw new Error('Gemini key assigned to conflicting projects.');
      continue;
    }
    keys.set(apiKey, entry.projectId);
    result.push({ projectId: entry.projectId, apiKey, accountName: entry.accountName?.trim() || null, dailyRequestLimit: entry.dailyRequestLimit ?? null, requestsPerMinute: entry.requestsPerMinute ?? null });
  }
  // All keys of a project share the strictest configured limits, never extra quota.
  for (const account of result) {
    for (const field of ['dailyRequestLimit', 'requestsPerMinute']) {
      const limits = result.filter(item => item.projectId === account.projectId).map(item => item[field]).filter(value => value != null);
      account[field] = limits.length ? Math.min(...limits) : null;
    }
  }
  return result;
}
export function geminiQuota(env, projectId) {
  if (!env.AUDIO_QUOTA) throw new Error('Gemini request tracking unavailable.');
  return env.AUDIO_QUOTA.get(env.AUDIO_QUOTA.idFromName(`gemini-free:${projectId}`));
}
export async function freeGeminiStatus(env) {
  let accounts;
  try { accounts = geminiAccounts(env); } catch { return { configured: false, configurationError: true, keyCount: 0, projectCount: 0, projects: [] }; }
  let displayNames = {};
  try { displayNames = JSON.parse(env.GEMINI_TTS_ACCOUNT_NAMES || '{}') || {}; } catch { /* A display label must not interrupt speech. */ }
  const projects = [];
  for (const projectId of new Set(accounts.map(item => item.projectId))) {
    const members = accounts.filter(item => item.projectId === projectId);
    const label = displayNames[projectId];
    const accountNames = [...new Set([...members.map(account => account.accountName), typeof label === 'string' && label.trim().length <= 120 ? label.trim() : null].filter(Boolean))];
    let usage = null;
    try {
      const response = await geminiQuota(env, projectId).fetch(`https://quota/gemini/status?day=${geminiDayKey()}`);
      if (response.ok) usage = await response.json();
    } catch { /* Unknown is not zero. */ }
    projects.push({ projectId, accountNames, keyCount: members.length, declaredFreeTier: true, dailyRequestLimit: members[0].dailyRequestLimit, requestsPerMinute: members[0].requestsPerMinute, usage });
  }
  return { configured: accounts.length > 0, configurationError: false, keyCount: accounts.length, projectCount: projects.length,
    model: FREE_GEMINI_TTS_MODEL, dailyReset: new Date(geminiResetAt()).toISOString(),
    trackingReady: projects.length > 0 && projects.every(item => item.usage), projects };
}
export async function synthesizeFreeGemini(text, voiceName, env) {
  let accounts;
  try { accounts = geminiAccounts(env); } catch { return { status: 503, error: 'Invalid free Gemini accounts configuration.' }; }
  if (!accounts.length) return { status: 503, error: 'No free Gemini TTS projects configured. Add a key from a project without billing.' };
  const skipped = new Set();
  let failure = { status: 429, error: 'Free Gemini TTS projects are temporarily unavailable or have reached their request limits.' };
  for (const account of accounts) {
    if (skipped.has(account.projectId)) continue;
    let quota, reservation;
    try {
      quota = geminiQuota(env, account.projectId);
      reservation = await quota.fetch('https://quota/gemini/reserve', { method: 'POST', body: JSON.stringify({ chars: text.length, dailyLimit: account.dailyRequestLimit, rpm: account.requestsPerMinute }) });
    } catch { return { status: 503, error: 'Free Gemini request tracking unavailable; synthesis blocked.' }; }
    if (reservation.status === 429) { skipped.add(account.projectId); continue; }
    if (!reservation.ok) return { status: 503, error: 'Free Gemini request tracking unavailable; synthesis blocked.' };
    let response, data;
    try {
      response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${FREE_GEMINI_TTS_MODEL}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': account.apiKey },
        body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } } }),
        signal: AbortSignal.timeout(40000)
      });
      data = await response.json();
    } catch { return { status: 504, error: 'Free Gemini TTS response failed or timed out. Retry later.' }; }
    if (response.ok) {
      if (!data?.candidates?.[0]?.content?.parts?.some(part => part.inlineData?.data)) return { status: 502, error: 'No audio returned from free Gemini TTS.' };
      return { data, model: FREE_GEMINI_TTS_MODEL, status: 200 };
    }
    // Never return provider messages: they may include credentials or user text.
    failure = { status: response.status, error: 'Free Gemini TTS rejected the request for the configured projects.' };
    const daily = /per.?day|daily/i.test(JSON.stringify(data?.error || {}));
    const seconds = Number(response.headers.get('retry-after'));
    const cooldownUntil = daily ? geminiResetAt() : Date.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86400) : 60) * 1000;
    if (response.status === 429 || response.status >= 500) {
      skipped.add(account.projectId);
      try {
        const saved = await quota.fetch('https://quota/gemini/cooldown', { method: 'POST', body: JSON.stringify({ until: cooldownUntil }) });
        if (!saved.ok) throw new Error('Tracking unavailable');
      } catch { return { status: 503, error: 'Free Gemini request tracking unavailable; synthesis blocked.' }; }
    }
    if ([400, 401, 403, 429].includes(response.status) || response.status >= 500) continue;
    return failure;
  }
  return failure;
}
