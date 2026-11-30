# LLM Wiki 本機網頁

以獨立本機網頁提供 Obsidian LLM Wiki 的**唯讀查找**、**Codex CLI 綜合問答（SSE 即時進度與取消）**、**查詢歷史**與 **Inbox 提案審核寫回**，底層沿用既有的 Obsidian Markdown、`raw/` 原始資料、`AGENTS.md` 與已登入 ChatGPT 帳號的本機 Codex CLI（無需額外 OpenAI API Key 或向量資料庫）。

## 架構總覽與對比

| 完整運作總結 | 開源專案與本機工作台架構對比 |
| :---: | :---: |
| ![LLM Wiki 本機工作台｜完整運作總結](./docs/images/architecture-overview.jpg) | ![開源專案與本機工作台架構對比](./docs/images/architecture-comparison.jpg) |

> 詳細日常操作與故障排除請見 [使用說明（docs/USER_GUIDE.md）](./docs/USER_GUIDE.md)。

## 功能總覽

### Commit 01（唯讀查找與 GPT 問答）
- **環境與 Vault 設定**：僅綁定 `127.0.0.1`，可在網頁設定既有 Vault 路徑（儲存在 `.data/config.json`，不納入 Git），並顯示 Vault、`AGENTS.md` 與 Codex CLI 登入狀態。
- **關鍵字查找與原文預覽**：本機掃描 `wiki/`（`.md`）與 `raw/`（`.csv`／`.md`），可在網頁抽屜預覽 Markdown／CSV 原文並提供 Obsidian 開啟連結；嚴格拒絕 Vault 外的路徑存取。
- **詢問 Wiki（GPT 問答）**：以 `codex exec -s read-only --output-schema` 唯讀查詢本機 Wiki，後端二次驗證輸出 JSON 與來源路徑，明確標示涵蓋狀態（`wiki_only`、`raw_only`、`both`、`not_found`）。

### Commit 02（Inbox 提案、Diff 審核與安全寫回）
- **Inbox 收件與狀態管理**：貼入靈感、連結或對話素材（存於本機 `.data/inbox.json`），依狀態管理 `pending` → `analyzing` → `draft_ready` → `applied` / `skipped`。
- **唯讀快照分析與逐檔 Diff**：分析階段以冷凍快照唯讀呼叫 Codex CLI，每份提案的 `baseSha256`、Diff 與草稿原 Vault 身分均嚴格綁定模型實際讀取的原文快照，並支援寫前微調草稿與大量刪除警示。
- **安全寫回與備份還原**：僅允許寫入 `wiki/` 內的 `.md` 檔案；寫回前整批驗證原 Vault、實際路徑、父目錄與 `baseSha256`（任一衝突即回傳 `409 Conflict` 整批停止）；先備份至 `.data/backups/` 再寫入，中途失敗自動回滾並回收本批建立的空目錄，支援一鍵還原（Undo）。

### Commit 03（SSE 即時進度、取消執行、查詢歷史與一鍵啟動）
- **SSE 進度串流**：詢問 Wiki（`POST /api/query`）與 Inbox 分析（`POST /api/inbox/:id/analyze`）支援 `Accept: text/event-stream`，即時推送 `started`、`progress`（解析 `codex exec --json` 事件）、以及單一終態 `result` / `error` / `cancelled`。
- **手動取消與斷線清理**：前端顯示即時步驟與「取消執行」按鈕（呼叫 `POST /api/runs/:runId/cancel`）；若使用者取消或 SSE 斷線，後端自動中止 Codex 子行程樹（Windows 以 `taskkill /T /F` 回收）並確保單次執行僅產生單一終態。
- **查詢歷史與一鍵轉入 Inbox**：成功的查詢結果自動寫入本機 `.data/queries.json`（單次執行不重複寫入，且僅成功時落盤；檔案損毀時採 fail-closed 保留原檔並回報警告），可在網頁檢視或刪除紀錄。涵蓋狀態為 `raw_only` 或 `not_found` 時，可點選「一鍵轉入 Inbox 整理」建立待辦，再點「前往 Inbox」前往審核。
- **Windows 一鍵啟動**：提供 [start-wiki-web.bat](./start-wiki-web.bat)（支援含空格與中文路徑），自動檢查建置產物、偵測連接埠衝突、啟動本機伺服器並開啟瀏覽器。

## 啟動方式

前置需求：Node.js 22+ 與已完成 `codex login` 的本機 Codex CLI。

### 方式一：Windows 一鍵啟動（日常使用推薦）

首次使用先安裝套件並建置：

```bash
npm install
npm run build
```

之後直接雙擊專案根目錄的 `start-wiki-web.bat`（或於終端機執行 `.\start-wiki-web.bat`）即可：
- 自動檢查 `node_modules` 與建置產物（若尚未建置會自動執行 `npm run build`）。
- 檢查預設連接埠 `4310`：若本服務已在執行則直接開啟瀏覽器；若遭其他程式佔用會顯示明確錯誤並結束。
- 啟動完成後自動開啟 `http://127.0.0.1:4310/`。
- 如需更換連接埠，可設定環境變數 `PORT`（例如 `set PORT=4311` 後再執行 `start-wiki-web.bat`）。
- 常用旗標：`--rebuild`（強制重新建置）、`--no-open`（不自動開啟瀏覽器）、`--check-only`（啟動自檢並驗證 `/api/health` 與 `/` 後自動關閉）。

### 方式二：開發模式（前後端熱重載）

```bash
npm install
npm run dev
```

- 前端開發伺服器：`http://127.0.0.1:5173`
- 後端 API 伺服器：`http://127.0.0.1:4310`

### 方式三：正式建置與單一伺服器啟動

```bash
npm install
npm run build
npm start
```

啟動後開啟瀏覽器前往 `http://127.0.0.1:4310/`，於右上角 **Vault 設定** 輸入你的 Obsidian Wiki 根目錄路徑並儲存即可開始使用。

## 驗證與測試

```bash
npm run typecheck
npm test
npm run build
```

> 所有本機執行期資料（`.data/config.json`、`.data/inbox.json`、`.data/queries.json`、`.data/backups/`）皆已列於 `.gitignore`，不會納入版本控制。

## 隱私邊界與環境說明

- **本機儲存 vs 雲端推理**：您的 Obsidian Vault 原檔、設定、查詢歷史與寫前備份皆保留於本機（伺服器僅綁定 `127.0.0.1`）；當您主動執行「詢問 Wiki」或「Inbox AI 分析」時，本機 Codex CLI 會依您的 ChatGPT 帳號授權，將檢索到的相關片段傳送至雲端模型進行推理。
- **支援環境**：主要設計與驗證平台為 **Windows + Node.js 22+ + 本機 Codex CLI**（`start-wiki-web.bat` 為 Windows 一鍵啟動腳本；macOS／Linux 可直接透過 `npm run build && npm start` 啟動）。

## 授權條款

本專案採 [MIT License](./LICENSE) 開源授權。
