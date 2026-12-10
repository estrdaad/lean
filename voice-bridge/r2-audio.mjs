// Dedicated-bucket application guard. Other account consumers are outside this ledger.
export const R2_SAFE_LIMITS = Object.freeze({bytes:8_000_000_000,writes:800_000,reads:8_000_000});
export async function r2Budget(storage, request) {
  const month=new Date().toISOString().slice(0,7), key=`r2:${month}`;
  if(request.method==='GET') return Response.json({limits:R2_SAFE_LIMITS,storageBytes:Number(await storage.get('r2:bytes'))||0,...await storage.get(key),...await storage.get('r2:halt')});
  if(new URL(request.url).pathname==='/r2/halt'){await storage.put('r2:halt',{halted:true,reason:'storage-unavailable'});return Response.json({ok:true});}
  let body;try{body=await request.json();}catch{return new Response('Invalid JSON',{status:400});}
  if(!['read','write'].includes(body.kind)||!Number.isSafeInteger(body.bytes)||body.bytes<0)return new Response('Invalid reservation',{status:400});
  const result=await storage.transaction(async tx=>{
    if(await tx.get('r2:halt'))return {allowed:false,reason:'storage-unavailable'};
    const state=await tx.get(key)||{reads:0,writes:0};const bytes=Number(await tx.get('r2:bytes'))||0;
    const field=body.kind==='read'?'reads':'writes';
    if(state[field]+1>R2_SAFE_LIMITS[field]||bytes+body.bytes>R2_SAFE_LIMITS.bytes){const reason=bytes+body.bytes>R2_SAFE_LIMITS.bytes?'storage':'operations';await tx.put(key,{...state,halted:true,reason});return {allowed:false,reason};}
    if(state.halted)return {allowed:false,reason:state.reason};
    await tx.put(key,{...state,[field]:state[field]+1});
    if(body.bytes)await tx.put('r2:bytes',bytes+body.bytes);
    return {allowed:true};
  });
  return Response.json(result,{status:result.allowed?200:429});
}
function guard(env){if(!env.AUDIO_QUOTA)throw Error('R2 guard unavailable');return env.AUDIO_QUOTA.get(env.AUDIO_QUOTA.idFromName('audio-r2-budget'));}
async function reserve(env,kind,bytes=0){try{return (await guard(env).fetch('https://quota/r2/reserve',{method:'POST',body:JSON.stringify({kind,bytes})})).ok;}catch{return false;}}
export async function audioArchiveStatus(env){
  if(!env.AUDIO_R2)return {primary:'drive',active:'drive',r2Configured:false,reason:'not-configured'};
  try{const r=await guard(env).fetch('https://quota/r2/status');if(!r.ok)throw Error('Unavailable');const budget=await r.json();return {primary:'r2',active:budget.halted?'drive':'r2',r2Configured:true,reason:budget.reason||null,budget};}
  catch{return {primary:'r2',active:'drive',r2Configured:true,reason:'guard-unavailable'};}
}
export async function getR2Audio(env,key){
  if(!env.AUDIO_R2||!await reserve(env,'read'))return null;
  try{const object=await env.AUDIO_R2.get(key);return object?{bytes:await object.arrayBuffer(),metadata:object.customMetadata||{}}:null;}catch{await halt(env);return null;}
}
export async function putR2Audio(env,key,bytes,metadata={}){
  const size=bytes?.byteLength??bytes?.length??0;
  if(!env.AUDIO_R2||!size||!await reserve(env,'write',size))return false;
  try{await env.AUDIO_R2.put(key,bytes,{customMetadata:Object.fromEntries(Object.entries(metadata).map(([k,v])=>[k,String(v)]))});return true;}catch{await halt(env);return false;}
}
export async function hasR2Audio(env,key){if(!env.AUDIO_R2||!await reserve(env,'read'))return false;try{return Boolean(await env.AUDIO_R2.head(key));}catch{await halt(env);return false;}}
async function halt(env){try{await guard(env).fetch('https://quota/r2/halt',{method:'POST',body:JSON.stringify({reason:'storage-unavailable'})});}catch{}}
