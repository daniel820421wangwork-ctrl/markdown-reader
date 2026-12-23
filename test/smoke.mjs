// 啟動真正的程式並透過偵錯連線操作，確認開檔、圖片、存檔與尋找可用。
// 用法：node test/smoke.mjs [執行檔路徑]（省略時用開發版 Electron）
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-smoke-'));
const file = path.join(dir, '測試 筆記.md');
fs.writeFileSync(file, '# 標題\r\n\r\n![圖](圖片/a.png)\r\n\r\n[下一篇](b.md)\r\n\r\n<img src=x onerror="window.pwned=1">\r\n');
fs.writeFileSync(path.join(dir, 'b.md'), '# 第二篇\n');
fs.mkdirSync(path.join(dir, '圖片'));
fs.writeFileSync(path.join(dir, '圖片', 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

const packaged = process.argv[2];
const exe = packaged ? path.resolve(packaged) : createRequire(import.meta.url)('electron');
const port = 9300 + Math.floor(Math.random() * 500);
const flags = [`--remote-debugging-port=${port}`, `--user-data-dir=${path.join(dir, 'profile')}`];
const start = (f) => spawn(exe, [...(packaged ? [] : [root]), ...flags, f], { stdio: 'inherit' });

async function connect(match) {
  for (let i = 0; i < 100; i++) {
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => []);
    const page = list.find((t) => t.url.includes(match));
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
      let id = 0;
      const waiting = new Map();
      ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); waiting.delete(d.id); };
      ws.onclose = () => { for (const done of waiting.values()) done({ error: '連線已關閉' }); };
      const send = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
      return {
        send,
        run: async (expression) => {
          const { result, error } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (error) throw new Error(JSON.stringify(error));
          if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
          return result.result.value;
        },
      };
    }
    await sleep(200);
  }
  throw new Error(`等不到 ${match}`);
}
async function until(page, expression) {
  for (let i = 0; i < 75; i++) { if (await page.run(expression)) return; await sleep(200); }
  throw new Error(`逾時：${expression}`);
}

const child = start(file);
const exited = new Promise((r) => child.on('exit', r));
try {
  const page = await connect('index.html');
  await until(page, 'document.body?.dataset.ready === "true"');
  assert.equal(await page.run('doc.name'), '測試 筆記.md');
  await until(page, 'preview.querySelector("img[src^=blob]")?.naturalWidth === 1');
  assert.equal(await page.run('typeof window.pwned + typeof window.require'), 'undefinedundefined');
  console.log('ok 以檔案啟動、同資料夾圖片、阻擋惡意 HTML');

  await page.run('replaceRange(editor.value.length, editor.value.length, "新增")');
  assert.equal(await page.run('save()'), true);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\r\n新增'));
  assert.equal(await page.run('isDirty()'), false);
  console.log('ok 存檔並保留 CRLF');

  if (process.env.SHOT) {
    const { result } = await page.send('Page.captureScreenshot');
    fs.writeFileSync(process.env.SHOT, Buffer.from(result.data, 'base64'));
  }

  await page.run('setFolder(new doc.handle.constructor("x") && native.unpack({ kind: "directory", path: ' + JSON.stringify(dir) + ' }))');
  assert.match(await page.run('treeEl.innerText'), /b\.md/);
  await page.run('preview.querySelector("a[data-local]").click()');
  await until(page, 'doc.name === "b.md"');
  console.log('ok 資料夾瀏覽與相對連結');

  await page.run('native.find()');
  const find = await connect('find.html');
  await until(find, 'typeof q !== "undefined" && document.readyState === "complete"');
  await find.run('q.value = "第二"; go(true, true)');
  await until(find, '/^\\d+ \\/ [1-9]/.test(n.textContent)');
  find.run('desktop.findClose()').catch(() => {});   // 視窗會關閉，不會有回應
  console.log('ok 尋找');

  const second = start(file);   // 已開啟時再點另一個檔案，應交給同一個視窗
  await new Promise((r) => second.on('exit', r));
  await until(page, 'doc.name === "測試 筆記.md"');
  console.log('ok 單一視窗接手開檔');

  await page.run('replaceRange(0, 0, "未存")');
  await sleep(200);
  // 等同使用者按視窗的關閉鈕（Windows）或結束程式（Mac）
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid)]);
  else child.kill('SIGTERM');
  await until(page, 'askEl.open');
  assert.equal(child.exitCode, null);
  page.run('askEl.querySelector("[value=discard]").click()').catch(() => {});
  assert.equal(await Promise.race([exited, sleep(10000).then(() => '未關閉')]), 0);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('未存'));
  console.log('ok 關閉前詢問未儲存的變更');
} catch (err) {
  console.error('失敗：', err);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null) child.kill();
  await sleep(500);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 暫存檔，系統會清 */ }
}
