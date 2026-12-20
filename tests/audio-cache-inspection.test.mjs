import test from 'node:test';import assert from 'node:assert/strict';import worker from '../voice-bridge/worker.mjs';
const hashes=[{chirp:'1'.repeat(64),gemini:'2'.repeat(64)}];
const request=()=>new Request('https://worker.test/audio-cache-status',{method:'POST',headers:{origin:'https://estrdaad.github.io','content-type':'application/json'},body:JSON.stringify({hashes})});
test('R2 hit remains available even when the KV list daily allowance is exhausted',async()=>{
  let kvReads=0,heads=0;
  const env={AUDIO_QUOTA:{idFromName:()=>'',get:()=>({fetch:async()=>new Response('{}',{status:200})})},AUDIO_R2:{head:async key=>{heads++;return key.includes('gemini-tts')?{}:null;}},QUOTA_KV:{list:async()=>{throw Error('KV list() limit exceeded');},get:async()=>{kvReads++;throw Error('KV unavailable');}}};
  const response=await worker.fetch(request(),env);
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{available:true,cached:[true]});assert.equal(kvReads,0);assert.equal(heads,2);
});
test('failed inspection returns a controlled CORS-enabled error instead of cache miss or Worker exception',async()=>{
  const response=await worker.fetch(request(),{QUOTA_KV:{get:async()=>{throw Error('Read limit');}}});
  assert.equal(response.status,503);assert.equal(response.headers.get('access-control-allow-origin'),'https://estrdaad.github.io');
  assert.equal((await response.json()).available,false);
});
