# Toxic Wolf Killer · 電子法官

面殺（面對面聚會）專用的**多人即時狼人殺**網頁：Cloudflare Workers + Durable Objects 當即時裁判，靜態 `index.html` 可託管於 GitHub Pages / Cloudflare Pages / Netlify。

## 功能摘要

- 4 位數房號、暱稱入場；5 分鐘內同暱稱斷線重連恢復身份
- Canvas 大廳：待命區 → 就緒區（5–12 人）由房主開局
- 自動配牌（狼 ≤ 總人數 1/3）、入夜確認、狼／女巫／預言家夜序
- **算術防窺**：非當前行動角色需解 3 題；錯超過 2 次 → 清晨中毒且不可開槍
- 白天 45 秒發言、電子／手動放逐、平票 PK、獵人／狼王開槍規則
- 繁中／英文一鍵切換；暗黑哥德視覺

## 檔案

| 檔案 | 說明 |
|------|------|
| `worker.js` | Worker 入口 + `GameRoom` Durable Object（WebSocket 與遊戲狀態） |
| `index.html` | 單一檔前端（HTML／CSS／Vanilla JS） |
| `wrangler.toml` | Workers／DO 綁定與 migration |

## 1. 部署後端（Cloudflare Workers）

### 前置

1. 安裝 Node.js，並登入 Cloudflare：
   ```bash
   npm install
   npx wrangler login
   ```
2. 確認帳號已啟用 Workers（免費方案即可；Durable Objects 需綁定 Workers 付費／訂閱方案時以 Cloudflare 當前說明為準）。

### 部署指令

```bash
npm run deploy
# 等同 npx wrangler deploy
```

成功後會得到類似：

```text
https://toxic-wolf-killer.<你的子網域>.workers.dev
```

**目前已部署（此帳號）：**

```text
https://toxic-wolf-killer.kenneth-grbo.workers.dev
wss://toxic-wolf-killer.kenneth-grbo.workers.dev/ws?room=1234
```

WebSocket 端點格式：

```text
wss://toxic-wolf-killer.<你的子網域>.workers.dev/ws?room=1234
```

在 [Cloudflare Dashboard → Workers](https://dash.cloudflare.com/) 可查看日誌、網域與設定（「介面控制」）。

### 本機開發

```bash
npm run dev
# 瀏覽器開 index.html，伺服器填 ws://127.0.0.1:8787
```

## 2. 部署前端（靜態託管）

### 設定 WebSocket 位址（A + B）

1. **常數 A**：編輯 `index.html` 頂部：
   ```js
   const WORKER_WS_URL = "wss://toxic-wolf-killer.<你的子網域>.workers.dev";
   ```
2. **輸入框 B**：登入頁「伺服器網址」可覆寫常數（方便換環境）。

### GitHub Pages

1. 推送到 `main`
2. Repo → **Settings → Pages** → Source: Deploy from branch → `main` / `/ (root)`
3. 開啟 `https://<user>.github.io/<repo>/`

### Cloudflare Pages / Netlify

上傳或連接本 repo，發佈根目錄的 `index.html` 即可（純靜態，無 build）。

## 3. 遊玩流程（面殺）

1. 全員打開同一前端頁面，輸入**相同 4 位房號**與各自暱稱。
2. 在 Canvas **右側待命 → 左側就緒**；人數 5–12 且無人待命時，房主按「開始遊戲」。
3. 依螢幕提示：入夜確認 → 夜序技能／算術題 → 清晨死訊 → 發言 → 投票。
4. 結束後房主可「再來一局」。

## 協定簡述

客戶端 → 伺服器：`join` / `move` / `start_game` / `night_ready` / `wolf_vote` / `witch_action` / `seer_check` / `math_answer` / `end_speak` / `day_vote` / `toggle_vote_mode` / `manual_exile` / `hunter_shoot` / `ack_dawn` / `rematch`

伺服器 → 客戶端：`joined` / `state`（依玩家視野裁剪） / `seer_result` / `error`；連線保活使用文字 `ping`/`pong`。

## 授權

MIT — 聚會自用與修改歡迎。
