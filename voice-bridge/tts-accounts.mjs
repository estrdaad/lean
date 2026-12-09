// Credentials stay in Worker secrets. Keys in the same project must share a budget.
// By default all projects share the existing budget; split only independent billing allowances.
export function ttsAccounts(env) {
  const accounts = [];
  const legacyProject = env.GOOGLE_TTS_PROJECT_ID || 'gen-lang-client-0086597510';
  const legacyGroup = env.GOOGLE_TTS_QUOTA_GROUP || 'default';
  if (env.GOOGLE_TTS_API_KEY) accounts.push({ projectId: legacyProject, quotaGroup: legacyGroup, apiKey: env.GOOGLE_TTS_API_KEY });
  if (env.GOOGLE_TTS_ACCOUNTS) {
    let entries;
    try { entries = JSON.parse(env.GOOGLE_TTS_ACCOUNTS); } catch { throw new Error('Invalid TTS accounts configuration.'); }
    if (!Array.isArray(entries)) throw new Error('Invalid TTS accounts configuration.');
    accounts.push(...entries);
  }
  const keys = new Map(), projects = new Map(), result = [];
  for (const entry of accounts) {
    const projectId = entry?.projectId;
    const quotaGroup = entry?.quotaGroup ?? 'default';
    const apiKey = typeof entry?.apiKey === 'string' ? entry.apiKey.trim() : '';
    if (typeof projectId !== 'string' || typeof quotaGroup !== 'string' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId) || !/^[a-zA-Z0-9_-]{1,100}$/.test(quotaGroup) || !apiKey) throw new Error('Invalid TTS accounts configuration.');
    if (projects.has(projectId) && projects.get(projectId) !== quotaGroup) throw new Error('TTS project assigned to conflicting quota groups.');
    if (keys.has(apiKey)) {
      if (keys.get(apiKey) !== projectId) throw new Error('TTS key assigned to conflicting projects.');
      continue;
    }
    projects.set(projectId, quotaGroup);
    keys.set(apiKey, projectId);
    result.push({ projectId, quotaGroup, apiKey });
  }
  return result;
}
export function ttsQuotaName(group) {
  return group === 'default' ? 'google-tts' : `google-tts:${group}`;
}
export function ttsCounterKey(group, engine, period, date) {
  const prefix = engine === 'wavenet' ? 'wavenet' : 'tts';
  return `${group === 'default' ? '' : `group:${group}:`}${prefix}:${period}:${date}`;
}
export function ttsMonthlyCap(env, engine) {
  const maximum = engine === 'wavenet' ? 3600000 : 900000;
  const configured = Number(env[engine === 'wavenet' ? 'WAVENET_MONTHLY_CAP' : 'CHIRP_MONTHLY_CAP']);
  return Math.min(maximum, Number.isFinite(configured) && configured > 0 ? configured : maximum);
}
