'use strict';

(() => {
  function bindRecording(openId, dialogId, closeId) {
    const open = document.getElementById(openId);
    const dialog = document.getElementById(dialogId);
    if (!open || !dialog || typeof dialog.showModal !== 'function') return;
    const video = dialog.querySelector('video');
    const close = document.getElementById(closeId);
    if (!video || !close) return;

    // Only local static-media playback. The link remains usable without JS.
    open.addEventListener('click', event => {
      if (dialog.open) {
        event.preventDefault();
        return;
      }
      // Delay attaching a source until explicit playback. Prefer open VP9/WebM;
      // H.264/MP4 is a fallback for browsers that report support for it.
      const source = [...video.querySelectorAll('source[data-src]')].find(
        candidate => video.canPlayType(candidate.type) !== ''
      );
      if (!source) return; // Preserve the direct recording link.
      event.preventDefault();
      video.src = source.dataset.src;
      dialog.showModal();
      close.focus();
      video.play().catch(() => {});
    });
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
      open.focus();
    });
  }
  bindRecording('open-personal-recording', 'personal-recording-dialog', 'close-personal-recording');
  bindRecording('open-recording', 'recording-dialog', 'close-recording');
})();
