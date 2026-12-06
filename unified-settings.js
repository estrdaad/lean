/* One compact, mobile-first home for existing reader and service controls. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const modal = $('modal-appearance');
  const palette = {
    forest: {name:'غابة',solid:'#2B503C',soft:'#E6EBDD',cover:'#43634B',night:'#B7D4A9'},
    sage: {name:'مريمية',solid:'#4D6254',soft:'#E6EBE3',cover:'#667C68',night:'#B7C9B3'},
    slate: {name:'أزرق رمادي',solid:'#536574',soft:'#E5E9ED',cover:'#71818D',night:'#B9CADA'},
    clay: {name:'طين',solid:'#795E51',soft:'#EEE5DE',cover:'#927667',night:'#D8BBAA'},
    mauve: {name:'خزامى',solid:'#6E6075',soft:'#EBE5EE',cover:'#88778E',night:'#CCBED5'},
    sand: {name:'رمل',solid:'#71684F',soft:'#EEEADF',cover:'#8B8065',night:'#D2C8AD'}
  };
  let accent = 'forest', lastTrigger;
  try { const saved=localStorage.getItem('reader-accent-v1'); if (palette[saved]) accent=saved; } catch {}
  function applyAccent() {
    const p=palette[accent], dark=document.body.dataset.theme==='dark';
    const values={ '--brand-solid':p.solid,'--brand-soft':p.soft,'--brand-cover':p.cover,'--brand-night':p.night,
      '--libby-teal':dark?p.night:p.solid,'--libby-teal-hover':p.solid,'--libby-teal-light':dark?({forest:'#304B38',sage:'#344139',slate:'#34404A',clay:'#453B35',mauve:'#403847',sand:'#423E32'})[accent]:p.soft,'--accent':dark?p.night:p.solid };
    for (const [key,value] of Object.entries(values)) document.body.style.setProperty(key,value);
    document.body.dataset.accent=accent;
  }
  for (const [key,p] of Object.entries(palette)) {
    const label=document.createElement('label'); label.className='settings-swatch'; label.title=p.name;
    const input=document.createElement('input'); input.type='radio'; input.name='reader-accent'; input.value=key; input.checked=key===accent; input.setAttribute('aria-label',p.name);
    const swatch=document.createElement('span'); swatch.style.backgroundColor=p.solid;
    input.onchange=()=>{accent=key;applyAccent();try {localStorage.setItem('reader-accent-v1',key);}catch{}};
    label.append(input,swatch);$('settings-colors').append(label);
  }
  applyAccent();
  new MutationObserver(applyAccent).observe(document.body,{attributes:true,attributeFilter:['data-theme']});
  function select(section, focus=false) {
    if (!['reading','audio','services','discuss'].includes(section)) section='reading';
    modal.querySelectorAll('[data-settings-tab]').forEach(tab=>{
      const active=tab.dataset.settingsTab===section;
      tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;
      $(tab.getAttribute('aria-controls')).hidden=!active;
      if(active&&focus)tab.focus();
    });
    modal.querySelector('.settings-body').scrollTop=0;
  }
  function sync() {
    if(!window.LibbyApp)return;
    $('settings-font').value=window.LibbyApp.state.font;
    $('reader-line-spacing').value=String(window.LibbyApp.state.lineHeight);
    $('reader-text-alignment').value=window.LibbyApp.state.textAlign;
    window.ReaderVoice?.populateSettingsForm();
    modal.querySelectorAll('[data-theme-val]').forEach(button=>{const active=button.dataset.themeVal===(window.LibbyApp.state.theme==='warm'?'sepia':window.LibbyApp.state.theme);button.classList.toggle('is-selected',active);button.setAttribute('aria-pressed',String(active));});
  }
  function open(section='reading',chat=false) {
    if(chat){openChat();return;}
    if($('reader-chat-dialog')?.open)$('reader-chat-dialog').close();
    lastTrigger=document.activeElement;
    const dock=$('voice-ai-dock');if(dock)dock.hidden=true;
    for(const id of ['ae-usage','ae-chapter-dialog']) if($(id)?.open)$(id).close();
    document.querySelectorAll('.modal-backdrop').forEach(el=>el.classList.remove('is-open'));
    $('reader-tools-panel').hidden=true;
    $('reader-tools-toggle').setAttribute('aria-expanded','false');
    modal.classList.add('is-open');select(section);sync();
    modal.querySelector(`[data-settings-tab="${section}"]`)?.focus({preventScroll:true});
  }
  function close() { modal.classList.remove('is-open');lastTrigger?.focus({preventScroll:true}); }
  function openChat() {
    const dialog=$('reader-chat-dialog');if(!dialog)return;
    close();$('voice-ai-dock').hidden=true;window.ReaderVoice?.pause();
    const state=window.LibbyApp.state;
    $('reader-chat-context').textContent=state.currentChapterTitle||window.BookLibrary.activeBook.title;
    if(!dialog.open)dialog.showModal();
    $('reader-chat-close').focus({preventScroll:true});
  }
  window.ReaderSettings={open,close,openChat,get isOpen(){return modal.classList.contains('is-open');}};
  $('settings-done').onclick=close;
  modal.querySelector('.btn-close-modal').addEventListener('click',event=>{event.stopImmediatePropagation();close();},true);
  modal.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}});
  modal.addEventListener('click',event=>{if(event.target===modal){event.stopImmediatePropagation();close();}},true);
  $('settings-font').onchange=event=>window.LibbyApp.applyFont(event.target.value);
  modal.querySelectorAll('[data-settings-tab]').forEach(tab=>{
    tab.onclick=()=>select(tab.dataset.settingsTab);
    tab.onkeydown=event=>{
      const tabs=[...modal.querySelectorAll('[data-settings-tab]')], i=tabs.indexOf(tab);
      const next=event.key==='ArrowLeft'?(i+1)%tabs.length:event.key==='ArrowRight'?(i+tabs.length-1)%tabs.length:event.key==='Home'?0:event.key==='End'?tabs.length-1:null;
      if(next!==null){event.preventDefault();select(tabs[next].dataset.settingsTab,true);}
    };
  });
  new MutationObserver(()=>{if(modal.classList.contains('is-open'))sync();}).observe(modal,{attributes:true,attributeFilter:['class']});
  function details(title,id) {
    const el=document.createElement('details');if(id)el.id=id;
    const summary=document.createElement('summary');summary.textContent=title;el.append(summary);return el;
  }
  function field(id,destination,label) {
    const input=$(id);if(!input)return;
    const row=input.closest('.vai-field,.vai-check-row')||input;
    if(label){const text=row.querySelector('label');if(text){const value=text.querySelector('#vai-rate-label');text.textContent=label;if(value)text.append(' ',value);}else if(row.matches('label')){for(const node of [...row.childNodes])if(node.nodeType===Node.TEXT_NODE)node.textContent=label;}}
    destination.append(row);
  }
  async function initialize() {
    await window.BookLibrary.ready;await window.LibbyApp.ready;
    if(!window.ReaderVoice)await new Promise(resolve=>window.addEventListener('reader-voice-ready',resolve,{once:true}));
    const audio=$('settings-audio'),services=$('settings-services'),discuss=$('settings-discuss');
    for(const el of [audio,services,discuss])el.replaceChildren();
    const options=document.querySelector('#audio-edition .ae-options');if(options)audio.append(options);
    field('vai-set-engine',audio,'محرك الصوت');field('vai-set-voice',audio,'الصوت');
    const advancedAudio=details('خيارات متقدمة');
    field('vai-set-rate',advancedAudio,'سرعة التوليد');field('vai-set-autoturn',advancedAudio,'متابعة النص تلقائيًا');
    const bookmark=options?.querySelector('[data-action="bookmark"]');if(bookmark){bookmark.classList.add('library-button');advancedAudio.append(bookmark);}
    audio.append(advancedAudio);
    for(const [id,label]of [['vai-set-proxy','رابط خدمة التحويل'],['vai-set-tts-key','مفتاح Google TTS'],['vai-set-gemini-key','مفتاح Gemini']])field(id,services,label);
    const note=document.createElement('p');note.className='settings-note';note.textContent='المفاتيح محفوظة في هذا المتصفح فقط.';services.append(note);
    const usage=details('الاستخدام والتخزين','settings-usage');
    const old=$('ae-usage');
    for(const id of ['ae-source','ae-part','ae-storage','ae-usage-status'])if($(id))usage.append($(id));
    const quota=old.querySelector('.ae-quota');if(quota)usage.append(quota);
    const batch=document.querySelector('#voice-ai-dock .vai-batch-card');if(batch)usage.append(batch);
    for(const [id,label]of [['vai-clear-cache','مسح الصوت المحفوظ'],['vai-clear-chat','مسح المحادثة']]){const button=$(id);button.textContent=label;usage.append(button);}
    const bypass=$('vai-bypass-daily-btn');if(bypass){bypass.textContent='تجاوز الحد اليومي للصوت';usage.append(bypass);}
    services.append(usage);
    field('vai-set-model',discuss,'نموذج النقاش');field('vai-set-concise',discuss,'إجابات مختصرة');field('vai-set-speak-reply',discuss,'قراءة الردود صوتيًا');
    const afterChapter=details('بعد نهاية الفصل');
    field('vai-set-auto-reflection',afterChapter,'تعليق تلقائي');field('vai-set-reflection-mode',afterChapter,'نوع التعليق');field('vai-set-auto-next-ch',afterChapter,'متابعة الفصل التالي');discuss.append(afterChapter);
    const chatButton=$('btn-gemini-discuss');chatButton.className='library-button primary';chatButton.textContent='محادثة';discuss.prepend(chatButton);
    const chatDialog=document.createElement('dialog');chatDialog.id='reader-chat-dialog';chatDialog.setAttribute('aria-labelledby','reader-chat-title');
    chatDialog.innerHTML='<header class="reader-chat-header"><div><h2 id="reader-chat-title">محادثة</h2><p id="reader-chat-context"></p></div><div><button type="button" id="reader-chat-settings" aria-label="إعدادات المحادثة">'+(window.ReaderIcons?.settings||'الإعدادات')+'</button><button type="button" id="reader-chat-close" aria-label="إغلاق المحادثة">'+(window.ReaderIcons?.x||'إغلاق')+'</button></div></header>';
    const chatPanel=document.querySelector('[data-vai-panel="discuss"]');chatPanel.hidden=false;chatDialog.append(chatPanel);document.body.append(chatDialog);
    const chatUsage=details('استخدام النقاش');
    for(const id of ['vai-discuss-quota-text','vai-discuss-bypass-btn'])if($(id))chatUsage.append($(id));discuss.append(chatUsage);
    const stopReply=$('vai-stop-reply-audio');if(stopReply)chatDialog.querySelector('.reader-chat-header>div:last-child').prepend(stopReply);
    const switchRead=$('vai-switch-to-read');switchRead.hidden=true;discuss.append(switchRead);
    switchRead.addEventListener('click',event=>{event.stopImmediatePropagation();chatDialog.close();close();},true);
    chatPanel.querySelector('.vai-controls-row')?.remove();
    const labels=['تلخيص','الفكرة','سؤال','مثال'];chatPanel.querySelectorAll('.vai-chip').forEach((button,index)=>{button.textContent=labels[index];});
    $('vai-chat-input').placeholder='اسأل عن المقطع…';$('vai-chat-input').setAttribute('aria-label','رسالتك');
    $('reader-chat-close').onclick=()=>chatDialog.close();$('reader-chat-settings').onclick=()=>open('discuss');
    chatDialog.addEventListener('close',()=>{if(!modal.classList.contains('is-open'))$('btn-hud-appearance').focus({preventScroll:true});});
    // Relocate the original controls, keeping their listeners and features.
    const tools=details('أدوات الكتاب');tools.className='settings-book-tools';
    const actions=document.createElement('div');actions.className='settings-action-grid';tools.append(actions);$('settings-reading').prepend(tools);
    for(const id of ['btn-hud-toc','btn-hud-search','btn-hud-bookmark','reader-back-btn'])if($(id))actions.append($(id));
    const marks=document.createElement('button');marks.type='button';marks.className='library-button';marks.textContent='علاماتي';marks.onclick=()=>window.LibbyApp.openBookmarks();actions.append(marks);
    for(const child of [...$('reader-tools-panel').children])actions.append(child);
    $('btn-gemini-discuss').textContent='محادثة';$('btn-voice-read').textContent='استماع';
    $('saved-page-actions').classList.add('settings-saved-page');
    tools.addEventListener('click',event=>{if(event.target.closest('button'))close();},true);
    $('reader-tools-toggle').hidden=true;
    const audioActions=document.createElement('div');audioActions.className='settings-action-grid';
    const audioHeader=document.querySelector('#audio-edition .ae-header');
    for(const button of [...audioHeader.querySelectorAll('button')]){
      if(button.dataset.action==='usage')continue;
      button.className='library-button';button.textContent=button.dataset.action==='parts'?'الفصول والعلامات':'إغلاق المشغّل';audioActions.append(button);
    }
    audioHeader.hidden=true;audio.prepend(audioActions);
    const saver=$('vai-save-settings');saver.hidden=true;services.append(saver);
    modal.addEventListener('change',event=>{
      if(event.target.id.startsWith('vai-set-')){saver.click();$('settings-save-status').textContent='حُفظت التغييرات';}
      modal.querySelectorAll('[data-theme-val]').forEach(button=>{const active=button.dataset.themeVal===(window.LibbyApp.state.theme==='warm'?'sepia':window.LibbyApp.state.theme);button.classList.toggle('is-selected',active);button.setAttribute('aria-pressed',String(active));});
    });
    // Consolidate every settings entry point without creating another window.
    $('btn-hud-appearance').addEventListener('click',event=>{event.stopImmediatePropagation();open('reading');},true);
    const label=$('btn-hud-appearance').querySelector('.hud-control-label');if(label)label.textContent='الإعدادات';
    $('btn-hud-appearance').innerHTML=window.ReaderIcons?.settings||'الإعدادات';
    $('btn-hud-appearance').setAttribute('aria-label','الإعدادات');$('btn-hud-appearance').title='الإعدادات';
    const entry=document.createElement('button');entry.type='button';entry.className='library-button';entry.textContent='الإعدادات';entry.onclick=()=>open();
    document.querySelector('.library-menu>div').prepend(entry);
    sync();
  }
  initialize().catch(error=>{console.error('Settings initialization failed:',error);$('settings-save-status').textContent='تعذر تحميل بعض الإعدادات. أعد فتح الصفحة.';});
})();
