'use strict';
const { app, BrowserWindow, WebContentsView, Menu, dialog, ipcMain, shell } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const MD = ['md', 'markdown', 'mdown', 'txt'];
const IMAGES = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico'];
const FILTERS = [{ name: 'Markdown', extensions: MD }];
const extOf = (p) => path.extname(p).slice(1).toLowerCase();

let win = null;
let findView = null;
let dirty = false;
let pendingFile = null;

/* ---------- 從檔案總管／Finder 開啟 ---------- */

function openFromSystem(file) {
  pendingFile = file;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  win.webContents.send('opened');
}
function fileFromArgs(args, cwd) {
  for (const arg of args) {
    if (arg.startsWith('-') || !MD.includes(extOf(arg))) continue;
    const file = path.resolve(cwd, arg);
    if (fsSync.existsSync(file)) return file;
  }
  return null;
}

/* ---------- 視窗 ---------- */

const boundsFile = () => path.join(app.getPath('userData'), 'window.json');
function loadBounds() {
  try {
    const { width, height, maximized } = JSON.parse(fsSync.readFileSync(boundsFile(), 'utf8'));
    if (width >= 400 && height >= 300) return { width, height, maximized };
  } catch { /* 第一次啟動 */ }
  return { width: 1280, height: 820, maximized: false };
}
function saveBounds() {
  const { width, height } = win.getNormalBounds();
  try { fsSync.writeFileSync(boundsFile(), JSON.stringify({ width, height, maximized: win.isMaximized() })); } catch { /* 不影響使用 */ }
}

const webPreferences = { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false };

function createWindow() {
  const { maximized, ...size } = loadBounds();
  win = new BrowserWindow({ ...size, minWidth: 400, minHeight: 300, show: false, webPreferences });
  if (maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, '../ui/index.html'));

  // 文件裡的連結一律交給系統瀏覽器，不在程式內開啟
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('render-process-gone', () => { dirty = false; win?.reload(); });
  win.webContents.on('found-in-page', (_e, r) => findView?.webContents.send('found', { index: r.activeMatchOrdinal, total: r.matches }));

  win.on('close', (e) => {
    saveBounds();
    if (dirty) { e.preventDefault(); win.webContents.send('closing'); }
  });
  win.on('resize', placeFind);
  win.on('closed', () => { win = null; findView = null; });
}

/* ---------- 尋找 ---------- */

const FIND = { width: 340, height: 48 };
function placeFind() {
  if (!win || !findView) return;
  const { width } = win.getContentBounds();
  findView.setBounds({ x: Math.max(0, width - FIND.width - 24), y: 56, ...FIND });
}
function openFind() {
  if (!findView) {
    findView = new WebContentsView({ webPreferences });
    findView.webContents.loadFile(path.join(__dirname, 'find.html'));
    win.contentView.addChildView(findView);
    placeFind();
  }
  findView.webContents.focus();
  findView.webContents.send('find-focus');
}
function closeFind() {
  if (!findView) return;
  win.webContents.stopFindInPage('keepSelection');
  win.contentView.removeChildView(findView);
  findView.webContents.close();
  findView = null;
  win.webContents.focus();
}

/* ---------- 給畫面使用的功能 ---------- */

// 只接受自己視窗的呼叫；錯誤轉成物件，保留錯誤種類
function handle(name, fn) {
  ipcMain.handle(name, async (event, ...args) => {
    if (event.sender !== win?.webContents && event.sender !== findView?.webContents) return { error: 'Error', message: '拒絕存取' };
    try { return { value: await fn(...args) }; } catch (err) {
      return { error: err.code === 'ENOENT' ? 'NotFoundError' : 'Error', message: err.message };
    }
  });
}
function check(file, allowed) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !allowed.includes(extOf(file))) throw new Error('不支援這種檔案');
  return file;
}
const modified = async (file) => Math.floor((await fs.stat(file)).mtimeMs);

handle('pick-open', async () => (await dialog.showOpenDialog(win, { properties: ['openFile'], filters: FILTERS })).filePaths[0] ?? null);
handle('pick-folder', async () => (await dialog.showOpenDialog(win, { properties: ['openDirectory'] })).filePaths[0] ?? null);
handle('pick-save', async (name) => {
  const { filePath } = await dialog.showSaveDialog(win, { defaultPath: name, filters: FILTERS });
  return filePath || null;
});
handle('read', async (file) => {
  check(file, [...MD, ...IMAGES]);
  const time = await modified(file);
  return { data: await fs.readFile(file), modified: time };
});
handle('write', async (file, text) => { await fs.writeFile(check(file, MD), text, 'utf8'); });
handle('is-folder', async (p) => (await fs.stat(p)).isDirectory());
handle('list', async (dir) => {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries.map((e) => ({ name: e.name, path: path.join(dir, e.name), folder: e.isDirectory() }));
});
handle('resolve', (from, relative, root) =>
  relative.startsWith('/') ? path.join(root ?? path.dirname(from), relative) : path.resolve(path.dirname(from), relative));
handle('take-opened', () => { const file = pendingFile; pendingFile = null; return file; });
handle('set-dirty', (value) => { dirty = !!value; win.setDocumentEdited(dirty); });
handle('close-now', () => { dirty = false; win.close(); });
handle('export-pdf', async (name) => {
  const { filePath } = await dialog.showSaveDialog(win, { defaultPath: name, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
  if (!filePath) return false;
  const margin = 0.7;
  const pdf = await win.webContents.printToPDF({
    pageSize: 'A4', printBackground: true, generateDocumentOutline: true,
    margins: { top: margin, bottom: margin, left: margin, right: margin },
  });
  await fs.writeFile(filePath, pdf);
  return true;
});
handle('find-open', openFind);
handle('find-close', closeFind);
handle('find', (text, forward, fresh) => {
  if (!text) { win.webContents.stopFindInPage('clearSelection'); return; }
  win.webContents.findInPage(text, { forward, findNext: fresh });
});

/* ---------- 啟動 ---------- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv, cwd) => {
    const file = fileFromArgs(argv.slice(1), cwd);
    if (file) openFromSystem(file);
    else if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.on('open-file', (e, file) => { e.preventDefault(); openFromSystem(file); });   // macOS
  app.on('window-all-closed', () => app.quit());
  pendingFile = fileFromArgs(process.argv.slice(app.isPackaged ? 1 : 2), process.cwd());
  app.whenReady().then(() => {
    Menu.setApplicationMenu(process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null);
    createWindow();
  });
}
