const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../reader-voice.js'),'utf8');
const helpers=source.slice(source.indexOf('  function archiveVoiceCandidates('),source.indexOf('  /**\n   * Synthesizes a 2–5 minute'));
const method=source.slice(source.indexOf('    async synthesizeEditionSource('),source.indexOf('    get archive()'));
function api(responder,{readers=[{id:'voice',wavenetId:'wave'}],remote=null}={}){
  const calls=[];
  const voice=vm.runInNewContext(helpers+`({${method}})`,{
    Core:{CHIRP3_VOICES:readers,LIMITS:{TTS_SINGLE_REQUEST_MAX_CHARS:100},splitForSingleTtsRequest:()=>['one','two'],makeAudioCacheKey:()=>''},settings:{speakingRate:1,proxyUrl:'https://storage.test'},DOMException,TextEncoder,crypto:require('node:crypto').webcrypto,cachedAudioKeys:new Set(),fetch:async(_url,options)=>({ok:true,json:async()=>({available:true,cached:remote||JSON.parse(options.body).hashes.map(()=>false)})}),
    synthesizeSelectedEngine:async(text,_signal,opts)=>{calls.push({text,...opts});return responder(text,opts);},
    concatAudioBlobs:async blobs=>blobs.join('|'),
  });return {voice,calls};
}
const missing=()=>{throw Object.assign(Error('Missing'),{status:404});};
test('recovers slices cached by different engines without any synthesis',async()=>{
  const {voice,calls}=api((text,opts)=>text==='one'&&opts.forceEngine==='gemini-free'||text==='two'&&opts.forceEngine==='chirp3'?{blob:text,engine:opts.forceEngine}:missing());
  assert.equal((await voice.synthesizeEditionSource({text:'one two',voice:'voice'},{cacheOnly:true})).blob,'one|two');
  assert.ok(calls.every(call=>call.cacheOnly===true));
});
test('generates only the missing slice, keeping the already archived slice',async()=>{
  const {voice,calls}=api((text,opts)=>text==='one'||!opts.cacheOnly?{blob:text,engine:opts.forceEngine}:missing());
  assert.equal((await voice.synthesizeEditionSource({text:'one two',voice:'voice'})).blob,'one|two');
  assert.deepEqual(calls.filter(call=>!call.cacheOnly).map(call=>call.text),['two']);
});
test('storage failure blocks regeneration rather than treating unknown as missing',async()=>{
  const {voice,calls}=api(()=>{throw Object.assign(Error('Storage unavailable'),{status:503});});
  await assert.rejects(voice.synthesizeEditionSource({text:'one two',voice:'voice'}),/Storage unavailable/);
  assert.ok(calls.every(call=>call.cacheOnly));
});
test('WaveNet recovery uses the chapter voice rather than the global settings voice',async()=>{
  const {voice,calls}=api((text,opts)=>opts.forceEngine==='wavenet'?{blob:text,engine:'wavenet'}:missing());
  await voice.synthesizeEditionSource({text:'one two',voice:'voice'},{cacheOnly:true});
  assert.ok(calls.filter(call=>call.forceEngine==='wavenet').every(call=>call.wavenetVoice==='wave'));
});
test('recovers an earlier chapter voice instead of spending quota on the new assigned voice',async()=>{
  const {voice,calls}=api((text,opts)=>opts.voice==='old'&&opts.forceEngine==='gemini-free'?{blob:text,engine:'gemini-tts'}:missing(),{readers:[{id:'voice',wavenetId:'wave'},{id:'old',wavenetId:'old-wave'}],remote:[false,true]});
  const result=await voice.synthesizeEditionSource({text:'one two',voice:'voice'});
  assert.equal(result.blob,'one|two');assert.equal(result.voice,'old');assert.ok(calls.every(call=>call.cacheOnly&&call.voice==='old'));
});
