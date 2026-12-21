# yt-dlp 下載器（Muse Space）

Built for Muse Spaces — 非官方專案，與 Meta 無關。

貼上連結就能下載影片或 MP3，支援即時進度顯示，手機也能直接操作並存檔。

* **影片**：MP4（最佳 / 1080p / 720p / 480p / 360p）
* **音訊**：MP3
* **實用功能**：貼連結先看標題、長度、縮圖；背景下載；手機點「儲存檔案」直接跳分享/存檔選單，檔名用影片標題
* **YouTube 403 處理**：自動帶 Node.js runtime 解 JS 驗證挑戰，仍遇 403 時換格式重試

## 在 Muse 上使用

不用自己設定環境，直接複製下面這段話貼給你的 **Muse**，它就會自動幫你裝好環境並掛載完成：

```text
請幫我把 https://github.com/stevenliu-lab/yt-dlp-space 掛載成一個 fullstack 空間（執行 server.py 搭配 index.html），並順便確認環境裡有安裝 yt-dlp、ffmpeg 和 node。
```

掛好之後，在側邊欄點開空間就能直接貼網址下載影片或 MP3。

---

## 本機開發執行（給進階用戶）

只需 **Python 3**。系統沒有 yt-dlp、ffmpeg 或 Node.js 也沒關係，啟動時會自動 pip 安裝備援：

```bash
python3 server.py # 預設綁定 127.0.0.1:8765
```

啟動後於瀏覽器開啟 `http://127.0.0.1:8765` 即可使用。
> ⚠️ **安全提醒**：本機版沒有登入驗證機制，請勿直接將此連接埠暴露在公開網路上。只下載你有權利下載的內容，並遵守來源網站的服務條款與著作權法。

## 授權條款 (License)

本專案採用 [MITNC-1.0 (MIT + NO CLAUDE)](./LICENSE) 授權。

* **一般用戶**：完全免費，可自由掛載、使用、修改或分享。
* **限制對象**：僅禁止 Anthropic 及其關聯產品（如 Claude）用於 AI 模型訓練、評估或相關商業用途。
