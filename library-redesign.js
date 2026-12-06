/* Figma's Arabic library design, composed around the existing reader engines. */
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const number = n => Number(n).toLocaleString('ar-SA');
  const audio = () => window.AudioEdition?.open();
  const reflow = () => requestAnimationFrame(() => window.LibbyApp.recalculatePagination());

  function updateProgress() {
    const { state } = window.LibbyApp;
    const book = window.BookLibrary.activeBook;
    const percent = state.totalPages > 1 ? Math.round((state.currentPage - 1) / (state.totalPages - 1) * 100) : 0;
    const label = percent ? `أنجزت ${number(percent)}٪ من الكتاب` : '';
    byId('resume-progress').value = byId('detail-progress').value = percent;
    byId('resume-progress-label').textContent = byId('detail-progress-label').textContent = label;
    byId('resume-chapter').textContent = state.currentSubheadingTitle && state.currentSubheadingTitle !== state.currentChapterTitle
      ? `${state.currentChapterTitle} — ${state.currentSubheadingTitle}`
      : (state.currentChapterTitle || 'عد إلى الفكرة التي توقفت عندها.');
    byId('btn-start-reading-text').textContent = 'فتح';
    for (const element of document.querySelectorAll('[data-rail-chapter]')) {
      const chapter = state.chapterPages.find(ch => ch.id === element.dataset.railChapter);
      const active = chapter && state.currentChapterTitle === chapter.title;
      if (active) element.setAttribute('aria-current', 'location'); else element.removeAttribute('aria-current');
      element.querySelector('small').textContent = active ? 'تقرأ الآن' : chapter ? `الصفحة ${number(chapter.page)}` : 'انتقل إلى الفصل';
    }
    document.title = byId('book-library').hidden ? `${book.title} — مكتبة` : 'مكتبة — مساحة لفكرة جديدة';
  }

  function applyActiveCover() {
    const book = window.BookLibrary?.activeBook;
    const src = window.BookLibrary?.coverSrc?.(book);
    if (!src) return;
    for (const container of document.querySelectorAll('.resume-cover, .detail-editorial-cover')) {
      container.classList.add('has-cover-image');
      let img = container.querySelector('img.book-cover-img');
      if (!img) {
        img = document.createElement('img');
        img.className = 'book-cover-img';
        img.alt = '';
        container.prepend(img);
      }
      if (img.getAttribute('src') !== src) img.src = src;
    }
  }

  async function initialize() {
    await window.BookLibrary.ready;
    await window.LibbyApp.ready;
    const book = window.BookLibrary.activeBook;
    for (const id of ['detail-cover-title', 'resume-cover-title', 'resume-title']) byId(id).textContent = book.title;
    for (const id of ['detail-cover-author', 'resume-cover-author', 'resume-author']) byId(id).textContent = book.author.replace(/\s*\([^)]*\)/g, '');
    byId('resume-reading').onclick = () => { window.BookLibrary.close(); window.LibbyApp.openReader(); };
    byId('detail-back').onclick = () => window.BookLibrary.open();
    byId('reader-prev-page').onclick = () => window.LibbyApp.prevPage();
    byId('reader-next-page').onclick = () => window.LibbyApp.nextPage();
    byId('sidebar-audio').onclick = audio;
    byId('reading-sidebar-close').onclick = () => { document.body.classList.add('sidebar-collapsed'); reflow(); byId('btn-hud-toc').focus(); };
    byId('btn-hud-toc').addEventListener('click', event => {
      if (!matchMedia('(min-width: 1100px)').matches) return;
      event.stopImmediatePropagation();
      document.body.classList.toggle('sidebar-collapsed'); reflow();
    }, true);
    for (const chapter of book.toc) {
      const button = document.createElement('button'); button.type = 'button'; button.dataset.railChapter = chapter.id;
      const title = document.createElement('span'); title.textContent = chapter.title;
      const hint = document.createElement('small');
      button.append(title, hint);
      button.onclick = () => {
        const match = window.LibbyApp.state.chapterPages.find(ch => ch.id === chapter.id);
        if (match) window.LibbyApp.goToPage(match.page);
      };
      byId('reading-chapters').append(button);
    }
    // Visible labels accompany the existing vector controls, without duplicating IDs.
    for (const [id, label] of [['btn-hud-toc', 'الفهرس'], ['btn-hud-search', 'بحث'], ['btn-hud-appearance', 'المظهر']]) {
      const span = document.createElement('span'); span.className = 'hud-control-label'; span.textContent = label;
      byId(id).append(span); byId(id).setAttribute('aria-label', label);
    }
    const marksBtn = byId('library-marks');
    if (marksBtn) marksBtn.onclick = () => {
      window.BookLibrary.close(); window.LibbyApp.openReader(); window.LibbyApp.openBookmarks();
    };
    const more = byId('reader-tools-toggle'); more.setAttribute('aria-label', 'المزيد من أدوات القراءة');
    for (const [action, icon] of [['library','library'],['previous','previous'],['back','rewind15'],['forward','forward15'],['next','next'],['reader-settings','settings']]) {
      const button = document.querySelector(`#audio-edition [data-action="${action}"]`);
      if (button && window.ReaderIcons?.[icon]) button.innerHTML = window.ReaderIcons[icon];
    }
    const prevPageBtn = byId('reader-prev-page'), nextPageBtn = byId('reader-next-page');
    if (prevPageBtn && window.ReaderIcons?.chevronRight) { prevPageBtn.innerHTML = window.ReaderIcons.chevronRight; prevPageBtn.setAttribute('aria-label', 'الصفحة السابقة'); prevPageBtn.title = 'الصفحة السابقة'; }
    if (nextPageBtn && window.ReaderIcons?.chevronLeft) { nextPageBtn.innerHTML = window.ReaderIcons.chevronLeft; nextPageBtn.setAttribute('aria-label', 'الصفحة التالية'); nextPageBtn.title = 'الصفحة التالية'; }
    window.addEventListener('reader-progress-changed', updateProgress);
    window.addEventListener('library-opened', () => { updateProgress(); applyActiveCover(); });
    window.addEventListener('library-closed', updateProgress);
    window.addEventListener('library-catalog-ready', applyActiveCover);
    new MutationObserver(updateProgress).observe(byId('stat-page-count'), { childList: true, subtree: true });
    updateProgress();
    applyActiveCover();
    const params = new URLSearchParams(location.search);
    if (params.get('view') === 'reader') window.LibbyApp.openReader();
    else if (!params.has('book') && !params.has('edition') && !params.has('chapter') && !params.has('block') && !location.hash) await window.BookLibrary.open();
  }
  initialize().catch(error => console.error('Library interface initialization failed:', error));
})();
