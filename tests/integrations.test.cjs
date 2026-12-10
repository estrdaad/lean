const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const source=fs.readFileSync(require.resolve('../integrations.js'),'utf8');
const status={status:'ok',quotaProtectionReady:true,secretsConfigured:{googleTts:true,gemini:true},kvPersistent:true,audioCachePersistent:true,usage:{chirpMonthlyChars:27,chirpMonthlyCap:900000,wavenetMonthlyChars:27,wavenetMonthlyCap:3600000,geminiDailyRequests:1,geminiTtsDailyRequests:0}};
async function run(fetch,saved=null){
 const elements=new Map();
 const element=()=>({textContent:'',dataset:{},children:[],addEventListener(){},append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}});
 const get=id=>{if(!elements.has(id)){const el=element();el.textContent=id.endsWith('-remaining')?'—':'';elements.set(id,el);}return elements.get(id);};
 const stored=new Map(saved?[['reader-integrations-status-v1',JSON.stringify(saved)]]:[]);
 vm.runInNewContext(source,{document:{getElementById:get,createElement:element},localStorage:{getItem:k=>stored.get(k)||null,setItem:(k,v)=>stored.set(k,v)},navigator:{},indexedDB:{},fetch,AbortController,setTimeout:()=>1,clearTimeout(){},Intl,Date,Number,JSON,Math});
 await new Promise(resolve=>setImmediate(resolve));return {get,stored};
}
test('integration page shows live reservations as gateway scope and persists a timestamp',async()=>{
 const {get,stored}=await run(async()=>({ok:true,json:async()=>status}));
 assert.match(get('freshness').textContent,/طلبات الوسيط فقط/);
 assert.match(get('protection').textContent,/فعّال/);
 assert.notEqual(get('wave-remaining').textContent,'—');
 assert.equal(get('wave-progress').hidden,false);
 assert.ok(JSON.parse(stored.get('reader-integrations-status-v1')).observedAt);
});
test('unavailable status with no snapshot leaves remaining allowance unknown, never zero',async()=>{
 const {get}=await run(async()=>{throw Error('Offline');});
 assert.equal(get('chirp-remaining').textContent,'—');
 assert.equal(get('wave-remaining').textContent,'—');
 assert.equal(get('freshness').dataset.state,'error');
 assert.match(get('freshness').textContent,/لا تعني صفرًا/);
});
test('offline integration page marks previous readings stale and never asserts active protection',async()=>{
 const {get}=await run(async()=>{throw Error('Offline');},{data:status,observedAt:Date.now()-3600000});
 assert.equal(get('freshness').dataset.state,'stale');
 assert.match(get('protection').textContent,/غير مؤكدة/);
 assert.match(get('storage-status').textContent,/آخر رصد/);
});

test('free Gemini projects show tracked attempts without inventing a remaining Google quota',async()=>{
 const free={...status,geminiTtsAccounts:{configured:true,trackingReady:true,keyCount:3,projectCount:2,projects:[{projectId:'first-project',dailyRequestLimit:null,usage:{requests:4,cooldownUntil:Date.now()+60000}},{projectId:'second-project',dailyRequestLimit:10,usage:{requests:2,cooldownUntil:0}}]}};
 const {get}=await run(async()=>({ok:true,json:async()=>free}));
 assert.match(get('gemini-free-status').textContent,/مشروع مستقل/);
 assert.match(get('gemini-free-balances').textContent,/حصة Google المتبقية غير معروفة/);
 assert.match(get('gemini-free-balances').textContent,/موعد اقترحه آخر رفض/);
 assert.match(get('gemini-free-balances').textContent,/الحد المسجّل/);
});

test('account cards show configured display names once per project without publishing extra credential fields',async()=>{
 const name='<img src=x onerror=alert(1)>';
 const data={...status,geminiTtsAccounts:{configured:true,projects:[{projectId:'first-project',accountNames:[name],keyCount:2,dailyRequestLimit:10,requestsPerMinute:3,usage:{requests:2,cooldownUntil:0}}]}};
 const {get}=await run(async()=>({ok:true,json:async()=>data}));
 const cards=get('gemini-account-list').children;assert.equal(cards.length,1);
 assert.equal(cards[0].children[1].textContent,name);
 assert.equal(cards[0].children[1].innerHTML,undefined);
 assert.equal(cards[0].dataset.projectId,'first-project');
});

test('account cards identify the selected project and describe refusal-only switching',async()=>{
 const data={...status,geminiTtsAccounts:{configured:true,trackingReady:true,keyCount:2,projectCount:2,activeProjectId:'second-project',projects:[{projectId:'first-project',accountNames:['الأول'],usage:{requests:20,cooldownUntil:Date.now()+60000}},{projectId:'second-project',accountNames:['الثاني'],usage:{requests:1,cooldownUntil:0}}]}};
 const {get}=await run(async()=>({ok:true,json:async()=>data}));
 const cards=get('gemini-account-list').children;
 assert.equal(cards[0].dataset.active,'false');assert.equal(cards[1].dataset.active,'true');
 assert.match(get('gemini-free-status').textContent,/التبديل بعد رفض Google فقط/);
});

test('overview identifies the active free account without claiming playback was tested',async()=>{
 const data={...status,geminiTtsAccounts:{configured:true,trackingReady:true,activeProjectId:'active',projects:[{projectId:'active',accountNames:['حساب القراءة'],usage:{requests:3}}]},usage:{...status.usage,geminiFreeTtsDailyRequests:3}};
 const {get}=await run(async()=>({ok:true,json:async()=>data}));
 assert.equal(get('current-account').textContent,'حساب القراءة');
 assert.equal(get('sound-card').dataset.state,'ready');
 assert.match(get('sound-detail').textContent,/لم نختبر/);
 assert.match(get('today-usage').textContent,/محاولة/);
 assert.match(get('archive-fallback-status').textContent,/تعذر التحقق/);
});
test('first-load failure clears all remote loading states and offers retry',async()=>{
 const {get}=await run(async()=>{throw Error('Offline');});
 for(const id of ['tts-accounts-status','gemini-free-status','gemini-account-list-status','gemini-usage','storage-status','archive-fallback-status']) assert.match(get(id).textContent,/تعذر/);
 assert.equal(get('sound-card').dataset.state,'error');
 assert.match(get('refresh').textContent,/إعادة المحاولة/);
});
test('stale snapshots do not present a ready service or fresh quota styling',async()=>{
 const {get}=await run(async()=>{throw Error('Offline');},{data:status,observedAt:Date.now()-3600000});
 assert.equal(get('sound-card').dataset.state,'stale');
 assert.equal(get('chirp-card').dataset.level,'unknown');
 assert.match(get('archive-fallback-status').textContent,/آخر رصد/);
});
test('quota warning and exhausted states reflect the library cap',async()=>{
 const data={...status,usage:{...status.usage,chirpMonthlyChars:850000,wavenetMonthlyChars:3600000}};
 const {get}=await run(async()=>({ok:true,json:async()=>data}));
 assert.equal(get('chirp-card').dataset.level,'warning');
 assert.equal(get('wave-card').dataset.level,'critical');
 assert.match(get('wave-caption').textContent,/بلغ سقف المكتبة/);
});
