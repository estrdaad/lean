/* Open shared links at a chapter or a semantic reading location. */
(async function () {
  'use strict';
  await window.BookLibrary.ready;
  await window.LibbyApp.ready;
  const app = window.LibbyApp;
  const article = document.getElementById('book-article');
  const selector = 'p,h1,h2,h3,h4,li,figure,table';
  const args = new URLSearchParams(location.search);
  const book = window.BookLibrary.activeBook;
  const requestedChapter = args.get('chapter');
  const blockArg = args.get('block'), offsetArg = args.get('offset');
  if (args.get('book') === book.id && (requestedChapter || blockArg !== null)) {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const blocks = [...article.querySelectorAll(selector)];
    const chapter = book.toc.find(x => x.id === requestedChapter);
    const chapterElement = chapter && document.getElementById(chapter.id);
    let block = blockArg !== null && /^\d{1,7}$/.test(blockArg) ? Number(blockArg) : -1;
    if (block < 0 || block >= blocks.length) block = blocks.indexOf(chapterElement);
    let offset = offsetArg !== null && /^\d{1,7}$/.test(offsetArg) ? Number(offsetArg) : 0;
    if (block >= 0) {
      offset = Math.min(offset, blocks[block].textContent.length);
      app.openReader();
      app.restoreProgress({page:1, location:{block,offset}, pause:app.state.pauseMarker});
    }
  }
})();
