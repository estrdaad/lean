const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const script=fs.readFileSync(require.resolve('../audio-production.js'),'utf8');
const method=script.slice(script.indexOf('  async function downloadSavedBook('),script.indexOf('  async function run('));
function setup({abort=false}={}){
  const sources=Array.from({length:6},(_,i)=>({id:String(i),text:'text-'+i,voice:'voice',kind:'قراءة',title:'chapter'}));
  const saved=new Map(),states=new Map(),calls=[];let parallel=0,maxParallel=0;
  const key=source=>JSON.stringify(['book',source.text,source.voice,'prepared-pcm24-v1']);saved.set(key(sources[0]),{id:'local'});
  const button=()=>({disabled:false,textContent:'',attrs:{},setAttribute(k,v){this.attrs[k]=v;}});
  const context={busy:false,make:button(),download:button(),stop:{hidden:true},status:{},controller:null,bookKey:()=> 'book',hash:async text=>text,AbortController,DOMException,Blob,
    window:{dispatchEvent(){}},Event,localStorage:{setItem(){}},navigator:{storage:{persist:async()=>true}},
    tx:async(_store,_mode,fn)=>fn({get:key=>saved.get(key),put:(value,key)=>saved.set(key,value)}),
    setSourceState:(source,phase)=>states.set(source.id,phase),normalizeAudio:async()=>({bytes:new ArrayBuffer(48),duration:1}),refresh:async()=>{},
    voice:{editionSources:async function*(){yield* sources;},synthesizeEditionSource:async(source,options)=>{
      calls.push({id:source.id,...options});parallel++;maxParallel=Math.max(maxParallel,parallel);
      try{
        await new Promise((resolve,reject)=>{if(abort)options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});else setTimeout(resolve,10);});
        if(source.id==='2')throw Object.assign(Error('Missing'),{status:404});
        if(source.id==='4')throw Object.assign(Error('Unavailable'),{status:503});
        return {blob:new Blob(['audio'])};
      }finally{parallel--;}
    }}
  };vm.createContext(context);vm.runInContext(method,context);
  return {context,states,calls,saved,get maxParallel(){return maxParallel;}};
}
test('one click downloads all available sources with bounded parallelism, skipping local audio and never enabling generation',async()=>{
  const state=setup(),result=await state.context.downloadSavedBook();
  assert.equal(result.downloaded,3);assert.equal(result.local,1);assert.equal(result.missing,1);assert.equal(result.failed,1);
  assert.equal(state.maxParallel,3);assert.equal(state.calls.length,5);assert.ok(state.calls.every(call=>call.cacheOnly===true));
  assert.equal(state.states.get('5'),'ready');assert.equal(state.context.busy,false);
  const second=await state.context.downloadSavedBook();assert.equal(second.downloaded,0);assert.equal(second.local,4);assert.equal(state.calls.length,7);
});
test('stopping a parallel download settles active requests and unlocks the controls',async()=>{
  const state=setup({abort:true}),pending=state.context.downloadSavedBook();
  await new Promise(resolve=>setImmediate(resolve));state.context.controller.abort();
  const result=await pending;
  assert.equal(result.stopped,true);assert.equal(state.context.busy,false);assert.equal(state.context.download.disabled,false);assert.equal(state.context.stop.hidden,true);
  assert.ok([...state.states.values()].every(phase=>phase!=='checking'));
});
