'use strict';

(() => {
  const open = document.getElementById('open-recording');
  const dialog = document.getElementById('recording-dialog');
  if (!open || !dialog || typeof dialog.showModal !== 'function') return;
  const video = dialog.querySelector('video');
  const close = document.getElementById('close-recording');
  if (!video || !close) return;

  // Only local static-media playback. The link remains usable without JS.
  open.addEventListener('click', event => {
    event.preventDefault();
    if (dialog.open) return;
    video.src = video.dataset.source;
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
})();
