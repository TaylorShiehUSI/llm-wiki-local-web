# 本機 LLM Wiki 網頁化｜首版 MVP 架構與實作計畫（v2）

> 本版採 **垂直切片（Commit-based）** 交付策略：先以 **Commit 01** 完成「唯讀查找與 GPT 問答」端對端閉環，再於後續 Commit 交付 Inbox 審核寫回與進階體驗（SSE、取消、查詢歷史）。

---

## 0. 背景與目標

本專案目標是建立一個**獨立的本機網頁應用（Local Web App）**，將「收件、查找、審核、寫回」串成日常個人知識管理工作流：

- **底層完全沿用既有資產**：Obsidian Markdown Vault（含 `wiki/`、`raw/`、索引頁等）、Vault 內的 `AGENTS.md` 規則，以及本機已登入 ChatGPT 帳號的 **Codex CLI**。
- **首版不做重型基礎設施**：不建獨立向量資料庫、不另設 OpenAI API Key、不改動 Obsidian Vault 既有結構。
- **網頁帶來的增量價值**：
  1. **查找（Search & Q&A）**：在同一頁結合快速關鍵字查原文（涵蓋 `wiki/` Markdown 與 `raw/` CSV）與 AI 綜合問答，並明確區分本次查詢命中「正式筆記 (`wiki/`)」、「原始資料 (`raw/`)」、「兩者皆有」或「本次查詢未找到」。
  2. **Inbox（收件 → 關聯提案 → Diff 審核 → 確認寫回）**：把隨手記下的想法、連結或對話存為待處理項目，讓 AI 找出既有相關筆記與建議修改位置，在網頁上預覽前後差異（Diff），**由使用者明確確認後才寫回本機 Markdown**。

---

## 1. 本機環境盤點結果（Windows）

| 工具 | 狀態 | 版本 / 路徑 / 備註 |
| :--- | :--- | :--- |
| Node.js / npm | 可用 | `v24.11.1`（透過 `PATH` 取得 `node` / `npm`） |
| Codex CLI | 可用 | `codex-cli 0.171.0`（透過 `PATH` 或 `%APPDATA%\npm\codex.ps1` 取得） |
| Git | 可用 | 透過 `PATH` 取得 `git` |
| Python | 可用 | `3.14.0`（本專案非必需） |
| ripgrep (`rg`) | 未安裝 | 本機快速關鍵字檢索直接以 Node.js 實作，不依賴外部 CLI |

### `codex exec` 整合參數（已實測 `codex-cli 0.171.0`）

- `-C, --cd <DIR>`：以 Obsidian Wiki 根目錄作為工作目錄，自動載入該目錄下的 `AGENTS.md`。
- `-s, --sandbox read-only`：強制唯讀沙盒，確保查詢與 Inbox 分析階段 **絕對不會修改任何 Wiki 檔案**。
- `--output-schema <FILE>`：約束最終回覆必須符合指定 JSON Schema。
- `-o, --output-last-message <FILE>`：將最終結構化 JSON 寫出至暫存檔，避免從 stdout 雜訊中解析。
- `--skip-git-repo-check`：即使 Obsidian Vault 非 Git repository 也能正常執行。
- `--ephemeral`：避免網頁端自動化查詢洗版使用者本機的 `codex resume` 歷史紀錄。
- 透過 `stdin`（`-`）傳遞 Prompt，避開 Windows 命令列長度限制與中文／換行／引號跳脫問題。
- `--json`（於 Commit 03 啟用）：串流 JSONL 事件轉為 SSE，在網頁即時顯示執行進度。

---

## 2. 系統架構與安全護欄

```mermaid
flowchart LR
    UI["本機網頁前端 (React + Vite + TypeScript)"]
    API["本機後端伺服器 (Node.js + Express + TypeScript, 127.0.0.1)"]
    FS["Obsidian Wiki Vault (wiki/*.md、raw/*.csv、AGENTS.md)"]
    CODEX["Codex CLI (codex exec -s read-only)"]
    GPT["雲端 GPT (沿用 ChatGPT 帳號登入)"]
    STORE["本機狀態檔 (.data/ config, inbox, history, backups)"]

    UI <-->|"REST API (Commit 03 擴充 SSE)"| API
    API -->|"關鍵字檢索 / 原文預覽 / Commit 02 審核寫回"| FS
    API -->|"設定檔與本機狀態"| STORE
    API -->|"stdin prompt + JSON Schema + -o 結果檔"| CODEX
    CODEX -->|"唯讀掃描索引與檔案"| FS
    CODEX <-->|"模型推理"| GPT
```

### 核心設計原則與安全護欄

1. **讀寫嚴格分離（Human-in-the-Loop）**
   - Codex CLI 一律以 `-s read-only` 執行，只負責檢索、閱讀、分析與產出結構化結果。
   - Commit 01 嚴格為唯讀系統（查詢前後 Vault 內容保證一致）；Commit 02 起對 Vault 的寫入一律由後端在使用者明確點擊「確認寫回」後執行。
2. **路徑白名單與越界防禦**
   - 任何原文預覽（`GET /api/note`）與未來寫回路徑，必須經 `path.resolve` + 真實路徑比對確認位於 `wikiRoot` 之內，嚴格阻擋 `..`、絕對路徑、磁碟機切換與 symlink 逃逸。
   - Commit 02 寫回預設禁止修改 `raw/`、`.obsidian/`、`.git/`、`AGENTS.md`。
3. **後端二次驗證模型輸出**
   - 讀取 `-o` 結果檔後，後端不只檢查 JSON 語法與 Schema 欄位，還會逐一驗證 `sources[].path` 是否為 Vault 內真實存在的合法檔案，阻斷幻覺路徑或越界路徑。
4. **檔案格式與編碼相容（Markdown + CSV）**
   - 關鍵字搜尋與原文預覽同時涵蓋 `wiki/` Markdown（`.md`）與 `raw/` CSV（`.csv`）。
   - 讀取檔案時妥善處理 UTF-8（含 BOM）與必要編碼相容，對大型 CSV 提供安全截斷與命中行預覽，避免瀏覽器卡頓。
5. **失敗處理與逾時防護**
   - 後端設定明確的 Codex 執行逾時（如 180 秒）；遇到 CLI 未登入、逾時、非零結束碼或輸出檔無效時，乾淨中止子行程樹（Windows `taskkill /T /F`），回傳明確錯誤原因，前端必須退出載入狀態並允許使用者重試。
6. **樂觀鎖與備份還原（Commit 02 實作）**
   - Inbox 的 `baseSha256` **必須對應產生草稿時所使用的原文快照**（不可於寫回前才重算）。確認寫回時若磁碟內容與該快照不一致，回傳 `409 Conflict` 拒絕覆蓋。
   - 每次確認寫回前先將原檔備份至 `.data/backups/<timestamp>_<id>/`，並保留還原能力與原檔換行格式（`CRLF` / `LF`）。
7. **本機限定與輕量儲存**
   - 伺服器預設僅綁定 `127.0.0.1`，不對外暴露。
   - 設定與狀態檔存放於專案目錄 `.data/`（列入 `.gitignore`）。

---

## 3. 兩大入口設計

### 入口一：查找（Search & Q&A）— Commit 01 交付核心

同一頁面提供兩種互補查詢模式：

| 模式 | 觸發方式 | 底層實作 | 適用情境 |
| :--- | :--- | :--- | :--- |
| **即時關鍵字檢索** | 輸入關鍵字檢索 | 本機 Node.js 全文檢索（涵蓋 `wiki/` `.md` 與 `raw/` `.csv` 的檔名與內文） | 查公司名、代號（如 `1234`）、精確詞彙、快速預覽原文 |
| **詢問 Wiki（AI 綜合提問）** | 點擊「詢問 Wiki」送出 | `codex exec -s read-only` + `--output-schema` + `-o` 結果檔 | 跨筆記整合、自然語言提問、確認涵蓋狀態 |

**查詢結果與狀態文案規格：**
- **涵蓋狀態徽章（Coverage）**：
  - `wiki_only`：本次查詢命中正式筆記
  - `raw_only`：本次查詢僅命中原始資料（未找到個股／主題專文）
  - `both`：本次查詢同時命中正式筆記與原始資料
  - `not_found`：本次查詢未找到
- **AI 綜合回答**：繁體中文 Markdown 渲染（支援標題、清單、表格、程式碼區塊）。
- **來源清單**：每筆列出相對路徑、類型標籤（`wiki` / `raw` / `other`）、命中原因與摘錄；點擊可在網頁內預覽原文（Markdown / CSV），並提供 Obsidian 開啟連結（`obsidian://open?path=...`）。
- **執行狀態與錯誤重試**：清楚呈現 `idle / loading / success / error` 狀態；失敗時顯示具體原因（未登入、逾時、輸出無效、Vault 設定錯誤）並提供一鍵重試。

### 入口二：Inbox（收件 → 分析提案 → 審核寫回）— Commit 02 交付

**狀態機：**
`pending（待分析）` → `analyzing（分析中）` → `draft_ready（待審核）` → `applied（已寫回）` / `skipped（略過）`

**核心流程：**
1. **收件**：貼入想法、文章連結或對話片段，寫入 `.data/inbox.json`。
2. **AI 關聯分析與草稿提案**：
   - 呼叫 `codex exec -s read-only`，遵循 Vault 內的 `AGENTS.md` 規範。
   - 產出「關聯既有筆記與理由」及「一至多份目標檔案提案（`update` / `create`）」。
   - 後端鎖定「產生草稿當下的原文快照與 `baseSha256`」並計算 Diff。
3. **審核與微調**：顯示目標檔案、動作類型、理由與修改前後 Diff；可個別勾選提案、微調草稿內容或附加指示重新分析。
4. **確認寫回 / 略過**：驗證 `baseSha256`（不符回傳 `409 Conflict`）→ 備份原檔 → 寫入 Markdown → 顯示更新結果與 Obsidian 連結（附還原點）；或略過不改檔。

---

## 4. 結構化輸出 Schema 規範

### 4.1 Commit 01：查找結果（`server/schemas/queryResult.schema.json`）

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["coverage", "coverageSummary", "answerMarkdown", "sources", "suggestedNextStep"],
  "properties": {
    "coverage": {
      "type": "string",
      "enum": ["wiki_only", "raw_only", "both", "not_found"]
    },
    "coverageSummary": {
      "type": "string",
      "description": "一句話說明本次查詢找到的是正式筆記、原始資料、兩者皆有，還是本次查詢未找到"
    },
    "answerMarkdown": {
      "type": "string",
      "description": "給使用者閱讀的繁體中文 Markdown 綜合回答"
    },
    "sources": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "sourceType", "reason", "excerpt"],
        "properties": {
          "path": { "type": "string" },
          "sourceType": { "type": "string", "enum": ["wiki", "raw", "other"] },
          "reason": { "type": "string" },
          "excerpt": { "type": "string" }
        }
      }
    },
    "suggestedNextStep": {
      "type": "string",
      "description": "若僅命中 raw 或本次查詢未找到，建議後續是否整理或轉入 Inbox"
    }
  }
}
```

**後端二次驗證規則（Commit 01）：**
- 驗證 JSON 可解析且所有 required 欄位型別正確。
- 將每個 `sources[].path` 正規化為相對於 `wikiRoot` 的 `/` 路徑並檢查磁碟存在性；不合法或不存在的路徑必須標記／過濾，不得直接提供預覽。
- 依實際存在來源目錄（`wiki/` vs `raw/`）覆核 `sourceType` 與 `coverage` 一致性。

### 4.2 Commit 02：Inbox 提案結果（`server/schemas/inboxProposal.schema.json`）

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["summary", "relatedNotes", "proposals"],
  "properties": {
    "summary": { "type": "string" },
    "relatedNotes": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "sourceType", "relevance"],
        "properties": {
          "path": { "type": "string" },
          "sourceType": { "type": "string", "enum": ["wiki", "raw", "other"] },
          "relevance": { "type": "string" }
        }
      }
    },
    "proposals": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["action", "targetPath", "rationale", "placementHint", "proposedContent"],
        "properties": {
          "action": { "type": "string", "enum": ["update", "create"] },
          "targetPath": { "type": "string" },
          "rationale": { "type": "string" },
          "placementHint": { "type": "string" },
          "proposedContent": { "type": "string" }
        }
      }
    }
  }
}
```

> **Commit 02 實作前確認項**：屆時依實際 Vault 筆記長度決定 `proposedContent` 沿用「完整內容＋大幅刪減警告」，或改採「區塊替換／patch」策略，同時確保「產生草稿所使用的原文快照」即為 `baseSha256` 鎖定基準。

---

## 5. 專案目錄與 API 規劃

### 目錄結構

```text
LLM Wiki 本機網頁/
├── package.json                  # scripts: dev, build, start
├── IMPLEMENTATION_PLAN.md        # 主實作計畫（本文件）
├── server/                       # 本機後端 (Node.js + Express + TypeScript, 127.0.0.1)
│   ├── index.ts                  # HTTP Server 與路由掛載
│   ├── config.ts                 # Vault 路徑、分類規則與設定儲存 (.data/config.json)
│   ├── wikiFs.ts                 # 安全路徑校驗、wiki(.md)+raw(.csv) 檢索與原文預覽
│   ├── codexRunner.ts            # codex exec 唯讀呼叫、stdin、逾時控制、結果驗證
│   ├── schemas/
│   │   ├── queryResult.schema.json       # Commit 01
│   │   └── inboxProposal.schema.json     # Commit 02
│   └── store.ts                  # Commit 02+ (.data/ inbox, queries, backups)
├── web/                          # 本機前端 (Vite + React + TypeScript)
│   ├── src/
│   │   ├── App.tsx               # 導覽與健康狀態列
│   │   ├── pages/
│   │   │   ├── SearchPage.tsx            # Commit 01：關鍵字快查 + 詢問 Wiki + 來源預覽
│   │   │   ├── SettingsBar/Modal.tsx     # Commit 01：Vault 路徑設定與健康檢查
│   │   │   └── InboxPage.tsx             # Commit 02：收件、提案、Diff 審核與寫回
│   │   └── components/
│   │       ├── SourceBadge.tsx           # Commit 01：wiki / raw / 涵蓋狀態徽章
│   │       ├── NotePreviewDrawer.tsx     # Commit 01：Markdown & CSV 原文預覽 + Obsidian 連結
│   │       ├── DiffViewer.tsx            # Commit 02
│   │       └── StreamStatus.tsx          # Commit 03
└── .data/                        # 本機設定、狀態與備份（.gitignore）
```

### API 分階段對應

#### Commit 01（唯讀查找與 GPT 問答）
- `GET /api/health`：檢查已設定 Vault 路徑是否存在、`AGENTS.md` 是否偵測到、`codex` CLI 版本與登入健康狀態。
- `GET /api/config` / `PUT /api/config`：讀取與更新既有 Vault 路徑。
- `GET /api/search/instant?q=...`：本機關鍵字搜尋，涵蓋 `wiki/` `.md` 與 `raw/` `.csv`，回傳命中檔案、分類與片段。
- `GET /api/note?path=...`：唯讀讀取 Vault 內單一檔案原文（嚴格防越界，支援 `.md` 與 `.csv` 預覽及大檔保護）。
- `POST /api/query`：標準 JSON 請求／回應，呼叫 `codex exec -s read-only --output-schema` 執行繁中提問，後端驗證結果格式與來源路徑後回傳；失敗回傳結構化錯誤碼（`NOT_LOGGED_IN` / `TIMEOUT` / `INVALID_OUTPUT` / `CONFIG_ERROR`）。

#### Commit 02（Inbox 收件、提案與審核寫回）
- `GET /api/inbox` / `POST /api/inbox` / `DELETE /api/inbox/:id`
- `POST /api/inbox/:id/analyze`：唯讀分析並鎖定目標原文快照與 `baseSha256`。
- `POST /api/inbox/:id/apply`：驗證 `baseSha256`（不符回傳 `409 Conflict`）、備份原檔並寫回。
- `POST /api/inbox/:id/skip`
- `POST /api/backups/:backupId/restore`

#### Commit 03（體驗強化）
- `POST /api/query` 與 `/analyze` 擴充 SSE 進度串流（`--json`）與取消執行（Abort + 子行程樹終止）。
- `GET /api/queries` 查詢歷史與一鍵轉入 Inbox。
- 一鍵啟動腳本（`.bat`）與完整操作 README。

---

## 6. 分 Commit 實作路線圖與驗收標準

### Commit 01｜唯讀查找與 GPT 問答

**Commit 訊息**：`feat(wiki-web): add read-only Wiki search and Codex Q&A`

**交付範圍：**
- 建立 React＋Vite 前端與 Express＋TypeScript 後端，綁定 `127.0.0.1`。
- 設定既有 Vault 路徑，頁面顯示 Vault、`AGENTS.md` 與 Codex CLI 的檢查結果。
- 同一頁提供「關鍵字搜尋」與「詢問 Wiki」；關鍵字搜尋涵蓋 `wiki/` Markdown 與 `raw/` CSV，並可在網頁內預覽原文（附 Obsidian 開啟連結）。
- 在 Windows 驗證已登入的 Codex CLI 能以唯讀模式接收繁中 `stdin`，透過 `--output-schema` 與 `-o` 產出結果檔；後端驗證結果格式與來源路徑，再顯示答案及涵蓋狀態。
- 顯示查詢中、完成或失敗狀態；未登入、逾時或輸出無效時，清楚提示原因、退出載入狀態並允許重試。
- **明確延後項目**：SSE、取消執行、查詢歷史與 Inbox 審核寫回皆由後續 Commit 交付。

**Commit 01 驗收條件：**

| 案例 | 通過條件 |
| :--- | :--- |
| **範例公司／1234** | 找到並預覽 `raw/sample-data/` 的行情和篩選紀錄。若本次僅命中原始資料，標示 `raw_only` 並顯示「本次查詢未找到個股專文」。 |
| **AI Agent 七層架構** | 回答可追溯至主文及相關筆記，來源清單皆為真實存在檔案且可開啟對應原文。 |
| **未命中查詢** | 查詢不存在主題時，標示 `not_found` 並顯示「本次查詢未找到」。 |
| **唯讀與路徑限制** | 查詢前後 Vault 內容完全一致；原文預覽 API 拒絕任何 Vault 外的路徑（如 `../` 或其他磁碟路徑）。 |
| **失敗處理** | CLI 未登入、逾時或輸出無效時，頁面乾淨退出載入狀態、顯示明確原因並允許重試。 |

---

### Commit 02｜Inbox 收件、提案與審核寫回

**Commit 訊息**：`feat(wiki-web): add Inbox triage, diff review, and safe write-back`

**交付範圍與驗收條件：**
- Inbox 待辦清單與狀態機（`pending` / `analyzing` / `draft_ready` / `applied` / `skipped`）。
- AI 關聯分析與多檔提案草稿、Diff 檢視與編輯、快照 `baseSha256` 樂觀鎖（`409 Conflict`）、寫前備份與還原、`raw/` 寫入保護。
- **驗收案例（OSI Layer 靈感）**：收進 Inbox 並分析後，顯示與「七層架構」「分層治理」的關聯理由、建議目標檔案與修改前後 Diff；未確認前本機零變動，確認後成功寫回並顯示筆記連結與備份點；外部修改原檔後確認寫回會正確回傳 `409 Conflict`。

---

### Commit 03｜串流進度、取消、查詢歷史與日常啟動

**Commit 訊息**：`feat(wiki-web): add SSE progress, cancellation, history, and launcher`

**交付範圍：**
- `codex exec --json` 轉 SSE 即時進度顯示與中止按鈕。
- 查詢歷史紀錄回看，以及從「僅命中 raw／未找到」結果一鍵轉入 Inbox。
- 本機一鍵啟動腳本（`.bat`）與日常使用 README。
