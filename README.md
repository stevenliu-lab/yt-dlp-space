# yt-dlp 下載器（Muse Space）

貼上連結、選 MP4 畫質或 MP3、看下載進度、完成後存到手機的 yt-dlp 網頁下載器。

**Built for [Muse](https://muse.ai) Spaces** — 這個專案就是為了掛成 Muse 空間而寫的，在手機上點開就能用。也可以當一般本機網頁 App 跑。

> 非官方專案，與 Muse / Meta 無隸屬關係，也未獲其背書。Unofficial community project, not affiliated with or endorsed by Muse or Meta.

## 功能

- 貼連結取得標題、長度、縮圖
- 影片 MP4（最佳 / 1080p / 720p / 480p / 360p）或 MP3 音訊
- 背景下載 + 即時進度
- 手機存檔：完成時先備好檔案，點「儲存檔案」直接跳分享/存檔選單，另有直接下載備用連結，檔名用影片標題
- YouTube 403 處理：自動帶 Node.js runtime 解 JS 驗證挑戰，仍遇 403 時換格式重試（MP3 改抓 m4a 來源、影片改抓單檔 MP4）

## 在 Muse 上使用

不用自己設定環境，直接複製下面這段話貼給你的 **Muse**，它就會自動幫你裝好環境並掛載完成：

```text
請幫我把 https://github.com/stevenliu-lab/yt-dlp-space 掛載成一個 fullstack 空間（執行 server.py 搭配 index.html），並順便確認環境裡有安裝 yt-dlp、ffmpeg 和 node。
```

掛好之後，在側邊欄點開空間就能直接貼網址下載影片或 MP3。

## 本機執行

需求：Python 3.8+（只用標準函式庫）、[yt-dlp](https://github.com/yt-dlp/yt-dlp)、ffmpeg、Node.js（解 YouTube 驗證挑戰用，強烈建議）。

```bash
python3 server.py
# 開 http://127.0.0.1:8765/
```

環境變數（皆可選）：

| 變數 | 用途 | 預設 |
|---|---|---|
| `HOST` / `PORT` | 綁定位址與埠 | `127.0.0.1` / `8765` |
| `YT_DLP_PATH` | yt-dlp 執行檔路徑 | 從 `PATH` 找 |
| `FFMPEG_PATH` | ffmpeg 路徑 | 從 `PATH` 找 |
| `NODE_PATH` | Node.js 路徑 | 從 `PATH` 找 |

## 注意

- 預設只綁 `127.0.0.1`。若改成對外開放，請只放在你信任的網路環境，並自行加上存取控制——這個服務沒有登入驗證，任何連得到的人都能叫它下載。
- 只下載你有權利下載的內容，並遵守來源網站的服務條款與著作權法。

## 授權

MITNC-1.0 (MIT + NO CLAUDE)，見 [LICENSE](LICENSE)。
