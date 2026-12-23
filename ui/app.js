'use strict';

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const editor = $('editor'), mirror = $('mirror'), reader = $('reader'), preview = $('preview');
const outlineEl = $('outline'), treeEl = $('tree'), toastEl = $('toast'), dropEl = $('drop');
const askEl = $('ask'), askText = $('ask-text'), askButtons = $('ask-buttons');
const nameEl = $('name'), dirtyEl = $('dirty'), countEl = $('count'), cursorEl = $('cursor');

const MD_FILE = /\.(md|markdown|mdown|txt)$/i;
const FILE_TYPES = [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.mdown'], 'text/plain': ['.txt'] } }];
const HAS_FS = 'showOpenFilePicker' in window;

const WELCOME = `# 歡迎使用 Markdown 編輯器

左邊寫，右邊立即看到結果。想專心閱讀時，按右上角的**閱讀**。

## 開始使用

- **開啟**一個 .md 檔，或直接把檔案拖進視窗
- 在左側選擇**資料夾**，就能瀏覽整個資料夾的筆記，並顯示裡面的圖片
- 按 \`Ctrl+S\` 直接存回原本的檔案

## 可以寫什麼

- [x] 待辦清單
- [ ] 表格、引用、程式碼

| 快捷鍵 | 功能 |
| --- | --- |
| \`Ctrl+B\` / \`Ctrl+I\` | 粗體／斜體 |
| \`Ctrl+K\` | 插入連結 |
| \`Ctrl+E\` | 切換編輯、並排、閱讀 |

> 檔案只在你的電腦上處理，不會上傳。

\`\`\`js
const hello = (name) => \`你好，\${name}！\`;
console.log(hello('世界'));
\`\`\`
`;

/* ---------- 狀態與本機儲存 ---------- */

const newDoc = (over) => ({ name: '未命名.md', handle: null, saved: '', modified: 0, eol: '\n', bom: false, ...over });
let doc = newDoc();
let folder = null;        // 目前開啟的資料夾 handle
let recents = [];
let imageUrls = new Map();

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem('md:' + key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem('md:' + key, JSON.stringify(value)); return true; } catch { return false; } },
};

// 檔案 handle 只能放在 IndexedDB
const idb = new Promise((resolve) => {
  try {
    const req = indexedDB.open('md-editor', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  } catch { resolve(null); }
});
async function idbDo(mode, fn) {
  const db = await idb;
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const req = fn(db.transaction('kv', mode).objectStore('kv'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}
const idbGet = async (key) => { const v = await idbDo('readonly', (s) => s.get(key)); return native ? native.unpack(v) : v; };
const idbSet = (key, value) => idbDo('readwrite', (s) => s.put(native ? native.pack(value) : value, key));

/* ---------- 小工具 ---------- */

let toastTimer;
function toast(message, ms = 3200) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

// buttons: [[值, 文字], ...]，第一個是主要動作；按 Esc 回傳空字串
function ask(message, buttons) {
  if (askEl.open) return Promise.resolve('');
  askText.textContent = message;
  askButtons.replaceChildren(...buttons.map(([value, label]) => {
    const b = document.createElement('button');
    b.value = value; b.textContent = label;
    return b;
  }));
  askEl.returnValue = '';
  askEl.showModal();
  return new Promise((resolve) => askEl.addEventListener('close', () => resolve(askEl.returnValue), { once: true }));
}

const isDirty = () => editor.value !== doc.saved;

function debounce(fn, wait) {
  let t;
  const run = () => { clearTimeout(t); t = setTimeout(fn, typeof wait === 'function' ? wait() : wait); };
  run.now = () => { clearTimeout(t); fn(); };
  return run;
}

function itemButton(label, title, onClick) {
  const b = document.createElement('button');
  b.className = 'item'; b.textContent = label; b.title = title;
  b.addEventListener('click', onClick);
  return b;
}
function emptyNote(text) {
  const p = document.createElement('p');
  p.className = 'empty'; p.textContent = text;
  return p;
}

/* ---------- 轉換 Markdown ---------- */

// 讓最外層區塊帶上原始行號，供同步捲動與大綱使用
class LineRenderer extends marked.Renderer {}
for (const type of ['heading', 'paragraph', 'code', 'table', 'list', 'blockquote', 'hr']) {
  LineRenderer.prototype[type] = function (token) {
    const html = marked.Renderer.prototype[type].call(this, token);
    return token.line === undefined ? html : html.replace(/^\s*<(\w+)/, `<$1 data-line="${token.line}"`);
  };
}
const countLines = (s) => { let n = 0; for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++; return n; };

const slugify = (text) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
const isRelative = (url) => url && !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url);

let headings = [];
let anchors = [];      // [{ line, el }]
let renderCost = 0;
let renderId = 0;

function render() {
  const started = performance.now();
  const id = ++renderId;
  const source = editor.value;
  const front = /^---\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(source);
  const body = front ? source.slice(front[0].length) : source;

  const tokens = marked.lexer(body, { gfm: true });
  let line = front ? countLines(front[0]) : 0;
  for (const token of tokens) { token.line = line; line += countLines(token.raw); }
  const html = marked.parser(tokens, { gfm: true, renderer: new LineRenderer() });
  const frag = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'dialog'],
    FORBID_ATTR: ['style', 'id', 'name'],
  });

  if (front) {
    const pre = document.createElement('pre');
    pre.className = 'frontmatter'; pre.textContent = front[1];
    frag.prepend(pre);
  }

  const used = new Map();
  headings = [...frag.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((el) => {
    const base = slugify(el.textContent);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    const slug = n ? `${base}-${n}` : base;
    el.id = 'h-' + slug;
    return { el, slug, level: +el.tagName[1], text: el.textContent.trim() || '（空白標題）' };
  });

  for (const a of frag.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (href.startsWith('#')) continue;
    if (isRelative(href)) a.dataset.local = href;
    else { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  }
  for (const img of frag.querySelectorAll('img')) {
    const src = img.getAttribute('src');
    img.removeAttribute('srcset');
    if (isRelative(src)) { img.removeAttribute('src'); loadLocalImage(img, src, id); }
  }
  for (const code of frag.querySelectorAll('pre > code')) {
    const lang = /language-(\S+)/.exec(code.className)?.[1];
    if (lang && hljs.getLanguage(lang)) hljs.highlightElement(code);
    const box = document.createElement('div');
    box.className = 'codebox';
    const copy = document.createElement('button');
    copy.className = 'copy'; copy.type = 'button'; copy.textContent = '複製';
    const pre = code.parentElement;
    pre.replaceWith(box);
    box.append(pre, copy);
  }

  preview.replaceChildren(frag);
  anchors = [...preview.querySelectorAll('[data-line]')].map((el) => ({ line: +el.dataset.line, el }));
  mirrorKey = '';
  renderOutline();
  renderCost = performance.now() - started;
}
// 文件越大，間隔自動拉長，避免打字卡頓
const renderSoon = debounce(render, () => Math.min(1000, Math.max(60, renderCost * 2)));

function renderOutline() {
  if (!headings.length) { outlineEl.replaceChildren(emptyNote('加入標題後，會列在這裡。')); return; }
  const min = Math.min(...headings.map((h) => h.level));
  outlineEl.replaceChildren(...headings.map((h) => {
    const b = itemButton(h.text, h.text, () => goToHeading(h));
    b.style.paddingLeft = 8 + (h.level - min) * 14 + 'px';
    return b;
  }));
  markCurrentHeading();
}

function goToHeading(h) {
  const line = h.el.dataset.line;
  if (root.dataset.mode !== 'read' && line !== undefined) scrollEditorToLine(+line);
  if (root.dataset.mode !== 'edit') setScroll(reader, topInReader(h.el) - 20);
  if (innerWidth <= 760) setSidebar(false);
  markCurrentHeading();
}

function markCurrentHeading() {
  if (!headings.length) return;
  let index = -1;
  if (root.dataset.mode === 'edit') {
    const line = editorLineAtTop() + 1.5;
    headings.forEach((h, i) => { if (h.el.dataset.line !== undefined && +h.el.dataset.line <= line) index = i; });
  } else {
    const y = reader.scrollTop + 60;
    headings.forEach((h, i) => { if (topInReader(h.el) <= y) index = i; });
  }
  [...outlineEl.children].forEach((b, i) => b.classList.toggle('current', i === index));
}

/* ---------- 同步捲動 ---------- */

let mirrorKey = '', mirrorTops = [];
// 用隱藏的複本量出每個區塊在編輯區的實際高度（長段落會自動換行，不能只算行數）
function editorTops() {
  const key = [editor.clientWidth, getComputedStyle(editor).fontSize, root.dataset.mode, anchors.length].join();
  if (key === mirrorKey) return mirrorTops;
  const lines = editor.value.split('\n');
  mirror.style.width = editor.clientWidth + 'px';
  const starts = [0, ...anchors.map((a) => a.line)];
  const chunks = starts.map((start, i) => {
    const div = document.createElement('div');
    const end = starts[i + 1] ?? lines.length;
    if (end > start) div.textContent = lines.slice(start, end).join('\n') + '\n';
    return div;
  });
  mirror.replaceChildren(...chunks);
  const pad = chunks[0].offsetTop;
  mirrorTops = chunks.map((c) => c.offsetTop - pad);
  mirrorTops.push(mirrorTops.at(-1) + chunks.at(-1).offsetHeight);
  mirror.replaceChildren();
  mirrorKey = key;
  return mirrorTops;
}
const editorPoints = () => editorTops().slice(1);  // 每個 anchor 一點，加上結尾

function topInReader(el) {
  return el.getBoundingClientRect().top - reader.getBoundingClientRect().top + reader.scrollTop;
}
function readerPoints() {
  const pad = parseFloat(getComputedStyle(reader).paddingTop);
  return [...anchors.map((a) => topInReader(a.el) - pad), preview.offsetHeight];
}
function interpolate(x, from, to) {
  let a0 = 0, b0 = 0;
  for (let i = 0; i < from.length; i++) {
    if (x < from[i]) return b0 + ((x - a0) / (from[i] - a0)) * (to[i] - b0);
    a0 = from[i]; b0 = to[i];
  }
  return b0 + (x - a0);
}
function editorLineAtTop() {
  const points = editorPoints();
  const lines = [...anchors.map((a) => a.line), countLines(editor.value) + 1];
  return interpolate(editor.scrollTop, points, lines);
}
function scrollEditorToLine(line) {
  const i = anchors.findIndex((a) => a.line === line);
  if (i < 0) return;
  setScroll(editor, editorPoints()[i]);
  const offset = editor.value.split('\n').slice(0, line).join('\n').length + (line ? 1 : 0);
  editor.setSelectionRange(offset, offset);
  editor.focus({ preventScroll: true });
}

let ignoreScroll = null;
function setScroll(el, y) {
  const before = el.scrollTop;
  el.scrollTop = y;
  if (el.scrollTop !== before) ignoreScroll = el;
}
function onScroll(el) {
  if (ignoreScroll === el) { ignoreScroll = null; return; }
  if (root.dataset.mode === 'split' && syncEl.checked) {
    if (el === editor) setScroll(reader, interpolate(editor.scrollTop, editorPoints(), readerPoints()));
    else setScroll(editor, interpolate(reader.scrollTop, readerPoints(), editorPoints()));
  }
  markCurrentHeading();
}
let scrollFrame = 0;
for (const el of [editor, reader]) {
  el.addEventListener('scroll', () => {
    if (scrollFrame && ignoreScroll !== el) return;
    if (ignoreScroll === el) { ignoreScroll = null; return; }
    scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; onScroll(el); });
  }, { passive: true });
}

/* ---------- 資料夾內的圖片與連結 ---------- */

// 把相對路徑換成 { key, name, open }；網頁版若超出所選資料夾或無法判斷，回傳 null
async function resolveLocal(relative) {
  if (!doc.handle) return null;
  let path = relative.split(/[?#]/)[0].replace(/\\/g, '/');
  try { path = decodeURIComponent(path); } catch { /* 檔名本身含 % */ }
  if (!path) return null;
  if (native) {
    const file = await doc.handle.sibling(path, folder);
    return { key: file.path, name: file.name, open: async () => file };
  }
  const here = await folder?.resolve(doc.handle).catch(() => null);
  if (!here) return null;
  const parts = path.startsWith('/') ? [] : here.slice(0, -1);
  for (const p of path.split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(p);
  }
  return parts.length ? { key: parts.join('/'), name: parts.at(-1), open: () => handleAt(parts) } : null;
}
async function handleAt(parts) {
  let dir = folder;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
  return dir.getFileHandle(parts.at(-1));
}

async function loadLocalImage(img, src, id) {
  const cache = imageUrls;
  try {
    const target = await resolveLocal(src);
    if (!target) throw new Error('unresolved');
    const { key } = target;
    if (!cache.has(key)) {
      const file = await (await target.open()).getFile();
      if (!cache.has(key)) cache.set(key, URL.createObjectURL(file));
    }
    img.src = cache.get(key);
  } catch {
    if (id !== renderId) return;
    const note = document.createElement('span');
    note.className = 'missing-image';
    note.textContent = folder || (native && doc.handle) ? `找不到圖片：${src}` : `圖片：${src}（${native ? '儲存文件' : '選擇所在資料夾'}後即可顯示）`;
    img.replaceWith(note);
  }
}

preview.addEventListener('click', async (e) => {
  const copy = e.target.closest('.copy');
  if (copy) {
    try {
      await navigator.clipboard.writeText(copy.previousElementSibling.textContent);
      copy.textContent = '已複製';
    } catch { copy.textContent = '無法複製'; }
    setTimeout(() => { copy.textContent = '複製'; }, 1500);
    return;
  }
  const a = e.target.closest('a[href]');
  if (!a) return;
  const href = a.getAttribute('href');
  if (href.startsWith('#')) {
    e.preventDefault();
    let slug = href.slice(1);
    try { slug = decodeURIComponent(slug); } catch { /* 保留原文 */ }
    const h = headings.find((x) => x.slug === slug.toLowerCase());
    if (h) goToHeading(h); else toast('這份文件裡找不到對應的標題');
  } else if (a.dataset.local !== undefined) {
    e.preventDefault();
    const target = await resolveLocal(a.dataset.local);
    if (!target) { toast(native ? '請先儲存這份文件，再開啟相對連結' : '請先在側邊欄選擇這份文件所在的資料夾，再開啟連結'); return; }
    if (!MD_FILE.test(target.name)) { toast('只能在這裡開啟 Markdown 或文字檔'); return; }
    try { await openHandle(await target.open()); } catch { toast(`找不到檔案：${target.key}`); }
  }
});

/* ---------- 開啟與儲存 ---------- */

function decode(buffer) {
  const b = new Uint8Array(buffer);
  if (b[0] === 0xff && b[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(b), converted: true };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(b), converted: true };
  const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), bom }; } catch { /* 可能是 Big5 */ }
  return { text: new TextDecoder('big5').decode(b), converted: true };
}

function setDocument(next, text) {
  for (const url of imageUrls.values()) URL.revokeObjectURL(url);
  imageUrls = new Map();
  doc = next;
  editor.value = text;
  doc.saved = next.saved ?? editor.value;
  render();
  editor.setSelectionRange(0, 0);
  setScroll(editor, 0); setScroll(reader, 0);
  updateStatus();
  markCurrentFile();
  saveDraft.now();
  idbSet('current', doc.handle);
}

async function loadFile(file, handle) {
  const { text, bom = false, converted } = decode(await file.arrayBuffer());
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  setDocument(newDoc({ name: file.name, handle, saved: undefined, modified: file.lastModified, eol, bom }), text);
  if (converted) toast('這個檔案不是 UTF-8 編碼，儲存時會轉成 UTF-8。', 6000);
}

async function confirmLeave() {
  if (!isDirty()) return true;
  const answer = await ask(`「${doc.name}」有尚未儲存的變更。`, [['save', '儲存'], ['discard', '不儲存'], ['', '取消']]);
  if (answer === 'save') return save();
  return answer === 'discard';
}

async function openHandle(handle) {
  if (!(await confirmLeave())) return;
  try {
    if ((await handle.queryPermission?.({ mode: 'read' })) === 'prompt' &&
        (await handle.requestPermission({ mode: 'read' })) !== 'granted') { toast('沒有讀取這個檔案的權限'); return; }
    await loadFile(await handle.getFile(), handle);
    addRecent(handle);
  } catch (err) {
    toast(err.name === 'NotFoundError' ? `找不到「${handle.name}」，可能已被移動或刪除` : `無法開啟「${handle.name}」：${err.message}`, 5000);
  }
}

async function open() {
  if (!HAS_FS) { $('picker').click(); return; }
  try { await openHandle((await showOpenFilePicker({ types: FILE_TYPES }))[0]); } catch (err) { reportPicker(err); }
}
$('picker').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file && (await confirmLeave())) await loadFile(file, null);
});
function reportPicker(err) { if (err.name !== 'AbortError') toast(`無法完成：${err.message}`, 5000); }

function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

let saving = false;
async function save(asNew = false) {
  if (saving) return false;
  saving = true;
  try {
    const target = doc, text = editor.value;
    const output = (target.bom ? '﻿' : '') + (target.eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text);
    if (!HAS_FS) {
      download(target.name, new Blob([output], { type: 'text/markdown' }));
      target.saved = text;
    } else {
      let handle = target.handle;
      if (asNew || !handle) {
        handle = await showSaveFilePicker({ suggestedName: suggestName(), types: FILE_TYPES });
      } else {
        if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') { toast('沒有寫入權限，檔案尚未儲存'); return false; }
        const onDisk = await handle.getFile().catch(() => null);
        if (onDisk && onDisk.lastModified !== target.modified) {
          const ok = await ask(`「${target.name}」已被其他程式修改。要用目前的內容覆蓋嗎？`, [['yes', '覆蓋'], ['', '取消']]);
          if (!ok) return false;
        }
      }
      const writer = await handle.createWritable();
      await writer.write(output);
      await writer.close();
      target.handle = handle;
      target.name = handle.name;
      target.modified = (await handle.getFile()).lastModified;
      target.saved = text;
      idbSet('current', handle);
      addRecent(handle);
      if (folder && asNew) showFolder();
    }
    updateStatus(); markCurrentFile(); saveDraft.now();
    toast(HAS_FS ? '已儲存' : '已下載檔案');
    return true;
  } catch (err) {
    if (err.name !== 'AbortError') toast(`儲存失敗：${err.message}`, 6000);
    return false;
  } finally { saving = false; }
}
function suggestName() {
  if (doc.handle || doc.name !== '未命名.md') return doc.name;
  const title = (headings[0]?.text ?? '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60);
  return (title || '未命名') + '.md';
}

async function createNew() {
  if (!(await confirmLeave())) return;
  setDocument(newDoc(), '');
  if (root.dataset.mode === 'read') setMode('split');
  editor.focus();
}

// 回到視窗時，若檔案在別處被修改就重新載入
async function reloadIfChanged() {
  const target = doc;
  if (!target.handle || saving || askEl.open) return;
  try {
    if ((await target.handle.queryPermission({ mode: 'read' })) !== 'granted') return;
    const file = await target.handle.getFile();
    if (target !== doc || saving || file.lastModified === target.modified || isDirty()) return;
    const y = [editor.scrollTop, reader.scrollTop];
    await loadFile(file, target.handle);
    setScroll(editor, y[0]); setScroll(reader, y[1]);
    toast('檔案已在別處更新，已重新載入');
  } catch { /* 檔案暫時讀不到，儲存時會再提示 */ }
}
window.addEventListener('focus', reloadIfChanged);

/* ---------- 匯出 ---------- */

async function exportHtml() {
  render();
  await new Promise((r) => setTimeout(r, 300));   // 等待本機圖片載入
  const copy = preview.cloneNode(true);
  copy.querySelectorAll('.copy').forEach((b) => b.remove());
  copy.querySelectorAll('[data-line]').forEach((el) => el.removeAttribute('data-line'));
  copy.querySelectorAll('a[href^="#"]').forEach((a) => a.setAttribute('href', '#h-' + a.getAttribute('href').slice(1)));
  for (const img of copy.querySelectorAll('img[src^="blob:"]')) {
    const blob = await (await fetch(img.src)).blob();
    img.src = await new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(blob); });
  }
  const title = document.createElement('title');
  title.textContent = headings[0]?.text ?? doc.name.replace(MD_FILE, '');
  const css = $('article-css').textContent;
  const html = `<!DOCTYPE html>\n<html lang="zh-Hant">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n${title.outerHTML}\n<style>${css}\nbody { margin: 0; padding: 48px 20px; background: var(--paper); }</style>\n</head>\n<body>\n<article class="article">\n${copy.innerHTML}\n</article>\n</body>\n</html>\n`;
  download(suggestName().replace(MD_FILE, '') + '.html', new Blob([html], { type: 'text/html' }));
  if (!native) toast('已匯出 HTML');   // 桌面版會另外跳出存檔視窗
}
async function exportPdf() {
  render();
  await new Promise((r) => setTimeout(r, 300));
  if (await native.exportPdf(suggestName().replace(MD_FILE, '') + '.pdf')) toast('已匯出 PDF');
}

/* ---------- 側邊欄 ---------- */

async function pickFolder() {
  if (!('showDirectoryPicker' in window)) { toast('這個瀏覽器不支援開啟資料夾，請改用 Chrome 或 Edge', 5000); return; }
  try { await setFolder(await showDirectoryPicker()); } catch (err) { reportPicker(err); }
}
async function setFolder(handle) {
  folder = handle;
  idbSet('folder', handle);
  await showFolder();
  render();
}
async function showFolder() {
  const title = document.createElement('p');
  title.className = 'empty'; title.textContent = folder.name;
  try { treeEl.replaceChildren(title, ...(await listDir(folder))); } catch (err) { treeEl.replaceChildren(emptyNote(`無法讀取資料夾：${err.message}`)); }
  markCurrentFile();
}
async function listDir(dir) {
  const dirs = [], files = [];
  for await (const entry of dir.values()) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (entry.kind === 'directory') dirs.push(entry);
    else if (MD_FILE.test(entry.name)) files.push(entry);
  }
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true });
  const nodes = dirs.sort(byName).map((d) => {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const box = document.createElement('div');
    summary.textContent = d.name;
    details.append(summary, box);
    details.addEventListener('toggle', async () => {
      if (!details.open) return;
      try { box.replaceChildren(...(await listDir(d))); } catch { box.replaceChildren(emptyNote('無法讀取')); }
      markCurrentFile();
    });
    return details;
  });
  for (const f of files.sort(byName)) {
    const b = itemButton(f.name, f.name, async () => { await openHandle(f); if (innerWidth <= 760) setSidebar(false); });
    b.fileHandle = f;
    nodes.push(b);
  }
  return nodes.length ? nodes : [emptyNote('沒有 Markdown 檔案')];
}
async function markCurrentFile() {
  for (const b of treeEl.querySelectorAll('.item')) {
    const same = !!doc.handle && (await b.fileHandle.isSameEntry(doc.handle).catch(() => false));
    b.classList.toggle('current', same);
  }
}

async function addRecent(handle) {
  const rest = [];
  for (const h of recents) if (!(await h.isSameEntry(handle).catch(() => true))) rest.push(h);
  recents = [handle, ...rest].slice(0, 8);
  idbSet('recents', recents);
  renderRecents();
}
function renderRecents() {
  $('recent-box').hidden = !recents.length;
  $('recent').replaceChildren(...recents.map((h) => itemButton(h.name, h.path ?? h.name, () => openHandle(h))));
}

function setSidebar(show) {
  document.body.classList.toggle('side-closed', !show);
  $('btn-side').setAttribute('aria-expanded', show);
  if (innerWidth > 760) store.set('side', show);
}

/* ---------- 編輯操作 ---------- */

// 用 insertText 取代內容，才能保留 Ctrl+Z
function replaceRange(start, end, text, selStart, selEnd = selStart) {
  editor.focus();
  editor.setSelectionRange(start, end);
  if (text || start !== end) {
    if (!document.execCommand(text ? 'insertText' : 'delete', false, text)) {
      editor.setRangeText(text, start, end, 'end');
      editor.dispatchEvent(new Event('input'));
    }
  }
  if (selStart !== undefined) editor.setSelectionRange(selStart, selEnd);
}

function wrap(mark, placeholder) {
  const { selectionStart: s, selectionEnd: e, value: v } = editor;
  const n = mark.length, text = v.slice(s, e);
  // 斜體 * 不可誤拆粗體 **
  const outside = v.slice(s - n, s) === mark && v.slice(e, e + n) === mark && s >= n &&
    !(mark === '*' && v[s - 2] === '*' && v[s - 3] !== '*');
  if (outside) return replaceRange(s - n, e + n, text, s - n, e - n);
  const inner = text || placeholder;
  replaceRange(s, e, mark + inner + mark, s + n, s + n + inner.length);
}

function lineRange() {
  const { selectionStart: s, selectionEnd: e, value: v } = editor;
  const start = v.lastIndexOf('\n', s - 1) + 1;
  let end = v.indexOf('\n', e > s && v[e - 1] === '\n' ? e - 1 : e);
  if (end < 0) end = v.length;
  return { start, end, lines: v.slice(start, end).split('\n') };
}
function editLines(fn) {
  const { start, end, lines } = lineRange();
  const caret = editor.selectionStart === editor.selectionEnd;
  const text = lines.map(fn).join('\n');
  const stop = start + text.length;
  replaceRange(start, end, text, caret ? stop : start, stop);
}
const LIST = /^(\s*)(?:[-*+] \[[ xX]\] |[-*+] |\d+[.)] )/;
function toggleList(test, prefix) {
  const { lines } = lineRange();
  const all = lines.every((l) => test.test(l));
  let n = 0;
  editLines((l) => {
    const indent = /^\s*/.exec(l)[0];
    const bare = l.replace(LIST, '$1').slice(indent.length);
    return all ? indent + bare : indent + prefix(++n) + bare;
  });
}
function insertBlock(text, from, to) {
  const { selectionStart: s, selectionEnd: e, value: v } = editor;
  const before = v.slice(0, s), after = v.slice(e);
  const lead = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const tail = after.startsWith('\n') ? '\n' : '\n\n';
  const base = s + lead.length;
  replaceRange(s, e, lead + text + tail, base + from, base + to);
}
function insertLink(image) {
  const { selectionStart: s, selectionEnd: e, value: v } = editor;
  const label = v.slice(s, e) || (image ? '圖片說明' : '連結文字');
  const head = `${image ? '!' : ''}[${label}](`;
  replaceRange(s, e, head + '網址)', s + head.length, s + head.length + 2);
}

const FORMAT = {
  bold: () => wrap('**', '粗體文字'),
  italic: () => wrap('*', '斜體文字'),
  strike: () => wrap('~~', '刪除文字'),
  code: () => wrap('`', '程式碼'),
  heading: () => editLines((l) => {
    const m = /^(#{1,6}) +/.exec(l);
    if (!m) return '# ' + l;
    return m[1].length >= 4 ? l.slice(m[0].length) : '#' + l;
  }),
  ul: () => toggleList(/^\s*[-*+] (?!\[[ xX]\] )/, () => '- '),
  ol: () => toggleList(/^\s*\d+[.)] /, (n) => `${n}. `),
  task: () => toggleList(/^\s*[-*+] \[[ xX]\] /, () => '- [ ] '),
  quote: () => {
    const all = lineRange().lines.every((l) => /^> ?/.test(l));
    editLines((l) => (all ? l.replace(/^> ?/, '') : '> ' + l));
  },
  link: () => insertLink(false),
  image: () => insertLink(true),
  table: () => insertBlock('| 欄位一 | 欄位二 |\n| --- | --- |\n| 內容 | 內容 |', 2, 5),
  fence: () => {
    const text = editor.value.slice(editor.selectionStart, editor.selectionEnd) || '程式碼';
    insertBlock('```\n' + text + '\n```', 4, 4 + text.length);
  },
  hr: () => insertBlock('---', 3, 3),
};
$('format').addEventListener('mousedown', (e) => e.preventDefault());   // 保留編輯區的選取
$('format').addEventListener('click', (e) => {
  const key = e.target.closest('[data-f]')?.dataset.f;
  if (key) FORMAT[key]();
});

let tabLeaves = false;   // 按 Esc 後，下一次 Tab 用來離開編輯區（鍵盤操作）
editor.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;   // 注音等輸入法選字中
  if (e.key === 'Escape') { tabLeaves = true; return; }
  if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
    if (tabLeaves) { tabLeaves = false; return; }
    e.preventDefault();
    const { selectionStart: s, selectionEnd: end, value: v } = editor;
    const line = lineRange();
    if (e.shiftKey) editLines((l) => l.replace(/^(\t| {1,4})/, ''));
    else if (s !== end) editLines((l) => (l ? '    ' + l : l));
    else if (LIST.test(line.lines[0])) replaceRange(line.start, line.start, '    ', s + 4);
    else replaceRange(s, end, '    ');
    return;
  }
  if (e.key !== 'Shift') tabLeaves = false;
  if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && editor.selectionStart === editor.selectionEnd) {
    const s = editor.selectionStart;
    const start = editor.value.lastIndexOf('\n', s - 1) + 1;
    const before = editor.value.slice(start, s);
    const m = /^(\s*)(?:([-*+])( \[[ xX]\])? |(\d+)([.)]) |(> ?))/.exec(before);
    if (!m) return;
    e.preventDefault();
    if (before === m[0]) { replaceRange(start, s, ''); return; }   // 空項目：結束清單
    const next = m[2] ? `${m[2]}${m[3] ? ' [ ]' : ''} ` : m[4] ? `${+m[4] + 1}${m[5]} ` : m[6];
    replaceRange(s, s, '\n' + m[1] + next);
    if (editor.selectionStart === editor.value.length) editor.scrollTop = editor.scrollHeight;
  }
});

/* ---------- 狀態列與草稿 ---------- */

let sentDirty = false;
function updateStatus() {
  const dirty = isDirty();
  nameEl.textContent = doc.name;
  dirtyEl.hidden = !dirty;
  document.title = (dirty ? '● ' : '') + doc.name;
  if (native && dirty !== sentDirty) native.setDirty(sentDirty = dirty);
}
const updateCount = debounce(() => {
  const v = editor.value;
  const cjk = v.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const words = v.match(/[\p{Script=Latin}\p{N}]+(?:['’-][\p{Script=Latin}\p{N}]+)*/gu)?.length ?? 0;
  const total = cjk + words;
  countEl.textContent = `${total.toLocaleString()} 字，閱讀約 ${Math.max(1, Math.round(cjk / 400 + words / 220))} 分鐘`;
}, 200);
function updateCursor() {
  const before = editor.value.slice(0, editor.selectionStart);
  cursorEl.textContent = `第 ${countLines(before) + 1} 行，第 ${before.length - before.lastIndexOf('\n')} 欄`;
}
let draftWarned = false;
const saveDraft = debounce(() => {
  const { handle, ...meta } = doc;
  const ok = store.set('draft', { ...meta, saved: isDirty() ? doc.saved : null, text: editor.value });
  if (!ok && !draftWarned) { draftWarned = true; toast('文件太大，無法自動保留草稿，請記得儲存', 6000); }
  updateCount.now();
}, 400);

editor.addEventListener('input', () => { renderSoon(); updateStatus(); saveDraft(); updateCount(); });
document.addEventListener('selectionchange', () => { if (document.activeElement === editor) updateCursor(); });
window.addEventListener('beforeunload', (e) => { saveDraft.now(); if (isDirty() && !native) e.preventDefault(); });

/* ---------- 介面 ---------- */

function setMode(mode) {
  // 切換前記住閱讀位置
  const old = root.dataset.mode;
  const y = old === 'read' ? interpolate(reader.scrollTop, readerPoints(), anchors.map((_, i) => i + 1).concat(anchors.length + 1))
    : interpolate(editor.scrollTop, editorPoints(), anchors.map((_, i) => i + 1).concat(anchors.length + 1));
  root.dataset.mode = mode;
  for (const b of document.querySelectorAll('[data-set-mode]')) b.setAttribute('aria-pressed', b.dataset.setMode === mode);
  store.set('mode', mode);
  const index = anchors.map((_, i) => i + 1).concat(anchors.length + 1);
  if (mode !== 'read') setScroll(editor, interpolate(y, index, editorPoints()));
  if (mode !== 'edit') setScroll(reader, interpolate(y, index, readerPoints()));
  markCurrentHeading();
}
document.querySelectorAll('[data-set-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.setMode)));

const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const t = $('theme').value;
  root.dataset.theme = t === 'system' ? (darkQuery.matches ? 'dark' : 'light') : t;
}
darkQuery.addEventListener('change', applyTheme);
let printTheme;
window.addEventListener('beforeprint', () => { render(); printTheme = root.dataset.theme; root.dataset.theme = 'light'; });
window.addEventListener('afterprint', () => { root.dataset.theme = printTheme; });

const syncEl = $('sync');
$('theme').value = store.get('theme', 'system');
$('size').value = store.get('size', '16');
syncEl.checked = store.get('sync', true);
const applySize = () => document.body.style.setProperty('--size', $('size').value + 'px');
$('theme').addEventListener('change', () => { store.set('theme', $('theme').value); applyTheme(); });
$('size').addEventListener('change', () => { store.set('size', $('size').value); applySize(); });
syncEl.addEventListener('change', () => store.set('sync', syncEl.checked));

const more = $('more');
document.addEventListener('click', (e) => { if (!more.contains(e.target) || e.target.closest('#more button')) more.open = false; });
more.addEventListener('keydown', (e) => { if (e.key === 'Escape') { more.open = false; more.querySelector('summary').focus(); } });

$('btn-side').addEventListener('click', () => setSidebar(document.body.classList.contains('side-closed')));
$('btn-new').addEventListener('click', createNew);
$('btn-open').addEventListener('click', open);
$('btn-save').addEventListener('click', () => save());
$('btn-saveas').addEventListener('click', () => save(true));
$('btn-export').addEventListener('click', () => exportHtml().catch((err) => toast(`匯出失敗：${err.message}`)));
$('btn-print').addEventListener('click', () => setTimeout(print, 50));
$('btn-pdf').addEventListener('click', () => exportPdf().catch((err) => toast(`匯出失敗：${err.message}`, 6000)));
$('btn-folder').addEventListener('click', pickFolder);
$('btn-clear-recent').addEventListener('click', () => { recents = []; idbSet('recents', []); renderRecents(); });

window.addEventListener('keydown', (e) => {
  if (e.isComposing || askEl.open) return;
  const key = e.key.toLowerCase();
  let action;
  if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyN') action = createNew;
  else if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const editing = root.dataset.mode !== 'read';
    if (key === 's') action = () => save(e.shiftKey);
    else if (e.shiftKey) return;
    else if (key === 'o') action = open;
    else if (native && key === 'f') action = native.find;
    else if (native && key === 'p') action = () => print();
    else if (key === 'e') action = () => setMode({ edit: 'split', split: 'read', read: 'edit' }[root.dataset.mode]);
    else if (editing && key === 'b') action = FORMAT.bold;
    else if (editing && key === 'i') action = FORMAT.italic;
    else if (editing && key === 'k') action = FORMAT.link;
  }
  if (action) { e.preventDefault(); if (!e.repeat) action(); }
});

/* 拖放 */
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); dropEl.hidden = false; } });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dropEl.hidden = true; });
window.addEventListener('drop', async (e) => {
  dropEl.hidden = true;
  if (!hasFiles(e)) return;
  e.preventDefault();
  const item = [...e.dataTransfer.items].find((i) => i.kind === 'file');
  const file = item?.getAsFile();
  const handle = await (native ? file && native.fromDrop(file) : item?.getAsFileSystemHandle?.())?.catch(() => null);
  if (handle?.kind === 'directory') return setFolder(handle);
  if (!file) return;
  if (!MD_FILE.test(file.name)) { toast('請拖入 .md 或 .txt 檔案'); return; }
  if (handle) await openHandle(handle);
  else if (await confirmLeave()) await loadFile(file, null);
});

/* ---------- 桌面版 ---------- */

async function openPending() {
  const handle = await native.takeOpened();
  if (handle) await openHandle(handle);
}
if (native) {
  $('btn-pdf').hidden = false;
  native.onOpened(openPending);
  native.onClosing(async () => {
    if (!(await confirmLeave())) return;
    if (isDirty()) { editor.value = doc.saved; saveDraft.now(); }   // 選了「不儲存」，下次不再還原草稿
    native.closeNow();
  });
  if (native.isMac) {
    const mac = (s) => s.replace(/Ctrl\+Shift\+/g, '⇧⌘').replace(/Ctrl\+/g, '⌘').replace(/Alt\+/g, '⌥');
    document.querySelectorAll('[title]').forEach((el) => { el.title = mac(el.title); });
    document.querySelectorAll('kbd').forEach((el) => { el.textContent = mac(el.textContent); });
  }
}

/* ---------- 啟動 ---------- */

(async function start() {
  applyTheme(); applySize();
  setSidebar(innerWidth > 760 && store.get('side', true));
  const mode = store.get('mode', 'split');
  const draft = store.get('draft', null);
  const [handle, savedRecents, savedFolder] = await Promise.all([idbGet('current'), idbGet('recents'), idbGet('folder')]);
  recents = savedRecents ?? [];
  if (draft) {
    const { text, saved, ...meta } = draft;
    setDocument(newDoc({ ...meta, saved: saved ?? undefined, handle: handle ?? null }), text);
  } else {
    setDocument(newDoc({ name: '歡迎.md', saved: undefined }), native?.isMac ? WELCOME.replaceAll('Ctrl+', '⌘') : WELCOME);
  }
  setMode(mode);
  updateCursor();
  renderRecents();
  if (savedFolder && (await savedFolder.queryPermission({ mode: 'read' }).catch(() => '')) === 'granted') await setFolder(savedFolder);
  else if (savedFolder) treeEl.replaceChildren(itemButton(`重新開啟「${savedFolder.name}」`, savedFolder.name, async () => {
    if ((await savedFolder.requestPermission({ mode: 'read' })) === 'granted') await setFolder(savedFolder);
  }));
  else treeEl.replaceChildren(emptyNote('選擇資料夾來瀏覽裡面的筆記。'));
  if (native) { await reloadIfChanged(); await openPending(); }
  document.body.dataset.ready = 'true';
})();
