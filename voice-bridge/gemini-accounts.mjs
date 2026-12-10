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
function geminiSelector(env) {
  if (!env.AUDIO_QUOTA) throw new Error('Gemini selection unavailable.');
  return env.AUDIO_QUOTA.get(env.AUDIO_QUOTA.idFromName('gemini-free-selection'));
}
async function identifiedAccounts(accounts) {
  return Promise.all(accounts.map(async account => {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(account.apiKey));
    return { ...account, id: [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('') };
  }));
}
async function selectAccount(selector, accounts, rejection = {}) {
  const response = await selector.fetch('https://quota/gemini/select', {
    method: 'POST', body: JSON.stringify({ accounts: accounts.map(({id, projectId}) => ({id, projectId})), ...rejection })
  });
  if (!response.ok) throw new Error('Gemini selection unavailable.');
  const selected = await response.json();
  if (!accounts.some(account => account.id === selected.id)) throw new Error('Invalid Gemini selection.');
  return selected;
}
export async function freeGeminiStatus(env) {
  let accounts;
  try { accounts = geminiAccounts(env); } catch { return { configured: false, configurationError: true, keyCount: 0, projectCount: 0, projects: [] }; }
  let displayNames = {};
  try { displayNames = JSON.parse(env.GEMINI_TTS_ACCOUNT_NAMES || '{}') || {}; } catch { /* A display label must not interrupt speech. */ }
  let activeProjectId = null;
  try {
    const response = await geminiSelector(env).fetch('https://quota/gemini/selection');
    if (response.ok) {
      const active = await response.json();
      const identities = await identifiedAccounts(accounts);
      activeProjectId = identities.some(account => account.id === active?.id) ? active.projectId : accounts[0]?.projectId || null;
    }
  } catch { /* No confirmed selection. */ }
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
    switchPolicy: 'provider-rejection-only', activeProjectId,
    model: FREE_GEMINI_TTS_MODEL, dailyReset: new Date(geminiResetAt()).toISOString(),
    trackingReady: projects.length > 0 && projects.every(item => item.usage), projects };
}
export async function synthesizeFreeGemini(text, voiceName, env) {
  let accounts;
  try { accounts = geminiAccounts(env); } catch { return { status: 503, error: 'Invalid free Gemini accounts configuration.' }; }
  if (!accounts.length) return { status: 503, error: 'No free Gemini TTS projects configured. Add a key from a project without billing.' };
  let selector, selection;
  try {
    accounts = await identifiedAccounts(accounts);
    selector = geminiSelector(env);
    selection = await selectAccount(selector, accounts);
  } catch { return { status: 503, error: 'Free Gemini account selection unavailable; synthesis blocked.' }; }
  const attempted = new Set(), rejectedProjects = new Set(), rejections=[];
  let failure = { status: 429, error: 'Free Gemini TTS projects rejected the request.' };
  while (attempted.size < accounts.length) {
    const account = accounts.find(item => item.id === selection.id);
    if (!account || attempted.has(account.id) || rejectedProjects.has(account.projectId)) return failure;
    attempted.add(account.id);
    let quota, reservation;
    try {
      quota = geminiQuota(env, account.projectId);
      // These counters observe attempts; Google alone decides whether to refuse.
      reservation = await quota.fetch('https://quota/gemini/reserve', { method: 'POST', body: JSON.stringify({ chars: text.length, observeOnly: true }) });
    } catch { return { status: 503, error: 'Free Gemini request tracking unavailable; synthesis blocked.' }; }
    if (!reservation.ok) return { status: 503, error: 'Free Gemini request tracking unavailable; synthesis blocked.' };
    let response, data;
    try {
      response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${FREE_GEMINI_TTS_MODEL}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': account.apiKey },
        body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } } }),
        signal: AbortSignal.timeout(40000)
      });
    } catch { return { status: 504, error: 'Free Gemini TTS response failed or timed out. Retry later.' }; }
    try { data = await response.json(); } catch {
      if (response.ok) return { status: 502, error: 'Invalid free Gemini TTS response.' };
      data = {}; // An explicit non-JSON error response is still a provider refusal.
    }
    if (response.ok) {
      if (!data?.candidates?.[0]?.content?.parts?.some(part => part.inlineData?.data)) return { status: 502, error: 'No audio returned from free Gemini TTS.' };
      try{await quota.fetch('https://quota/gemini/provider-result',{method:'POST',body:JSON.stringify({status:200,violations:[]})});}catch{}
      return { data, model: FREE_GEMINI_TTS_MODEL, status: 200 };
    }
    // Keep only structured quota identifiers and numeric limits; never provider messages.
    const violations=(data?.error?.details||[]).flatMap(detail=>Array.isArray(detail.violations)?detail.violations:[]).map(v=>({quotaId:/^[A-Za-z0-9_.-]{1,160}$/.test(v.quotaId||'')?v.quotaId:null,limit:/^\d{1,12}$/.test(String(v.quotaValue??''))?Number(v.quotaValue):null}));
    rejections.push({projectId:account.projectId,status:response.status,violations});
    try{await quota.fetch('https://quota/gemini/provider-result',{method:'POST',body:JSON.stringify({status:response.status,violations})});}catch{}
    failure = { status: response.status, error: 'Free Gemini TTS rejected the request for the configured projects.',diagnostics:{model:FREE_GEMINI_TTS_MODEL,rejections} };
    if (response.status === 429 || response.status >= 500) {
      rejectedProjects.add(account.projectId);
      const daily = /per.?day|daily/i.test(JSON.stringify(data?.error || {}));
      const seconds = Number(response.headers.get('retry-after'));
      const until = daily ? geminiResetAt() : Date.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86400) : 60) * 1000;
      try {
        const saved = await quota.fetch('https://quota/gemini/cooldown', { method: 'POST', body: JSON.stringify({ until }) });
        if (!saved.ok) throw new Error('Tracking unavailable');
      } catch { return { status: 503, error: 'Free Gemini request tracking unavailable; synthesis blocked.' }; }
    }
    const position = accounts.findIndex(item => item.id === account.id);
    const candidates = [...accounts.slice(position + 1), ...accounts.slice(0, position)];
    const next = candidates.find(item => !attempted.has(item.id) && !rejectedProjects.has(item.projectId));
    if (!next) return failure;
    try {
      selection = await selectAccount(selector, accounts, { rejectedId: account.id, expectedGeneration: selection.generation, nextId: next.id });
    } catch { return { status: 503, error: 'Free Gemini account selection unavailable; synthesis blocked.' }; }
  }
  return failure;
}

export async function freeDiscussionAccount(env){const accounts=await identifiedAccounts(geminiAccounts(env));const selected=await selectAccount(geminiSelector(env),accounts);const account=accounts.find(a=>a.id===selected.id);if(!account)throw Error('No free account');return account;}
