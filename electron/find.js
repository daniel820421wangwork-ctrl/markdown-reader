'use strict';
const q = document.getElementById('q'), n = document.getElementById('n');
const go = (forward, fresh = false) => { desktop.find(q.value, forward, fresh); if (!q.value) n.textContent = ''; };
q.addEventListener('input', (e) => { if (!e.isComposing) go(true, true); });
q.addEventListener('compositionend', () => go(true, true));
document.getElementById('prev').addEventListener('click', () => go(false));
document.getElementById('next').addEventListener('click', () => go(true));
document.getElementById('close').addEventListener('click', () => desktop.findClose());
window.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Escape') desktop.findClose();
  else if (e.key === 'Enter' && e.target === q) { e.preventDefault(); go(!e.shiftKey); }
});
desktop.onFound(({ index, total }) => { if (q.value) n.textContent = total ? `${index} / ${total}` : '找不到'; });
desktop.onFindFocus(() => { q.focus(); q.select(); });
q.focus();
