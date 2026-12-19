/* Icon-only library controls; book loading and reader behavior stay with their owners. */
(() => {
  'use strict';
  const paths={grid:'<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',palette:'<path d="M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.4-3.4 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-3 9 9 0 0 0-9-9Z"/><path d="M7.5 10h.01M10 6.5h.01M15 7h.01M17.5 11h.01"/>',plus:'<path d="M12 4v16M4 12h16"/>',refresh:'<path d="M20 7V3m0 4h-4M4 17v4m0-4h4M20 7a8 8 0 0 0-14-2M4 17a8 8 0 0 0 14 2"/>',arrow:'<path d="M9 5 2 12l7 7M3 12h12a5 5 0 0 0 0-10"/>'};
  document.querySelectorAll('[data-library-icon]').forEach(element=>{
    const name=element.dataset.libraryIcon;
    element.innerHTML=paths[name]?`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`:window.ReaderIcons?.[name]||'';
  });
  const library=document.getElementById('book-library');
  async function enterReader(){await window.BookLibrary.ready;window.BookLibrary.close();window.LibbyApp.openReader();}
  library.addEventListener('click',async event=>{
    const button=event.target.closest('[data-library-command]');if(!button)return;
    const action=button.dataset.libraryCommand;
    if(action==='grid'||action==='list'){
      library.dataset.layout=action;
      library.querySelectorAll('[data-library-command="grid"],[data-library-command="list"]').forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.libraryCommand===action)));return;
    }
    if(action==='search'){
      const box=document.getElementById('library-search-box');box.hidden=!box.hidden;button.setAttribute('aria-expanded',String(!box.hidden));
      if(!box.hidden)document.getElementById('library-search').focus();return;
    }
    if(action==='home'){library.scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});return;}
    if(action==='refresh'){
      button.disabled=true;try{await window.BookLibrary.open();}finally{button.disabled=false;}return;
    }
    await enterReader();
    if(action==='marks')window.LibbyApp.openBookmarks();
    if(action==='appearance')window.ReaderSettings?.open('reading');
    if(action==='audio')window.AudioEdition?.openCatalog();
  });
})();
