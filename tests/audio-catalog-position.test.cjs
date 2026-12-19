const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../audio-edition.js'),'utf8');
const methods=source.slice(source.indexOf('  function catalogPosition()'),source.indexOf('  const normalizeSearch='));
function setup(snapshot,options={}){
  const badge={hidden:true,textContent:''},attributes={},scrolls=[];
  const summary={dataset:{chapter:'destination'},querySelector:()=>badge,setAttribute:(key,value)=>attributes[key]=value,removeAttribute:key=>delete attributes[key]};
  const row={scrollIntoView:options=>scrolls.push(options)};
  const section={dataset:{chapterId:'destination'},querySelector:()=>row};
  const context={voice:{snapshot,getChapterParts:()=>[{blockIndexes:[7]}]},selected:options.selected||'old',pendingBlock:options.pendingBlock??null,saved:options.saved||{},screen:{hidden:false,querySelectorAll:()=>[summary]},followedPart:'destination:0',requestAnimationFrame:fn=>fn(),fillParts:()=>{},updateParts:()=>{},$:id=>id==='chapter-dialog'?{open:true}:{children:[section]}};
  vm.createContext(context);vm.runInContext(methods,context);
  return {context,badge,attributes,scrolls,section};
}
test('a loading destination is marked and scrolled to on every catalog opening',()=>{
  const {context,badge,attributes,scrolls,section}=setup({chapterId:'destination',part:0,phase:'loading'});
  context.markCurrentChapter();context.followCurrent(true);context.followCurrent(true);
  assert.equal(attributes['aria-current'],'location');assert.equal(badge.hidden,false);
  assert.equal(badge.textContent,'جارٍ الانتقال إلى هذا الفصل');assert.equal(section.open,true);assert.equal(scrolls.length,2);
});
test('playing and paused chapters have distinct location labels',()=>{
  for(const [state,label] of [[{playing:true},'تستمع الآن'],[{paused:true},'توقفت هنا']]){
    const {context,badge}=setup({chapterId:'destination',part:0,...state});context.markCurrentChapter();assert.equal(badge.textContent,label);
  }
});
test('before playback, the catalog uses the selected reading block or saved listening part',()=>{
  const reading=setup({}, {selected:'destination',pendingBlock:7});assert.equal(reading.context.catalogPosition().part,0);
  const saved=setup({}, {selected:'destination',saved:{chapterId:'destination',part:3}});assert.equal(saved.context.catalogPosition().part,3);
  saved.context.markCurrentChapter();assert.equal(saved.badge.textContent,'موضعك الحالي');
});
