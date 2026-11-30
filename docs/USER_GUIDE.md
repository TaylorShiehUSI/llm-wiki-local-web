# LLM Wiki 本機網頁｜使用說明（User Guide）

> 適用版本：`v0.1.0`（含唯讀查找、SSE 進度與取消、查詢歷史與 Inbox 安全寫回閉環）

## 一、專案定位與核心理念

**LLM Wiki 本機網頁**是一套運行於 `127.0.0.1` 的本機知識庫工作台，將三個元件整合成低摩擦、可審計、完全本機可控的個人知識系統：

1. **Obsidian（知識本體）**：以既有 Vault 中的純文字 Markdown（`wiki/`）、原始資料表（`raw/`）與規則檔（`AGENTS.md`）作為唯一真相來源，不建立黑箱向量資料庫，保留完整的 Markdown 可移植性。
2. **本機 Codex / GPT CLI（推理引擎）**：直接沿用已登入 ChatGPT 帳號的本機 Codex CLI，不需額外申請 OpenAI API Key；問答與提案分析全程採唯讀沙盒模式（`-s read-only`），並由後端二次驗證結構化輸出與檔案路徑。
3. **本機網頁工作台（操作與安全閘門）**：提供即時關鍵字查找、原文抽屜預覽、SSE 即時進度串流、手動取消與行程樹回收、查詢歷史，以及「唯讀快照分析 → 逐檔 Diff 審核 → 備份後安全寫回 → 一鍵復原」的 Inbox 治理流程。

---

## 二、前置需求

- **Node.js 22+**
- **本機 Codex CLI**，且已於終端機完成 `codex login`
- 一個既有的 **Obsidian LLM Wiki Vault**（建議含 `wiki/`、`raw/`、`AGENTS.md`）

> 所有本機執行期資料（`.data/config.json`、`.data/inbox.json`、`.data/queries.json`、`.data/backups/`）皆儲存於專案本機 `.data/` 目錄並已列於 `.gitignore`，不會納入版本控制。

---

## 三、啟動與關閉（`start-wiki-web.bat`）

### 首次安裝與建置

```bash
npm install
npm run build
```

### 日常一鍵啟動（Windows 推薦）

直接雙擊專案根目錄的 `start-wiki-web.bat`，或於終端機執行：

```cmd
.\start-wiki-web.bat
```

啟動腳本支援含空格與繁體中文的 Windows 路徑，並自動執行以下檢查：

- 檢查 Node.js、`node_modules` 與建置產物（若尚未建置會自動執行 `npm run build`）。
- 檢查預設連接埠 `4310`：
  - 若同一份 LLM Wiki 服務已在執行，會驗證服務身分（`/api/meta` 與首頁 `/`），保留原 PID 不重複啟動第二個伺服器，並直接開啟瀏覽器。
  - 若連接埠遭其他程式佔用，會回傳非零並提示改用其他連接埠，不誤開瀏覽器。
- 啟動就緒後自動開啟 `http://127.0.0.1:4310/`。
- **停止服務**：在啟動終端視窗按 `Ctrl+C` 或直接關閉視窗即可。

### 常用啟動參數與環境變數

| 方式 | 說明 |
| --- | --- |
| `set PORT=4311` 後執行 `start-wiki-web.bat`（或 `--port=4311`） | 改用指定連接埠啟動 |
| `start-wiki-web.bat --rebuild` | 強制重新執行 `npm run build` 後啟動 |
| `start-wiki-web.bat --no-open` | 僅啟動本機伺服器，不自動開啟瀏覽器 |
| `start-wiki-web.bat --check-only` | 冷啟動自檢：驗證 `/api/meta`、`/api/health`、`/` 後自動停止本輪伺服器，並確認 PID 退出與連接埠釋放 |

---

## 四、首次設定 Vault

1. 開啟 `http://127.0.0.1:4310/`，點選右上角 **Vault 設定**（尚未設定時會自動展開）。
2. 輸入 Obsidian LLM Wiki Vault 的根目錄完整路徑並儲存（寫入 `.data/config.json`）。
3. 確認頂部三顆狀態燈號正常：
   - **Vault：已連線**
   - **AGENTS.md：已偵測**
   - **Codex：已登入**（若顯示未登入，先於終端機執行 `codex login` 再重新整理）

---

## 五、查找與唯讀 GPT 問答（「查找」分頁）

### 1. 本機關鍵字查找與原文預覽
- 在搜尋欄輸入關鍵字，立即掃描 `wiki/`（`.md`）與 `raw/`（`.csv`／`.md`）。
- 點選結果可於右側抽屜預覽原文（支援關鍵字高亮與大檔截斷保護），或點 **Obsidian** 直接在 Obsidian 開啟原檔。
- 後端嚴格驗證路徑位於 Vault 邊界內，拒絕任何跨目錄或符號連結逃逸讀取。

### 2. 詢問 Wiki（唯讀綜合問答 + SSE 進度）
- 輸入自然語言問題並點 **詢問 Wiki**，後端以唯讀模式呼叫 Codex CLI（`codex exec -s read-only --json --output-schema`），即時串流進度步驟與經過秒數。
- 回覆會明確標示涵蓋狀態：
  - `wiki_only`：命中正式筆記
  - `raw_only`：僅命中原始資料（尚未整理成專文）
  - `both`：同時命中正式筆記與原始資料
  - `not_found`：目前知識庫尚未收錄
- 所有引用的來源檔案皆經後端二次核驗確實存在於 Vault。

### 3. 手動取消執行
- 查詢進行中可隨時點 **取消執行**（`POST /api/runs/:runId/cancel`）：
  - 後端回傳 `200` 代表已受理取消，隨即中止 Codex 子行程樹（含登入預檢階段，Windows 以 `taskkill /T /F` 清理）。
  - 待所有行程與資源清理完成後，SSE 才會送出單一 `cancelled` 終態並開放立即重新查詢；取消的查詢**不會**寫入歷史。
  - 若按下取消當下伺服器已完成查詢（回傳 `409 ALREADY_FINISHED`），前端會保留 SSE 串流並顯示該次成功結果。
  - 若清理過程發生錯誤或逾時，後端僅發出單一 `error`（`code: CLEANUP_FAILED`）並指出未完成的清理步驟。

### 4. 查詢歷史與轉入 Inbox
- **查詢歷史**：僅**成功完成**的查詢會自動保存至本機 `.data/queries.json`（單次查詢依 `runId` 去重，不重複寫入；若歷史檔損毀採 fail-closed 保留原檔不覆寫，並於回答上方顯示警告）。
- 可於頁面下方 **查詢歷史** 點選任一紀錄回看或刪除。
- **跨 Vault 保護**：若曾切換 Vault，檢視舊 Vault 的歷史紀錄時會標明原所屬 Vault，並自動停用來源預覽按鈕，避免誤開目前 Vault 的同名筆記。
- **缺口轉入 Inbox**：當查詢結果為 `raw_only` 或 `not_found` 時，可點 **一鍵轉入 Inbox 整理** 建立待辦，再點提示列右側的 **前往 Inbox** 切換到 Inbox 頁進行分析與審核（若轉入失敗，會在原結果旁顯示錯誤並提供 **重試轉入**）。

---

## 六、Inbox 提案審核、安全寫回與復原（「Inbox」分頁）

Inbox 將零散靈感、對話或連結安全地轉化為正式 Wiki 筆記，全程採「**人機審核、先備份再寫入**」設計：

1. **收入新素材**：在左側填入標題（選填）、來源連結（選填）與內容，建立 `pending` 待辦（儲存於 `.data/inbox.json`）。
2. **唯讀冷凍快照分析**：
   - 選擇項目並點 **AI 分析與產生提案**（可附補充指示，如「新增獨立概念筆記並更新 index」）。
   - 後端會先在系統暫存目錄建立唯讀冷凍快照，再對快照呼叫 Codex CLI；分析期間完全不觸碰原 Vault，且支援 SSE 即時進度與 **取消執行**。
   - 若於預檢、快照或分析階段取消，後端會清理子行程與暫存快照並回復分析前狀態，保留既有草稿不被覆寫。
3. **逐檔 Diff 審核與微調**：
   - 分析完成進入 `draft_ready` 後，右側顯示摘要、關聯筆記、草稿所屬 Vault 與每個目標檔案的逐行 Diff。
   - 每份提案的 `baseSha256` 與 Diff 嚴格綁定模型分析當時所讀的冷凍快照。
   - 可逐檔勾選要寫回的提案，並在寫前直接編輯目標 Markdown 內容；若刪除行數超過原檔 20%，介面會顯示大量刪除警示。
4. **安全寫回**：
   - 點 **確認寫回已勾選檔案** 後，僅由後端執行寫入，嚴格限制目標必須位於 `wiki/` 內的 `.md` 檔案（禁止寫入 `raw/`、`AGENTS.md` 或 Vault 外部）。
   - 寫回前整批重新驗證原 Vault 身分、實際路徑、父目錄與每檔的 `baseSha256`；若分析或審核期間檔案遭外部修改，或已切換 Vault，一律回傳 `409 Conflict` 並整批零變更。
   - 寫回前先將既有檔案備份至 `.data/backups/`，再寫入目標檔；若多檔寫入中途失敗，自動回滾所有變更並清除本批新建的空目錄。
5. **一鍵復原（Undo）與略過**：
   - 狀態為 `applied` 的項目可點 **還原此次寫回**，後端核對原 Vault、目前套用版本與寫回後雜湊後，將既有筆記還原至寫前內容並刪除本批新建檔案。
   - 暫不處理的素材可點 **略過** 標記為 `skipped`。

---

## 七、常見故障排除

| 狀況 | 排查方式 |
| --- | --- |
| 頂部顯示 `Codex：未登入` | 於終端機執行 `codex login`，完成登入後回到網頁點重新整理 |
| 啟動時提示連接埠被佔用 | 關閉佔用 `4310` 的程式，或設定 `set PORT=4311` 後重跑 `start-wiki-web.bat` |
| 寫回或還原出現 `409 Conflict` | 代表目標檔案在分析後被外部（如 Obsidian）修改過，或目前設定的 Vault 與草稿所屬 Vault 不同；請切回原 Vault 或點 **重新分析提案** |
| 顯示 `STORE_ERROR` | 代表 `.data/inbox.json` 或 `.data/queries.json` 格式損毀；系統已採 fail-closed 保留原檔不覆寫，請先檢視並修復該 JSON 檔 |
| 取消時出現 `CLEANUP_FAILED` | 代表取消已受理，但部分子行程、暫存快照或 Inbox 狀態回寫未能確認完成；請依錯誤訊息中的具體步驟確認後再重試 |

---

## 八、開發與驗證指令

```bash
npm run typecheck   # 前後端 TypeScript 型別檢查
npm test            # 執行完整 45 項回歸與整合測試（皆使用隔離暫存 Vault）
npm run build       # 建置後端 dist/ 與前端 web/dist/
npm run dev         # 開發模式熱重載（前端 5173、後端 4310）
```
