import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../voice-bridge/worker.mjs';
import { AudioQuota } from '../voice-bridge/audio-quota.mjs';
import { geminiAccounts, geminiDayKey, geminiResetAt, FREE_GEMINI_TTS_MODEL } from '../voice-bridge/gemini-accounts.mjs';
const first={projectId:'project-first',apiKey:'first-key',freeTier:true};
const second={projectId:'project-second',apiKey:'second-key',freeTier:true};
function environment(entries,extra={}){
 const objects=new Map(),cache=new Map();
 return {GEMINI_TTS_ACCOUNTS:JSON.stringify(entries),GEMINI_API_KEY:'billed-legacy-key',GOOGLE_TTS_API_KEY:'billed-cloud-key',
 QUOTA_KV:{async get(k){return cache.get(k)||null;},async getWithMetadata(k){return {value:cache.get(k)||null};},async put(k,v){cache.set(k,v);}},
 AUDIO_QUOTA:{idFromName:n=>n,get(n){if(!objects.has(n)){const data=new Map();let tail=Promise.resolve();const storage={async get(k){return data.get(k)},async put(k,v){data.set(k,v)},transaction(fn){const task=tail.then(()=>fn(storage));tail=task.catch(()=>{});return task;}};objects.set(n,new AudioQuota({storage}));}return {fetch:(url,init)=>objects.get(n).fetch(new Request(url,init))};}},...extra};
}
const request=(text='مرحبا')=>new Request('https://worker/tts-gemini',{method:'POST',body:JSON.stringify({text,freeTierOnly:true})});
const status=async env=>(await worker.fetch(new Request('https://worker/status'),env)).json();
const audio=()=>Response.json({candidates:[{content:{parts:[{text:'audio follows'},{inlineData:{data:btoa('\0\0\0\0'),mimeType:'audio/L16;rate=24000'}}]}}]});
test('free pool requires explicit free-tier declaration and never borrows legacy credentials',async()=>{
 assert.throws(()=>geminiAccounts({GEMINI_TTS_ACCOUNTS:JSON.stringify([{...first,freeTier:false}])}));
 assert.throws(()=>geminiAccounts({GEMINI_TTS_ACCOUNTS:JSON.stringify([first,{...second,apiKey:first.apiKey}])}));
 assert.equal(geminiAccounts({GEMINI_TTS_ACCOUNTS:JSON.stringify(Array.from({length:60},(_,i)=>({...first,projectId:`project-${i}`,apiKey:`key-${i}`})))}).length,60);
 const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return audio();};
 try {for(const config of [undefined,'invalid','[]']){const env=environment([],{GEMINI_TTS_ACCOUNTS:config});assert.equal((await worker.fetch(request(),env)).status,503);}assert.equal(calls,0);}finally{globalThis.fetch=original;}
});
test('provider refusals move through independent projects without a paid fallback',async()=>{
 const entries=[first,second,{...first,projectId:'project-third',apiKey:'third-key'}].map(item=>({...item,dailyRequestLimit:1}));
 const env=environment(entries);const original=globalThis.fetch;const keys=[],calls=new Map();
 globalThis.fetch=async(url,init)=>{assert.match(String(url),new RegExp(FREE_GEMINI_TTS_MODEL));assert.ok(!String(url).includes('?key='));const key=init.headers['x-goog-api-key'];keys.push(key);const used=calls.get(key)||0;calls.set(key,used+1);return used?Response.json({error:{message:'Daily quota exceeded'}},{status:429}):audio();};
 try {
  for(let i=0;i<3;i++)assert.equal((await worker.fetch(request(`نص ${i}`),env)).status,200);
  assert.equal((await worker.fetch(request('نفدت'),env)).status,429);
  assert.deepEqual(keys,['first-key','first-key','second-key','second-key','third-key','third-key','first-key','second-key']);
  const data=await status(env);assert.equal(data.geminiTtsAccounts.projectCount,3);assert.equal(data.usage.geminiFreeTtsDailyRequests,8);
  assert.ok(!JSON.stringify(data).includes('billed-legacy-key'));
 }finally{globalThis.fetch=original;}
});
test('concurrent requests remain on the current account and share accurate observational counters',async()=>{
 const env=environment([{...first,dailyRequestLimit:1,requestsPerMinute:1},{...first,apiKey:'sibling-key'},second]);const original=globalThis.fetch;const keys=[];globalThis.fetch=async(_url,init)=>{keys.push(init.headers['x-goog-api-key']);return audio();};
 try {const results=await Promise.all(Array.from({length:8},(_,i)=>worker.fetch(request(`نص ${i}`),env)));assert.equal(results.filter(r=>r.ok).length,8);assert.deepEqual(keys,Array(8).fill('first-key'));const data=(await status(env)).geminiTtsAccounts;assert.equal(data.projects[0].usage.requests,8);assert.equal(data.projects[1].usage.requests,0);}finally{globalThis.fetch=original;}
});
test('provider 429 records its cooldown and keeps the replacement project selected',async()=>{
 const env=environment([first,{...first,apiKey:'sibling-key'},second]);const original=globalThis.fetch;const keys=[];
 globalThis.fetch=async(_url,init)=>{keys.push(init.headers['x-goog-api-key']);return keys.length===1?Response.json({error:{message:'Rate limited'}},{status:429,headers:{'retry-after':'120'}}):audio();};
 try {
  assert.equal((await worker.fetch(request(),env)).status,200);assert.equal((await worker.fetch(request('جديد'),env)).status,200);
  assert.deepEqual(keys,['first-key','second-key','second-key']);
  const data=await status(env);assert.ok(data.geminiTtsAccounts.projects[0].usage.cooldownUntil>Date.now());assert.equal(data.geminiTtsAccounts.projects[0].usage.requests,1);
 }finally{globalThis.fetch=original;}
});
test('daily provider refusal records Pacific midnight without leaking credentials',async()=>{
 const env=environment([first]);const original=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({error:{message:'first-key GenerateRequestsPerDayPerProjectPerModel-FreeTier'}},{status:429});
 try {const res=await worker.fetch(request(),env);assert.equal(res.status,429);assert.ok(!(await res.text()).includes('first-key'));assert.equal((await status(env)).geminiTtsAccounts.projects[0].usage.cooldownUntil,geminiResetAt());}finally{globalThis.fetch=original;}
});
test('cached audio stays available after keys are removed without spending another request',async()=>{
 const env=environment([first]);const original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return audio();};
 try {const firstRes=await worker.fetch(request(),env);assert.equal(firstRes.status,200);assert.equal(firstRes.headers.get('content-type'),'audio/wav');delete env.GEMINI_TTS_ACCOUNTS;const cached=await worker.fetch(request(),env);assert.equal(cached.status,200);assert.equal(cached.headers.get('x-cache'),'HIT-KV');assert.equal(calls,1);}finally{globalThis.fetch=original;}
});
test('quota tracking failure and uncertain network failures stop synthesis without fallback',async()=>{
 const original=globalThis.fetch;const keys=[];globalThis.fetch=async(_url,init)=>{keys.push(init.headers['x-goog-api-key']);throw Error('Uncertain network result');};
 try {
  assert.equal((await worker.fetch(request(),environment([first,second],{AUDIO_QUOTA:undefined}))).status,503);assert.equal(keys.length,0);
  const env=environment([first,second]);assert.equal((await worker.fetch(request(),env)).status,504);assert.deepEqual(keys,['first-key']);assert.equal((await status(env)).geminiTtsAccounts.projects[0].usage.requests,1);
 }finally{globalThis.fetch=original;}
});
test('Pacific daily reset follows both winter and daylight-saving time',()=>{
 assert.equal(geminiDayKey(Date.UTC(2026,11,9,7,59)),'2026-12-08');
 assert.equal(geminiDayKey(Date.UTC(2026,11,9,8,0)),'2026-12-09');
 assert.equal(geminiResetAt(Date.UTC(2026,11,9,12)),Date.UTC(2026,11,10,8));
 assert.equal(geminiResetAt(Date.UTC(2026,6,9,12)),Date.UTC(2026,6,10,7));
});

test('public project status exposes display names only and retains compatibility with unnamed accounts',async()=>{
 const env=environment([{...first,accountName:'مستردم',privateNote:'do-not-expose'},second]);
 const data=(await status(env)).geminiTtsAccounts;
 assert.deepEqual(data.projects[0].accountNames,['مستردم']);
 assert.deepEqual(data.projects[1].accountNames,[]);
 assert.ok(!JSON.stringify(data).includes('first-key'));
 assert.ok(!JSON.stringify(data).includes('do-not-expose'));
 assert.throws(()=>geminiAccounts({GEMINI_TTS_ACCOUNTS:JSON.stringify([{...first,accountName:{apiKey:'bad'}}])}));
});

test('public name mapping supports existing secrets and malformed names do not block tracking',async()=>{
 const env=environment([first],{GEMINI_TTS_ACCOUNT_NAMES:JSON.stringify({'project-first':'مستردم','unused-project':'unused'})});
 assert.deepEqual((await status(env)).geminiTtsAccounts.projects[0].accountNames,['مستردم']);
 env.GEMINI_TTS_ACCOUNT_NAMES='invalid';
 const free=(await status(env)).geminiTtsAccounts;
 assert.equal(free.trackingReady,true);assert.deepEqual(free.projects[0].accountNames,[]);
});

test('exceeded local counts and an old cooldown never trigger a preemptive switch',async()=>{
 const env=environment([{...first,dailyRequestLimit:1,requestsPerMinute:1},second]);
 const quota=env.AUDIO_QUOTA.get('gemini-free:project-first');
 await quota.fetch('https://quota/gemini/reserve',{method:'POST',body:JSON.stringify({chars:5,observeOnly:true})});
 await quota.fetch('https://quota/gemini/cooldown',{method:'POST',body:JSON.stringify({until:Date.now()+60000})});
 const original=globalThis.fetch,keys=[];globalThis.fetch=async(_url,init)=>{keys.push(init.headers['x-goog-api-key']);return audio();};
 try {for(let i=0;i<2;i++)assert.equal((await worker.fetch(request(`مقطع ${i}`),env)).status,200);assert.deepEqual(keys,['first-key','first-key']);assert.equal((await status(env)).geminiTtsAccounts.activeProjectId,first.projectId);}finally{globalThis.fetch=original;}
});
test('the replacement account stays selected across requests, config reordering and the next day',async()=>{
 const env=environment([first,second]);const original=globalThis.fetch,originalNow=Date.now;const keys=[];
 globalThis.fetch=async(_url,init)=>{const key=init.headers['x-goog-api-key'];keys.push(key);return key==='first-key'?Response.json({error:{message:'Key rejected'}},{status:403}):audio();};
 try {
  assert.equal((await worker.fetch(request(),env)).status,200);
  const later=originalNow()+86400000;Date.now=()=>later;
  env.GEMINI_TTS_ACCOUNTS=JSON.stringify([second,first]);
  assert.equal((await worker.fetch(request('الغد'),{...env})).status,200);
  assert.deepEqual(keys,['first-key','second-key','second-key']);
  const state=(await status(env)).geminiTtsAccounts;assert.equal(state.activeProjectId,second.projectId);assert.equal(state.switchPolicy,'provider-rejection-only');
 }finally{globalThis.fetch=original;Date.now=originalNow;}
});
test('a non-JSON provider refusal switches accounts, but invalid successful audio does not',async()=>{
 const env=environment([first,second]);const original=globalThis.fetch,keys=[];
 globalThis.fetch=async(_url,init)=>{keys.push(init.headers['x-goog-api-key']);return keys.length===1?new Response('Service unavailable',{status:503}):audio();};
 try {
  assert.equal((await worker.fetch(request(),env)).status,200);assert.deepEqual(keys,['first-key','second-key']);
  globalThis.fetch=async(_url,init)=>{keys.push(init.headers['x-goog-api-key']);return new Response('Invalid JSON',{status:200});};
  assert.equal((await worker.fetch(request('تالف'),env)).status,502);assert.deepEqual(keys,['first-key','second-key','second-key']);
 }finally{globalThis.fetch=original;}
});
test('a late concurrent refusal never reverts a newer selection',async()=>{
 const third={...first,projectId:'project-third',apiKey:'third-key'};const env=environment([first,second,third]);
 const original=globalThis.fetch;const keys=[];let release,enteredResolve;
 const entered=new Promise(resolve=>{enteredResolve=resolve;});
 globalThis.fetch=async(_url,init)=>{
  const key=init.headers['x-goog-api-key'];keys.push(key);
  if(keys.length===1){enteredResolve();return new Promise(resolve=>{release=()=>resolve(new Response('Forbidden',{status:403}));});}
  return key==='third-key'?audio():new Response('Forbidden',{status:403});
 };
 try {
  const pending=worker.fetch(request('متأخر'),env);await entered;
  assert.equal((await worker.fetch(request('أحدث'),env)).status,200);
  release();assert.equal((await pending).status,200);
  assert.deepEqual(keys,['first-key','first-key','second-key','third-key','third-key']);
  assert.equal((await status(env)).geminiTtsAccounts.activeProjectId,third.projectId);
 }finally{globalThis.fetch=original;}
});

test('removing the selected credential falls back to the first remaining account',async()=>{
 const env=environment([first,second]);const original=globalThis.fetch;
 globalThis.fetch=async(_url,init)=>init.headers['x-goog-api-key']==='first-key'?new Response('Forbidden',{status:403}):audio();
 try {
  assert.equal((await worker.fetch(request(),env)).status,200);assert.equal((await status(env)).geminiTtsAccounts.activeProjectId,second.projectId);
  env.GEMINI_TTS_ACCOUNTS=JSON.stringify([first]);globalThis.fetch=async()=>audio();
  assert.equal((await status(env)).geminiTtsAccounts.activeProjectId,first.projectId);
  assert.equal((await worker.fetch(request('باقٍ'),env)).status,200);
 }finally{globalThis.fetch=original;}
});
