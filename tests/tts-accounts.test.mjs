import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../voice-bridge/worker.mjs';
import { AudioQuota } from '../voice-bridge/audio-quota.mjs';
import { ttsAccounts } from '../voice-bridge/tts-accounts.mjs';
const first = { projectId: 'project-first', quotaGroup: 'default', apiKey: 'key-first' };
const second = { projectId: 'project-second', quotaGroup: 'independent-billing', apiKey: 'key-second' };
function environment(entries, extra = {}) {
  const quotas = new Map(), kv = new Map();
  return {
    GOOGLE_TTS_ACCOUNTS: JSON.stringify(entries), AUDIO_DAILY_LIMIT_DISABLED: 'true', CHIRP_MONTHLY_CAP: '5',
    QUOTA_KV: { async get(key) { return kv.get(key) ?? null; }, async getWithMetadata(key) { return { value: kv.get(key) ?? null }; }, async put(key, value) { kv.set(key, value); } },
    AUDIO_QUOTA: { idFromName: name => name, get(name) {
      if (!quotas.has(name)) {
        const values = new Map(); let tail = Promise.resolve();
        const storage = { async get(key) { return values.get(key); }, async put(key,value) { values.set(key,value); }, transaction(fn) { const task = tail.then(() => fn(storage)); tail = task.catch(()=>{}); return task; } };
        quotas.set(name, new AudioQuota({storage}));
      }
      return { fetch: (url, init) => quotas.get(name).fetch(new Request(url, init)) };
    } }, ...extra
  };
}
const request = (text = 'مرحبا') => new Request('https://worker/tts', { method: 'POST', body: JSON.stringify({ text }) });
const status = async env => (await worker.fetch(new Request('https://worker/status'), env)).json();
function audio() { return Response.json({ audioContent: btoa('audio-test') }); }
test('arbitrary account count, deduplication and fail-closed quota group validation', () => {
  assert.equal(ttsAccounts({ GOOGLE_TTS_ACCOUNTS: JSON.stringify(Array.from({length:60},(_,i)=>({projectId:`project-${i}`,apiKey:`key-${i}`}))) }).length, 60);
  assert.equal(ttsAccounts({ GOOGLE_TTS_ACCOUNTS: JSON.stringify([first,first]) }).length, 1);
  assert.throws(()=>ttsAccounts({GOOGLE_TTS_ACCOUNTS:JSON.stringify([first,{...first,apiKey:'another',quotaGroup:'new'}])}),/conflicting/);
  assert.throws(()=>ttsAccounts({GOOGLE_TTS_ACCOUNTS:JSON.stringify([first,{...second,apiKey:first.apiKey}])}),/conflicting/);
  assert.throws(()=>ttsAccounts({GOOGLE_TTS_ACCOUNTS:'invalid'}));
});
test('exhausted group switches accounts; separate groups retain independent atomic caps and secret-free status', async () => {
  const env=environment([first,second]); const original=globalThis.fetch; const keys=[];
  globalThis.fetch=async url=>{keys.push(new URL(url).searchParams.get('key')); return audio();};
  try {
    assert.equal((await worker.fetch(request(),env)).status,200);
    assert.equal((await worker.fetch(request('أهلاً'),env)).status,200);
    assert.equal((await worker.fetch(request('جديد!'),env)).status,429);
    assert.deepEqual(keys,['key-first','key-second']);
    const data=await status(env);
    assert.equal(data.usage.chirpMonthlyCap,10);
    assert.equal(data.usage.chirpMonthlyChars,10);
    assert.equal(data.ttsAccounts.keyCount,2);
    assert.equal(data.ttsAccounts.projectCount,2);
    assert.equal(data.quotaProtectionReady,true);
    assert.ok(!JSON.stringify(data).includes('key-first'));
    // Cached audio survives exhausted budgets and even removal of all credentials.
    delete env.GOOGLE_TTS_ACCOUNTS;
    const cached=await worker.fetch(request(),env);
    assert.equal(cached.status,200); assert.equal(cached.headers.get('x-cache'),'HIT-KV'); assert.equal(keys.length,2);
  } finally {globalThis.fetch=original;}
});
test('multiple keys and projects share one allowance unless billing groups are explicitly separated', async () => {
  const env=environment([first,{...first,apiKey:'rotated-key'},{...second,quotaGroup:'default'}]);
  const original=globalThis.fetch; let calls=0; globalThis.fetch=async()=>{calls++;return audio();};
  try {
    const responses=await Promise.all(Array.from({length:5},(_,i)=>worker.fetch(request(`نص ${i}!`),env)));
    assert.equal(responses.filter(r=>r.ok).length,1); assert.equal(calls,1);
    const data=await status(env); assert.equal(data.usage.chirpMonthlyCap,5); assert.equal(data.ttsAccounts.groups.length,1);
  } finally {globalThis.fetch=original;}
});
test('invalid key rotates within its project while failed synthesis reservations remain charged', async () => {
  const env=environment([first,{...first,apiKey:'replacement-key'}],{CHIRP_MONTHLY_CAP:'10'});
  const original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=>++calls===1?new Response('invalid key',{status:403}):audio();
  try {
    assert.equal((await worker.fetch(request(),env)).status,200);
    assert.equal(calls,2); assert.equal((await status(env)).usage.chirpMonthlyChars,10);
  } finally {globalThis.fetch=original;}
});
test('project rate limit skips sibling keys and tries the next project', async () => {
  const env=environment([first,{...first,apiKey:'same-project-key'},second],{CHIRP_MONTHLY_CAP:'20'});
  const original=globalThis.fetch; const keys=[];
  globalThis.fetch=async url=>{keys.push(new URL(url).searchParams.get('key'));return keys.length===1?new Response('limited',{status:429}):audio();};
  try {assert.equal((await worker.fetch(request(),env)).status,200);assert.deepEqual(keys,['key-first','key-second']);}
  finally {globalThis.fetch=original;}
});
test('legacy credentials preserve existing quota object and counters after adding accounts', async () => {
  const env=environment([second],{GOOGLE_TTS_API_KEY:'legacy-key'});
  await env.QUOTA_KV.put('tts:m:'+ (await import('../voice-bridge/audio-quota.mjs')).googleBillingMonthKey(),'5');
  const original=globalThis.fetch;const keys=[];globalThis.fetch=async url=>{keys.push(new URL(url).searchParams.get('key'));return audio();};
  try { assert.equal((await worker.fetch(request(),env)).status,200);assert.deepEqual(keys,['key-second']); }
  finally {globalThis.fetch=original;}
});
test('malformed account configuration and quota failure never trigger synthesis', async () => {
  const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return audio();};
  try {
    for (const extra of [{GOOGLE_TTS_ACCOUNTS:'broken'},{AUDIO_QUOTA:{idFromName:n=>n,get(){throw Error('offline');}}}]) {
      const env=environment([first],extra);assert.equal((await worker.fetch(request(),env)).status,503);assert.equal((await status(env)).quotaProtectionReady,false);
    }
    assert.equal(calls,0);
  } finally {globalThis.fetch=original;}
});
