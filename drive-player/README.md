# 我的影音

在 iPhone 上直接播放自己 Google Drive 裡的音樂和 mp4，自動接下一首，不用下載。

播放器網址：https://chenbeyondtesting.github.io/drive-player/

## 設定值（Google Cloud →「用戶端」→ 網頁應用程式）

| 欄位 | 值 |
|---|---|
| 已授權的 JavaScript 來源 | `https://chenbeyondtesting.github.io` |
| 已授權的重新導向 URI | `https://chenbeyondtesting.github.io/drive-player/` |

- 要啟用 Google Drive API
- 「目標對象」選外部，並把自己的 Gmail 加進測試使用者
- 只要求唯讀權限（drive.readonly）
- 不要把「用戶端密鑰」(client secret) 放進這個專案，這裡用不到

## 檔案

- `index.html`、`style.css`、`app.js`：畫面和播放邏輯
- `sw.js`：把播放請求轉給 Google Drive，達成邊播邊載
- `config.js`：可選填用戶端 ID
