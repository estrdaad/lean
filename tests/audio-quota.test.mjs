import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../voice-bridge/worker.mjs';
import { AudioQuota, googleBillingMonthKey } from '../voice-bridge/audio-quota.mjs';
function makeQuota() {
  const values = new Map();
  let tail = Promise.resolve();
  const storage = {
    async get(k) { return values.get(k); }, async put(k,v) { values.set(k,v); },
    transaction(fn) { const task = tail.then(() => fn(storage)); tail = task.catch(() => {}); return task; }
  };
  return new AudioQuota({ storage });
}
function reserve(quota, engine, chars, seed=0, cap=900000) {
  return quota.fetch(new Request('https://quota/reserve', { method:'POST', body:JSON.stringify({engine,chars,seed,cap,month:googleBillingMonthKey()}) }));
}
test('concurrent reservations cannot cross either hard monthly ceiling', async () => {
  const quota = makeQuota();
  for (const [engine,ceiling] of [['chirp3',900000],['wavenet',3600000]]) {
    const results = await Promise.all(Array.from({length:8},()=>reserve(quota,engine,100,ceiling-150,9999999)));
    assert.equal(results.filter(r=>r.ok).length,1);
    assert.equal(results.filter(r=>r.status===429).length,7);
  }
});
test('Google audio fails closed without credentials or atomic quota; never falls back to Gemini', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('Must not call provider'); };
  try {
    for (const env of [{GEMINI_API_KEY:'test'},{GOOGLE_TTS_API_KEY:'test'}]) {
      for (const engine of ['chirp3','wavenet']) {
        const response=await worker.fetch(new Request('https://worker/tts',{method:'POST',body:JSON.stringify({text:'مرحبا',engine})}),env);
        assert.equal(response.status,503);
      }
    }
    assert.equal(calls,0);
  } finally { globalThis.fetch=original; }
});
test('WaveNet uses its own voice and atomic cap, counts failed upstream requests too', async () => {
  const quota=makeQuota();
  const original=globalThis.fetch;
  let calls=0;
  const env={GOOGLE_TTS_API_KEY:'test',AUDIO_DAILY_LIMIT_DISABLED:'true',WAVENET_MONTHLY_CAP:'5',AUDIO_QUOTA:{idFromName:n=>n,get:()=>({fetch:(url,init)=>quota.fetch(new Request(url,init))})}};
  globalThis.fetch=async (_url,init)=>{calls++;assert.equal(JSON.parse(init.body).voice.name,'ar-XA-Wavenet-B');return new Response('failure',{status:503});};
  const request=()=>new Request('https://worker/tts',{method:'POST',body:JSON.stringify({text:'مرحبا',engine:'wavenet'})});
  try {
    assert.equal((await worker.fetch(request(),env)).status,503);
    assert.equal((await worker.fetch(request(),env)).status,429);
    assert.equal(calls,1);
  } finally {globalThis.fetch=original;}
});

test('monthly reservations reset with Google billing rather than UTC midnight', () => {
  assert.equal(googleBillingMonthKey(Date.UTC(2027,0,1,7,59)), '2026-12');
  assert.equal(googleBillingMonthKey(Date.UTC(2027,0,1,8,0)), '2027-01');
});
