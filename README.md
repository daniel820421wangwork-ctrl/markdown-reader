# Markdown Reader

離線的 Markdown 編輯與閱讀器，支援 Windows 和 Mac。檔案只在你的電腦上處理，不會上傳。

**[下載安裝檔](https://github.com/daniel820421wangwork-ctrl/markdown-reader/releases/latest)**

## 功能

- 編輯、並排、閱讀三種檢視，並排時同步捲動
- 雙擊 `.md` 檔直接開啟，存回原本的檔案
- 瀏覽整個資料夾的筆記，顯示本機圖片，點連結跳到其他筆記
- 大綱、尋找、程式碼上色、深色與淺色外觀、字級調整
- 自動保留未儲存的草稿
- 匯出 HTML 與 PDF

## 第一次開啟

安裝檔沒有付費的開發者簽章，系統會跳出警告：

- **Windows**：按「其他資訊」→「仍要執行」。
- **Mac**：把程式拖進「應用程式」後開啟一次，出現警告先關閉；再到「系統設定」→「隱私權與安全性」，往下捲按「強制打開」。

## 不安裝，直接用瀏覽器

下載整個專案，用 Chrome 或 Edge 開啟 `ui/index.html`。

## 開發

需要 Node.js 24。

```sh
npm install
npm start        # 執行
npm test         # 自動測試
npm run dist     # 打包目前系統的安裝檔，輸出到 dist/
```

Mac 的安裝檔必須在 macOS 上打包，所以由 GitHub Actions 代勞。發布新版本：

```sh
npm version patch
git push --follow-tags
```

## 使用的開放原始碼套件

Electron、marked、DOMPurify、highlight.js。後三者的授權條款在 `ui/vendor/`。
