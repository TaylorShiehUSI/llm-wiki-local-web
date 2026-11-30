import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  CodexRunnerError,
  validateAndBuildInboxDraft,
} from "../dist/server/codexRunner.js";
import {
  executeAnalyzeInboxFlow,
  executeApplyInboxFlow,
  executeRestoreInboxFlow,
} from "../dist/server/inboxService.js";
import { createApp } from "../dist/server/index.js";
import {
  createInboxItem,
  deleteInboxItem,
  getInboxItem,
  InboxStoreError,
  listInboxItems,
  markInboxApplied,
  markInboxRestored,
  markInboxSkipped,
  saveInboxDraft,
  updateInboxItem,
} from "../dist/server/store.js";
import {
  applyInboxProposals,
  computeProposalDiff,
  createReadOnlyAnalysisSnapshot,
  restoreBackup,
  sha256Buffer,
  validateWikiWritePath,
  WikiWriteError,
} from "../dist/server/wikiWrite.js";

const TEST_ROOT = path.join(os.tmpdir(), `llm-wiki-commit02-${process.pid}`);
const VAULT = path.join(TEST_ROOT, "vault");
const VAULT_B = path.join(TEST_ROOT, "vault-b");
const OUTSIDE = path.join(TEST_ROOT, "outside");
const DATA_DIR = path.join(TEST_ROOT, "data");

function populateVault(vaultDir, withEscapedJunction = false) {
  fs.mkdirSync(path.join(vaultDir, "wiki", "concepts"), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, "raw", "notes"), { recursive: true });

  fs.writeFileSync(path.join(vaultDir, "AGENTS.md"), "# Agent Guide\n", "utf8");
  fs.writeFileSync(
    path.join(vaultDir, "wiki", "index.md"),
    "# Wiki Index\n\n- [[concepts/seven-layer|AI Agent 七層架構]]\n- [[concepts/layered-governance|分層治理]]\n",
    "utf8"
  );
  // CRLF file to verify EOL preservation
  fs.writeFileSync(
    path.join(vaultDir, "wiki", "concepts", "seven-layer.md"),
    "# AI Agent 七層架構\r\n\r\n## 核心分層\r\n\r\n從底層基礎設施到任務協作的七層模型。\r\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(vaultDir, "wiki", "concepts", "layered-governance.md"),
    "# 分層治理\n\n每層只負責自身抽象邊界內的決策與權限。\n",
    "utf8"
  );
  fs.writeFileSync(path.join(vaultDir, "raw", "notes", "clip.md"), "# Raw Clip\n", "utf8");
  if (withEscapedJunction) {
    fs.symlinkSync(OUTSIDE, path.join(vaultDir, "wiki", "escaped-dir"), "junction");
  }
}

function resetIsolatedVault() {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(OUTSIDE, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUTSIDE, "outside.md"), "# Outside\n", "utf8");
  populateVault(VAULT, true);
  populateVault(VAULT_B, false);
}

before(() => {
  resetIsolatedVault();
});

after(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe("Commit 02: Strict wiki/ Markdown write boundary", () => {
  it("rejects raw/, AGENTS.md, non-.md, traversal, and escaped junction paths", () => {
    for (const bad of [
      "raw/notes/clip.md",
      "AGENTS.md",
      "wiki/concepts/note.txt",
      "../outside/outside.md",
      "C:\\Windows\\win.ini",
      "wiki/.obsidian/app.md",
      "wiki/escaped-dir/outside.md",
    ]) {
      assert.throws(
        () => validateWikiWritePath(VAULT, bad),
        (err) => err instanceof WikiWriteError && err.code === "INVALID_PATH",
        `Expected INVALID_PATH for ${bad}`
      );
    }

    const okExisting = validateWikiWritePath(VAULT, "wiki/concepts/seven-layer.md");
    assert.equal(okExisting.exists, true);
    assert.equal(okExisting.canonicalRelativePath, "wiki/concepts/seven-layer.md");

    const okNew = validateWikiWritePath(VAULT, "wiki/concepts/sub/osi-analogy.md");
    assert.equal(okNew.exists, false);
    assert.equal(okNew.missingParentDirs.length, 1);
  });

  it("rejects Codex proposals targeting non-wiki or invalid action/existence combinations", async () => {
    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    try {
      assert.throws(
        () =>
          validateAndBuildInboxDraft(
            VAULT,
            snap,
            JSON.stringify({
              summary: "s",
              relatedNotes: [],
              proposals: [
                {
                  action: "update",
                  targetPath: "raw/notes/clip.md",
                  rationale: "r",
                  placementHint: "p",
                  proposedContent: "# hacked",
                },
              ],
            }),
            10
          ),
        (err) => err instanceof CodexRunnerError && err.code === "INVALID_OUTPUT"
      );

      assert.throws(
        () =>
          validateAndBuildInboxDraft(
            VAULT,
            snap,
            JSON.stringify({
              summary: "s",
              relatedNotes: [],
              proposals: [
                {
                  action: "create",
                  targetPath: "wiki/concepts/seven-layer.md",
                  rationale: "r",
                  placementHint: "p",
                  proposedContent: "# dup",
                },
              ],
            }),
            10
          ),
        (err) => err instanceof CodexRunnerError && err.code === "INVALID_OUTPUT"
      );
    } finally {
      snap.cleanup();
    }
  });
});

describe("Commit 02: Snapshot baseSha256, 409 Conflict (mid-analysis & review), Apply & Restore", () => {
  it("catches external modification DURING analysis with 409 Conflict and writes zero bytes", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const preAnalysisSha = sha256Buffer(fs.readFileSync(sevenPath));

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    try {
      const externalDuringAnalysis =
        "# AI Agent 七層架構\r\n\r\n## 核心分層\r\n\r\n外部於分析期間手動補充的段落。\r\n";
      fs.writeFileSync(sevenPath, externalDuringAnalysis, "utf8");
      const postExternalSha = sha256Buffer(fs.readFileSync(sevenPath));
      assert.notEqual(postExternalSha, preAnalysisSha);

      const draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "將 OSI 分層類比補入七層架構",
          relatedNotes: [
            {
              path: "wiki/concepts/seven-layer.md",
              sourceType: "wiki",
              relevance: "七層架構與 OSI 分層概念對應",
            },
          ],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補充 OSI 類比",
              placementHint: "文末新增章節",
              proposedContent:
                "# AI Agent 七層架構\n\n## 核心分層\n\n從底層基礎設施到任務協作的七層模型。\n\n## 與 OSI Layer 的類比\n\n每層只暴露穩定介面。\n",
            },
          ],
        }),
        25
      );

      assert.equal(draft.vaultRoot, fs.realpathSync(VAULT));
      assert.equal(draft.proposals[0].baseSha256, preAnalysisSha);
      assert.ok(draft.proposals[0].diff.addedLines > 0);
      assert.ok(!draft.proposals[0].baseContent.includes("外部於分析期間"));

      const item = createInboxItem({ title: "OSI 靈感", content: "OSI Layer 類比" }, DATA_DIR);
      saveInboxDraft(item.id, draft, DATA_DIR);

      assert.throws(
        () =>
          applyInboxProposals({
            vaultRoot: VAULT,
            draftVaultRoot: draft.vaultRoot,
            dataDir: DATA_DIR,
            inboxId: item.id,
            proposals: draft.proposals,
            selectedProposalIds: [draft.proposals[0].id],
          }),
        (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
      );

      assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), postExternalSha);
      assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");
    } finally {
      snap.cleanup();
    }
  });

  it("catches external modification DURING review on file #2 and stops ENTIRE multi-file batch", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const indexPath = path.join(VAULT, "wiki", "index.md");
    const origSevenSha = sha256Buffer(fs.readFileSync(sevenPath));

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "多檔提案",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補 OSI",
              placementHint: "文末",
              proposedContent:
                "# AI Agent 七層架構\n\n## 核心分層\n\n從底層基礎設施到任務協作的七層模型。\n\n## OSI\n新增內容。\n",
            },
            {
              action: "update",
              targetPath: "wiki/index.md",
              rationale: "更新索引",
              placementHint: "清單末尾",
              proposedContent:
                "# Wiki Index\n\n- [[concepts/seven-layer|AI Agent 七層架構]]\n- [[concepts/layered-governance|分層治理]]\n- OSI 類比已補入七層架構\n",
            },
          ],
        }),
        20
      );
    } finally {
      snap.cleanup();
    }

    fs.writeFileSync(indexPath, "# Wiki Index\n\n- 手動改動\n", "utf8");
    const editedIndexSha = sha256Buffer(fs.readFileSync(indexPath));

    const item = createInboxItem({ title: "多檔衝突測試", content: "OSI" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);

    assert.throws(
      () =>
        applyInboxProposals({
          vaultRoot: VAULT,
          draftVaultRoot: draft.vaultRoot,
          dataDir: DATA_DIR,
          inboxId: item.id,
          proposals: draft.proposals,
          selectedProposalIds: draft.proposals.map((p) => p.id),
        }),
      (err) =>
        err instanceof WikiWriteError &&
        err.code === "CONFLICT" &&
        err.status === 409 &&
        err.conflicts?.some((c) => c.path === "wiki/index.md")
    );

    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), origSevenSha);
    assert.equal(sha256Buffer(fs.readFileSync(indexPath)), editedIndexSha);
  });

  it("applies selected proposals (preserving CRLF), creates backup, and restores cleanly to exact pre-write bytes", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const newNotePath = path.join(VAULT, "wiki", "concepts", "osi", "osi-layer-analogy.md");
    const origSevenSha = sha256Buffer(fs.readFileSync(sevenPath));

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "新增 OSI 概念頁並更新七層架構連結",
          relatedNotes: [
            {
              path: "wiki/concepts/seven-layer.md",
              sourceType: "wiki",
              relevance: "七層架構主文",
            },
            {
              path: "wiki/concepts/layered-governance.md",
              sourceType: "wiki",
              relevance: "分層治理邊界",
            },
          ],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "加入 OSI 連結",
              placementHint: "文末",
              proposedContent:
                "# AI Agent 七層架構\n\n## 核心分層\n\n從底層基礎設施到任務協作的七層模型。\n\n## Relations\n- related_to: [[concepts/osi/osi-layer-analogy]]\n",
            },
            {
              action: "create",
              targetPath: "wiki/concepts/osi/osi-layer-analogy.md",
              rationale: "建立獨立概念筆記",
              placementHint: "新檔案",
              proposedContent: "# OSI Layer 類比\n\n對應七層架構與分層治理。\n",
            },
          ],
        }),
        30
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "OSI 完整寫回與還原", content: "OSI Layer" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);

    const applyRes = applyInboxProposals({
      vaultRoot: VAULT,
      draftVaultRoot: draft.vaultRoot,
      dataDir: DATA_DIR,
      inboxId: item.id,
      proposals: draft.proposals,
      selectedProposalIds: draft.proposals.map((p) => p.id),
    });
    markInboxApplied(item.id, applyRes, DATA_DIR);

    assert.equal(applyRes.appliedFiles.length, 2);
    const writtenSevenRaw = fs.readFileSync(sevenPath, "utf8");
    assert.ok(writtenSevenRaw.includes("\r\n"));
    assert.ok(writtenSevenRaw.includes("osi-layer-analogy"));
    assert.equal(fs.existsSync(newNotePath), true);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    const restoreRes = restoreBackup({
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      backupId: applyRes.backupId,
    });
    markInboxRestored(item.id, restoreRes.restoredAt, DATA_DIR);

    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), origSevenSha);
    assert.equal(fs.existsSync(newNotePath), false);
    assert.equal(fs.existsSync(path.dirname(newNotePath)), false);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");

    assert.throws(
      () =>
        restoreBackup({
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: applyRes.backupId,
        }),
      (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
    );

    markInboxSkipped(item.id, DATA_DIR);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "skipped");
  });

  it("rolls back ALL files and newly created directories when multi-file apply fails midway", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const govPath = path.join(VAULT, "wiki", "concepts", "layered-governance.md");
    const newPath = path.join(VAULT, "wiki", "concepts", "rollback-dir", "osi-new.md");

    const origSevenSha = sha256Buffer(fs.readFileSync(sevenPath));
    const origGovSha = sha256Buffer(fs.readFileSync(govPath));

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "三檔中途失敗測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "檔 1",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\n檔案一修改\n",
            },
            {
              action: "create",
              targetPath: "wiki/concepts/rollback-dir/osi-new.md",
              rationale: "檔 2",
              placementHint: "新檔",
              proposedContent: "# 新檔案\n",
            },
            {
              action: "update",
              targetPath: "wiki/concepts/layered-governance.md",
              rationale: "檔 3",
              placementHint: "文末",
              proposedContent: "# 分層治理\n\n檔案三修改\n",
            },
          ],
        }),
        15
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "中途失敗回滾", content: "test" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);

    let writeCount = 0;
    assert.throws(
      () =>
        applyInboxProposals({
          vaultRoot: VAULT,
          draftVaultRoot: draft.vaultRoot,
          dataDir: DATA_DIR,
          inboxId: item.id,
          proposals: draft.proposals,
          selectedProposalIds: draft.proposals.map((p) => p.id),
          writeFileFn: (targetPath, data) => {
            writeCount++;
            if (writeCount === 3) {
              throw new Error("EIO: simulated disk error on 3rd file");
            }
            fs.writeFileSync(targetPath, data);
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );

    assert.equal(writeCount, 3);
    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), origSevenSha);
    assert.equal(fs.existsSync(newPath), false);
    assert.equal(fs.existsSync(path.dirname(newPath)), false);
    assert.equal(sha256Buffer(fs.readFileSync(govPath)), origGovSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");
  });
});

describe("Commit 02 Review Round 1 Fixes: Vault binding, Restore consistency, Nested mkdir, Analyze lock, Short-note warning", () => {
  it("Blocker: blocks cross-Vault Apply & Undo (409, zero changes) even when relative paths and hashes are identical, and blocks legacy drafts/backups missing vaultRoot", async () => {
    resetIsolatedVault();
    const sevenA = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const sevenB = path.join(VAULT_B, "wiki", "concepts", "seven-layer.md");
    // Confirm VAULT and VAULT_B start with identical bytes & SHA-256 at the same relative path
    const origSha = sha256Buffer(fs.readFileSync(sevenA));
    assert.equal(sha256Buffer(fs.readFileSync(sevenB)), origSha);

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "跨 Vault 測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補段落",
              placementHint: "文末",
              proposedContent:
                "# AI Agent 七層架構\n\n## 核心分層\n\n從底層基礎設施到任務協作的七層模型。\n\n## 新段落\n內容\n",
            },
          ],
        }),
        12
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "跨 Vault 測試", content: "OSI" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);

    const activeIds = new Set();

    // 1. Cross-Vault Apply on VAULT_B MUST return 409 Conflict with zero disk writes
    assert.throws(
      () =>
        executeApplyInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT_B,
          dataDir: DATA_DIR,
          id: item.id,
          selectedProposalIds: [draft.proposals[0].id],
        }),
      (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
    );
    assert.equal(sha256Buffer(fs.readFileSync(sevenA)), origSha);
    assert.equal(sha256Buffer(fs.readFileSync(sevenB)), origSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");

    // 2. Legacy draft missing vaultRoot -> 409 Conflict prompting re-analysis
    const legacyDraft = { ...draft, vaultRoot: "" };
    saveInboxDraft(item.id, legacyDraft, DATA_DIR);
    assert.throws(
      () =>
        executeApplyInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          id: item.id,
          selectedProposalIds: [draft.proposals[0].id],
        }),
      (err) =>
        err instanceof WikiWriteError &&
        err.code === "CONFLICT" &&
        err.status === 409 &&
        err.message.includes("重新分析")
    );

    // 3. Apply cleanly on original VAULT
    saveInboxDraft(item.id, draft, DATA_DIR);
    const applied = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: [draft.proposals[0].id],
    });
    const appliedBytes = fs.readFileSync(sevenA);
    const appliedSha = sha256Buffer(appliedBytes);
    // Copy exact applied bytes to VAULT_B so even afterSha256 matches!
    fs.writeFileSync(sevenB, appliedBytes);

    // 4. Cross-Vault Undo on VAULT_B MUST return 409 Conflict with zero disk changes
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT_B,
          dataDir: DATA_DIR,
          backupId: applied.backupId,
        }),
      (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
    );
    assert.equal(sha256Buffer(fs.readFileSync(sevenA)), appliedSha);
    assert.equal(sha256Buffer(fs.readFileSync(sevenB)), appliedSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    // 5. Legacy backup manifest missing vaultRoot -> 409 Conflict with manual recovery hint
    const manifestPath = path.join(DATA_DIR, "backups", applied.backupId, "manifest.json");
    const savedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...savedManifest, vaultRoot: "" }, null, 2),
      "utf8"
    );
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: applied.backupId,
        }),
      (err) =>
        err instanceof WikiWriteError &&
        err.code === "CONFLICT" &&
        err.status === 409 &&
        err.message.includes(".data/backups/")
    );
    // Restore valid manifest & verify normal Undo on original VAULT succeeds
    fs.writeFileSync(manifestPath, JSON.stringify(savedManifest, null, 2), "utf8");
    const restored = executeRestoreInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      backupId: applied.backupId,
    });
    assert.equal(restored.item.status, "draft_ready");
    assert.equal(sha256Buffer(fs.readFileSync(sevenA)), origSha);
  });

  it("Major: rejects non-active/stale backup Undo (409) and rolls back mid-restore & Inbox store failures consistently", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const govPath = path.join(VAULT, "wiki", "concepts", "layered-governance.md");
    const origSevenSha = sha256Buffer(fs.readFileSync(sevenPath));
    const origGovSha = sha256Buffer(fs.readFileSync(govPath));

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "雙檔還原故障注入測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "檔 1",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\n更新 1\n",
            },
            {
              action: "update",
              targetPath: "wiki/concepts/layered-governance.md",
              rationale: "檔 2",
              placementHint: "文末",
              proposedContent: "# 分層治理\n\n更新 2\n",
            },
          ],
        }),
        15
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "還原故障注入", content: "test" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const activeIds = new Set();

    // First apply -> backup1 -> restore -> re-apply -> backup2
    const apply1 = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: draft.proposals.map((p) => p.id),
    });
    executeRestoreInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      backupId: apply1.backupId,
    });
    const apply2 = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: draft.proposals.map((p) => p.id),
    });
    const appliedSevenSha = sha256Buffer(fs.readFileSync(sevenPath));
    const appliedGovSha = sha256Buffer(fs.readFileSync(govPath));

    // Even if an old backup's restoredAt were null, non-active backup ownership MUST be rejected (409)
    const oldManifestPath = path.join(DATA_DIR, "backups", apply1.backupId, "manifest.json");
    const oldManifest = JSON.parse(fs.readFileSync(oldManifestPath, "utf8"));
    fs.writeFileSync(
      oldManifestPath,
      JSON.stringify({ ...oldManifest, restoredAt: null }, null, 2),
      "utf8"
    );
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: apply1.backupId,
        }),
      (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
    );

    // Mid-restore disk failure on 2nd file -> rolls back 1st file to exact applied bytes, manifest & Inbox stay applied
    let restoreWrites = 0;
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: apply2.backupId,
          writeFileFn: (p, d) => {
            restoreWrites++;
            if (restoreWrites === 2) {
              throw new Error("EIO: mid-restore write failure");
            }
            fs.writeFileSync(p, d);
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );
    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), appliedSevenSha);
    assert.equal(sha256Buffer(fs.readFileSync(govPath)), appliedGovSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");
    const manifest2Path = path.join(DATA_DIR, "backups", apply2.backupId, "manifest.json");
    assert.equal(JSON.parse(fs.readFileSync(manifest2Path, "utf8")).restoredAt, null);

    // Restore Inbox store write failure -> rolls back BOTH disk AND manifest.json so retry succeeds!
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: apply2.backupId,
          persistRestoredFn: () => {
            throw new Error("ENOSPC: inbox.json write failed during restore");
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );
    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), appliedSevenSha);
    assert.equal(sha256Buffer(fs.readFileSync(govPath)), appliedGovSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");
    assert.equal(JSON.parse(fs.readFileSync(manifest2Path, "utf8")).restoredAt, null);

    // Subsequent retry of Restore succeeds cleanly!
    const retryRestore = executeRestoreInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      backupId: apply2.backupId,
    });
    assert.equal(retryRestore.item.status, "draft_ready");
    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), origSevenSha);
    assert.equal(sha256Buffer(fs.readFileSync(govPath)), origGovSha);
    assert.ok(JSON.parse(fs.readFileSync(manifest2Path, "utf8")).restoredAt);
  });

  it("Major: handles Apply Inbox store failure (compensates cleanly, or preserves backup & reports recovery path if compensation also fails)", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const origSevenSha = sha256Buffer(fs.readFileSync(sevenPath));

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "Apply 儲存失敗測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補段",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\n新內容\n",
            },
          ],
        }),
        10
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "Apply 儲存失敗", content: "test" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const activeIds = new Set();

    // Case A: Inbox store write fails, automatic compensation succeeds -> disk & Inbox stay consistent
    assert.throws(
      () =>
        executeApplyInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          id: item.id,
          selectedProposalIds: [draft.proposals[0].id],
          persistAppliedFn: () => {
            throw new Error("EACCES: inbox.json locked");
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );
    assert.equal(sha256Buffer(fs.readFileSync(sevenPath)), origSevenSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");

    // Case B: Inbox store write fails AND compensation ALSO fails -> backup preserved + recovery path reported!
    let caughtErr = null;
    try {
      executeApplyInboxFlow({
        activeAnalyzeIds: activeIds,
        vaultRoot: VAULT,
        dataDir: DATA_DIR,
        id: item.id,
        selectedProposalIds: [draft.proposals[0].id],
        persistAppliedFn: () => {
          throw new Error("EACCES: inbox.json locked");
        },
        compensateRestoreFn: () => {
          throw new Error("EIO: compensation restore also failed");
        },
      });
    } catch (err) {
      caughtErr = err;
    }
    assert.ok(caughtErr instanceof WikiWriteError);
    assert.equal(caughtErr.code, "WRITE_FAILED");
    assert.equal(caughtErr.status, 500);
    assert.ok(caughtErr.message.includes(".data/backups/"));
    const match = caughtErr.details?.match(/backupId=([a-zA-Z0-9_-]+)/);
    assert.ok(match, "Expected backupId in error details");
    const preservedBackupId = match[1];
    const preservedManifest = path.join(DATA_DIR, "backups", preservedBackupId, "manifest.json");
    assert.equal(fs.existsSync(preservedManifest), true, "Backup must remain preserved for recovery");
    assert.equal(JSON.parse(fs.readFileSync(preservedManifest, "utf8")).restoredAt, null);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");
  });

  it("Major: cleans ALL empty directories created in batch when nested mkdir fails midway, preserving pre-existing dirs", async () => {
    resetIsolatedVault();
    const preExistingDir = path.join(VAULT, "wiki", "concepts");
    const dirA = path.join(preExistingDir, "nested-a");
    const dirB = path.join(dirA, "nested-b");
    const dirC = path.join(dirB, "nested-c");

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "巢狀 mkdir 中途失敗測試",
          relatedNotes: [],
          proposals: [
            {
              action: "create",
              targetPath: "wiki/concepts/nested-a/nested-b/nested-c/osi.md",
              rationale: "深層新檔",
              placementHint: "新檔",
              proposedContent: "# Deep OSI Note\n",
            },
          ],
        }),
        10
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "巢狀 mkdir 失敗", content: "test" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);

    let mkdirCount = 0;
    assert.throws(
      () =>
        applyInboxProposals({
          vaultRoot: VAULT,
          draftVaultRoot: draft.vaultRoot,
          dataDir: DATA_DIR,
          inboxId: item.id,
          proposals: draft.proposals,
          selectedProposalIds: [draft.proposals[0].id],
          mkdirFn: (dir) => {
            mkdirCount++;
            if (mkdirCount === 3) {
              throw new Error("EACCES: failed creating nested-c");
            }
            fs.mkdirSync(dir);
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );

    assert.equal(mkdirCount, 3);
    // All newly created empty dirs (nested-b, nested-a) were completely cleaned up!
    assert.equal(fs.existsSync(dirC), false);
    assert.equal(fs.existsSync(dirB), false);
    assert.equal(fs.existsSync(dirA), false);
    // Pre-existing wiki/concepts directory is preserved!
    assert.equal(fs.existsSync(preExistingDir), true);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");
  });

  it("Major: releases activeAnalyzeIds lock when markInboxAnalyzing fails so the same item can be retried", async () => {
    resetIsolatedVault();
    const item = createInboxItem({ title: "分析鎖釋放測試", content: "OSI" }, DATA_DIR);
    const activeIds = new Set();

    // Attempt 1: markInboxAnalyzing throws before Codex even starts
    await assert.rejects(
      () =>
        executeAnalyzeInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          id: item.id,
          timeoutMs: 10_000,
          markAnalyzingFn: () => {
            throw new Error("EIO: failed writing analyzing status");
          },
        }),
      (err) => err instanceof WikiWriteError && err.status === 500
    );

    // Lock MUST be released!
    assert.equal(activeIds.has(item.id), false);

    // Attempt 2 on the SAME item succeeds cleanly!
    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    try {
      const mockDraft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "重試成功",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "r",
              placementHint: "p",
              proposedContent: "# AI Agent 七層架構\n\n重試後補入。\n",
            },
          ],
        }),
        5
      );

      const retried = await executeAnalyzeInboxFlow({
        activeAnalyzeIds: activeIds,
        vaultRoot: VAULT,
        dataDir: DATA_DIR,
        id: item.id,
        timeoutMs: 10_000,
        runAnalyzeFn: async () => mockDraft,
      });

      assert.equal(retried.status, "draft_ready");
      assert.equal(retried.draft?.vaultRoot, fs.realpathSync(VAULT));
      assert.equal(activeIds.has(item.id), false);
    } finally {
      snap.cleanup();
    }
  });

  it("Minor: triggers >20% deletion warning on short notes (4 lines delete 2 -> warn; 5 lines delete 1 = 20% -> no warn)", () => {
    const fourLines = "line 1\nline 2\nline 3\nline 4\n";
    const twoLinesRemaining = "line 1\nline 2\n";
    const diffShortWarn = computeProposalDiff(
      "wiki/concepts/short.md",
      fourLines,
      twoLinesRemaining
    );
    assert.equal(diffShortWarn.baseLineCount, 4);
    assert.equal(diffShortWarn.removedLines, 2);
    assert.equal(diffShortWarn.deletionWarning, true);

    const fiveLines = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    const fourLinesRemaining = "line 1\nline 2\nline 3\nline 4\n";
    const diffExact20 = computeProposalDiff(
      "wiki/concepts/exact20.md",
      fiveLines,
      fourLinesRemaining
    );
    assert.equal(diffExact20.baseLineCount, 5);
    assert.equal(diffExact20.removedLines, 1);
    assert.equal(diffExact20.deletionWarning, false);

    // New file (0 base lines) never warns
    const diffCreate = computeProposalDiff("wiki/concepts/new.md", "", "# New\n");
    assert.equal(diffCreate.deletionWarning, false);
  });
});

describe("Commit 02 Review Round 2 Merge Conditions: Repointed Vault, Atomic Manifest Undo, Inbox Store Safety", () => {
  it("Condition 1: rejects Apply and Undo (409) when the original Vault path is repointed via junction to another identical Vault", async () => {
    resetIsolatedVault();
    const vaultSlot = path.join(TEST_ROOT, "vault-slot");
    const vaultMoved = path.join(TEST_ROOT, "vault-slot-moved");
    const vaultOther = path.join(TEST_ROOT, "vault-other-identical");
    populateVault(vaultSlot, false);
    populateVault(vaultOther, false);

    const slotSeven = path.join(vaultSlot, "wiki", "concepts", "seven-layer.md");
    const otherSeven = path.join(vaultOther, "wiki", "concepts", "seven-layer.md");
    const origSha = sha256Buffer(fs.readFileSync(slotSeven));
    assert.equal(sha256Buffer(fs.readFileSync(otherSeven)), origSha);

    // 1. Analyze on original real vaultSlot -> draft.vaultRoot is canonical vaultSlot
    const snap = await createReadOnlyAnalysisSnapshot(vaultSlot);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        vaultSlot,
        snap,
        JSON.stringify({
          summary: "重指路徑測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補段",
              placementHint: "文末",
              proposedContent:
                "# AI Agent 七層架構\n\n## 核心分層\n\n從底層基礎設施到任務協作的七層模型。\n\n## 新段\n內容\n",
            },
          ],
        }),
        10
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "重指路徑測試", content: "OSI" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const activeIds = new Set();

    // Move real vaultSlot aside and repoint the SAME path `vaultSlot` via junction -> `vaultOther`!
    fs.renameSync(vaultSlot, vaultMoved);
    fs.symlinkSync(vaultOther, vaultSlot, "junction");

    // Apply against repointed `vaultSlot` MUST fail with 409 Conflict (even though files & hashes match!)
    assert.throws(
      () =>
        executeApplyInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: vaultSlot,
          dataDir: DATA_DIR,
          id: item.id,
          selectedProposalIds: [draft.proposals[0].id],
        }),
      (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
    );
    assert.equal(
      sha256Buffer(fs.readFileSync(path.join(vaultMoved, "wiki", "concepts", "seven-layer.md"))),
      origSha
    );
    assert.equal(sha256Buffer(fs.readFileSync(otherSeven)), origSha);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");

    // Put original vaultSlot back -> Apply succeeds cleanly
    fs.unlinkSync(vaultSlot);
    fs.renameSync(vaultMoved, vaultSlot);
    const applied = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: vaultSlot,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: [draft.proposals[0].id],
    });
    const appliedBytes = fs.readFileSync(slotSeven);
    const appliedSha = sha256Buffer(appliedBytes);
    // Copy exact applied bytes into vaultOther too, then repoint vaultSlot -> vaultOther
    fs.writeFileSync(otherSeven, appliedBytes);
    fs.renameSync(vaultSlot, vaultMoved);
    fs.symlinkSync(vaultOther, vaultSlot, "junction");

    const manifestPath = path.join(DATA_DIR, "backups", applied.backupId, "manifest.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");

    // Undo against repointed `vaultSlot` MUST fail with 409 Conflict, leaving both Vaults, manifest, and Inbox untouched!
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: vaultSlot,
          dataDir: DATA_DIR,
          backupId: applied.backupId,
        }),
      (err) => err instanceof WikiWriteError && err.code === "CONFLICT" && err.status === 409
    );
    assert.equal(
      sha256Buffer(fs.readFileSync(path.join(vaultMoved, "wiki", "concepts", "seven-layer.md"))),
      appliedSha
    );
    assert.equal(sha256Buffer(fs.readFileSync(otherSeven)), appliedSha);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    // Clean up junction before restoring real directory
    fs.unlinkSync(vaultSlot);
    fs.renameSync(vaultMoved, vaultSlot);
  });

  it("Condition 2: preserves original manifest on partial temp write, rename failure, and Inbox save failure during Undo, allowing same backupId retry", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const govPath = path.join(VAULT, "wiki", "concepts", "layered-governance.md");
    const origSevenBytes = fs.readFileSync(sevenPath);
    const origGovBytes = fs.readFileSync(govPath);

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "原子 manifest Undo 測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "檔 1",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\n套用後 1\n",
            },
            {
              action: "update",
              targetPath: "wiki/concepts/layered-governance.md",
              rationale: "檔 2",
              placementHint: "文末",
              proposedContent: "# 分層治理\n\n套用後 2\n",
            },
          ],
        }),
        15
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "原子 manifest 測試", content: "test" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const activeIds = new Set();

    const applied = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: draft.proposals.map((p) => p.id),
    });

    const appliedSevenBytes = fs.readFileSync(sevenPath);
    const appliedGovBytes = fs.readFileSync(govPath);
    const backupDir = path.join(DATA_DIR, "backups", applied.backupId);
    const manifestPath = path.join(backupDir, "manifest.json");
    const origManifestRaw = fs.readFileSync(manifestPath, "utf8");

    // Fault A: Partial temp file write then fail -> original manifest untouched, notes rolled back, no leftover .tmp
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: applied.backupId,
          writeManifestTempFn: (tmpPath) => {
            fs.writeFileSync(tmpPath, '{"backupId":"truncated-partial', "utf8");
            throw new Error("ENOSPC: partial temp write failed");
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );
    assert.deepEqual(fs.readFileSync(sevenPath), appliedSevenBytes);
    assert.deepEqual(fs.readFileSync(govPath), appliedGovBytes);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), origManifestRaw);
    assert.equal(
      fs.readdirSync(backupDir).some((f) => f.endsWith(".tmp")),
      false,
      "Temp manifest file must be cleaned up"
    );
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    // Fault B: Rename/replace fails -> original manifest untouched, notes rolled back, no leftover .tmp
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: applied.backupId,
          renameManifestFn: () => {
            throw new Error("EACCES: rename failed");
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );
    assert.deepEqual(fs.readFileSync(sevenPath), appliedSevenBytes);
    assert.deepEqual(fs.readFileSync(govPath), appliedGovBytes);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), origManifestRaw);
    assert.equal(
      fs.readdirSync(backupDir).some((f) => f.endsWith(".tmp")),
      false
    );
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    // Fault C: Manifest replaced atomically, THEN Inbox save fails -> manifest AND notes rolled back cleanly
    assert.throws(
      () =>
        executeRestoreInboxFlow({
          activeAnalyzeIds: activeIds,
          vaultRoot: VAULT,
          dataDir: DATA_DIR,
          backupId: applied.backupId,
          persistRestoredFn: () => {
            throw new Error("EIO: inbox.json save failed");
          },
        }),
      (err) => err instanceof WikiWriteError && err.code === "WRITE_FAILED" && err.status === 500
    );
    assert.deepEqual(fs.readFileSync(sevenPath), appliedSevenBytes);
    assert.deepEqual(fs.readFileSync(govPath), appliedGovBytes);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), origManifestRaw);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    // Clear all faults -> SAME backupId Undo succeeds cleanly!
    const retried = executeRestoreInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      backupId: applied.backupId,
    });
    assert.equal(retried.item.status, "draft_ready");
    assert.deepEqual(fs.readFileSync(sevenPath), origSevenBytes);
    assert.deepEqual(fs.readFileSync(govPath), origGovBytes);
    assert.ok(JSON.parse(fs.readFileSync(manifestPath, "utf8")).restoredAt);
  });

  it("Condition 3: treats only ENOENT as empty inbox.json; aborts mutations & preserves original file byte-for-byte on read/JSON/non-array errors", () => {
    const storeDir = path.join(TEST_ROOT, "isolated-store");
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.mkdirSync(storeDir, { recursive: true });
    const inboxFile = path.join(storeDir, "inbox.json");

    // 1. Missing inbox.json (ENOENT) -> empty list, and creating first item succeeds
    assert.deepEqual(listInboxItems(storeDir), []);
    const first = createInboxItem({ title: "第一筆素材", content: "正常收件" }, storeDir);
    assert.equal(listInboxItems(storeDir).length, 1);
    const validRawBytes = fs.readFileSync(inboxFile);

    // 2. Non-ENOENT I/O read failure -> all read/create/delete/update abort with STORE_ERROR, file untouched
    const failingRead = () => {
      const err = new Error("EACCES: permission denied");
      err.code = "EACCES";
      throw err;
    };
    assert.throws(
      () => listInboxItems(storeDir, { readFileFn: failingRead }),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => createInboxItem({ content: "不可覆寫" }, storeDir, { readFileFn: failingRead }),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => deleteInboxItem(first.id, storeDir, { readFileFn: failingRead }),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => markInboxSkipped(first.id, storeDir, { readFileFn: failingRead }),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.deepEqual(fs.readFileSync(inboxFile), validRawBytes);

    // 3. Corrupted JSON -> all operations throw STORE_ERROR, corrupted file preserved byte-for-byte (no overwrite!)
    const corruptedBytes = Buffer.from('[{"id":"inb_1", BROKEN_JSON', "utf8");
    fs.writeFileSync(inboxFile, corruptedBytes);
    assert.throws(
      () => listInboxItems(storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => createInboxItem({ content: "新素材不可蓋掉壞檔" }, storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => deleteInboxItem(first.id, storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => updateInboxItem(first.id, (it) => it, storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.deepEqual(fs.readFileSync(inboxFile), corruptedBytes);

    // 4. Non-array top-level JSON -> all operations throw STORE_ERROR, file preserved byte-for-byte!
    const nonArrayBytes = Buffer.from('{"items": []}\n', "utf8");
    fs.writeFileSync(inboxFile, nonArrayBytes);
    assert.throws(
      () => listInboxItems(storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => createInboxItem({ content: "不可蓋掉非陣列檔" }, storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.throws(
      () => markInboxSkipped(first.id, storeDir),
      (e) => e instanceof InboxStoreError && e.code === "STORE_ERROR" && e.status === 500
    );
    assert.deepEqual(fs.readFileSync(inboxFile), nonArrayBytes);

    // 5. Recover valid inbox.json -> original item is readable and normal operations resume!
    fs.writeFileSync(inboxFile, validRawBytes);
    const recovered = listInboxItems(storeDir);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].id, first.id);
    const skipped = markInboxSkipped(first.id, storeDir);
    assert.equal(skipped?.status, "skipped");
    const second = createInboxItem({ title: "恢復後新增", content: "第二筆" }, storeDir);
    assert.equal(listInboxItems(storeDir).length, 2);
    assert.equal(getInboxItem(second.id, storeDir)?.title, "恢復後新增");
  });
});

describe("Commit 02 Final Gap: Preserve InboxStoreError (500 STORE_ERROR) when commit-stage second read fails", () => {
  it("Apply: preserves InboxStoreError (500 STORE_ERROR) when inbox.json becomes unreadable/corrupt on commit read, rolls back note, and allows retry", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const inboxFile = path.join(DATA_DIR, "inbox.json");
    const origSevenBytes = fs.readFileSync(sevenPath);

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "Apply 二次讀取故障測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補段",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\n二次讀取測試內容\n",
            },
          ],
        }),
        10
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "Apply 二次讀取故障", content: "OSI" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const validInboxBytes = fs.readFileSync(inboxFile);
    const corruptedInboxBytes = Buffer.from('[{"id":"corrupt_during_apply"', "utf8");
    const activeIds = new Set();

    // Entry read succeeds; corrupt inbox.json right during disk write so commit-stage markInboxApplied hits InboxStoreError!
    let caught = null;
    try {
      executeApplyInboxFlow({
        activeAnalyzeIds: activeIds,
        vaultRoot: VAULT,
        dataDir: DATA_DIR,
        id: item.id,
        selectedProposalIds: [draft.proposals[0].id],
        writeFileFn: (targetPath, data) => {
          fs.writeFileSync(targetPath, data);
          fs.writeFileSync(inboxFile, corruptedInboxBytes);
        },
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof InboxStoreError, `Expected InboxStoreError, got ${caught?.constructor?.name} (${caught?.code})`);
    assert.equal(caught.status, 500);
    assert.equal(caught.code, "STORE_ERROR");
    // Corrupted inbox.json preserved byte-for-byte; disk note rolled back to pre-apply bytes
    assert.deepEqual(fs.readFileSync(inboxFile), corruptedInboxBytes);
    assert.deepEqual(fs.readFileSync(sevenPath), origSevenBytes);

    // Restore valid inbox.json -> item is still draft_ready -> same draft Apply retry succeeds!
    fs.writeFileSync(inboxFile, validInboxBytes);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");

    const retried = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: [draft.proposals[0].id],
    });
    assert.equal(retried.item.status, "applied");
    assert.ok(fs.readFileSync(sevenPath, "utf8").includes("二次讀取測試內容"));
  });

  it("Undo: preserves InboxStoreError (500 STORE_ERROR) when inbox.json becomes corrupt on commit read, rolls back note & manifest, and allows same backupId retry", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const inboxFile = path.join(DATA_DIR, "inbox.json");
    const origSevenBytes = fs.readFileSync(sevenPath);

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "Undo 二次讀取故障測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補段",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\n套用後待還原內容\n",
            },
          ],
        }),
        10
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "Undo 二次讀取故障", content: "OSI" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const activeIds = new Set();

    const applied = executeApplyInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      id: item.id,
      selectedProposalIds: [draft.proposals[0].id],
    });

    const appliedSevenBytes = fs.readFileSync(sevenPath);
    const appliedInboxBytes = fs.readFileSync(inboxFile);
    const manifestPath = path.join(DATA_DIR, "backups", applied.backupId, "manifest.json");
    const origManifestBytes = fs.readFileSync(manifestPath);
    const corruptedInboxBytes = Buffer.from('{"not":"an_array_during_undo"}\n', "utf8");

    // Entry ownership check succeeds; corrupt inbox.json right during disk restore so commit-stage markInboxRestored hits InboxStoreError!
    let caught = null;
    try {
      executeRestoreInboxFlow({
        activeAnalyzeIds: activeIds,
        vaultRoot: VAULT,
        dataDir: DATA_DIR,
        backupId: applied.backupId,
        writeFileFn: (targetPath, data) => {
          fs.writeFileSync(targetPath, data);
          fs.writeFileSync(inboxFile, corruptedInboxBytes);
        },
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof InboxStoreError, `Expected InboxStoreError, got ${caught?.constructor?.name} (${caught?.code})`);
    assert.equal(caught.status, 500);
    assert.equal(caught.code, "STORE_ERROR");
    // Corrupted inbox.json, manifest.json, and applied note bytes all preserved/rolled back
    assert.deepEqual(fs.readFileSync(inboxFile), corruptedInboxBytes);
    assert.deepEqual(fs.readFileSync(manifestPath), origManifestBytes);
    assert.deepEqual(fs.readFileSync(sevenPath), appliedSevenBytes);

    // Restore valid inbox.json -> item is still applied -> same backupId Undo retry succeeds!
    fs.writeFileSync(inboxFile, appliedInboxBytes);
    assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

    const retried = executeRestoreInboxFlow({
      activeAnalyzeIds: activeIds,
      vaultRoot: VAULT,
      dataDir: DATA_DIR,
      backupId: applied.backupId,
    });
    assert.equal(retried.item.status, "draft_ready");
    assert.deepEqual(fs.readFileSync(sevenPath), origSevenBytes);
    assert.ok(JSON.parse(fs.readFileSync(manifestPath, "utf8")).restoredAt);
  });

  it("HTTP routes: POST /api/inbox/:id/apply and POST /api/backups/:backupId/restore return HTTP 500 with error.code=STORE_ERROR on commit-stage read failure, preserve bytes, and succeed on retry", async () => {
    resetIsolatedVault();
    const sevenPath = path.join(VAULT, "wiki", "concepts", "seven-layer.md");
    const inboxFile = path.join(DATA_DIR, "inbox.json");
    const origSevenBytes = fs.readFileSync(sevenPath);

    const snap = await createReadOnlyAnalysisSnapshot(VAULT);
    let draft;
    try {
      draft = validateAndBuildInboxDraft(
        VAULT,
        snap,
        JSON.stringify({
          summary: "HTTP STORE_ERROR 測試",
          relatedNotes: [],
          proposals: [
            {
              action: "update",
              targetPath: "wiki/concepts/seven-layer.md",
              rationale: "補段",
              placementHint: "文末",
              proposedContent: "# AI Agent 七層架構\n\nHTTP 驗收內容\n",
            },
          ],
        }),
        10
      );
    } finally {
      snap.cleanup();
    }

    const item = createInboxItem({ title: "HTTP STORE_ERROR", content: "OSI" }, DATA_DIR);
    saveInboxDraft(item.id, draft, DATA_DIR);
    const validDraftInboxBytes = fs.readFileSync(inboxFile);
    const corruptApplyBytes = Buffer.from('[{"broken_on_apply"', "utf8");
    const corruptUndoBytes = Buffer.from('{"non_array_on_undo":true}', "utf8");

    let corruptNextApply = true;
    let corruptNextUndo = false;

    const app = createApp({
      loadConfigFn: () => ({ vaultPath: VAULT, codexTimeoutMs: 60_000 }),
      getDataDirFn: () => DATA_DIR,
      applyWriteFileFn: (targetPath, data) => {
        fs.writeFileSync(targetPath, data);
        if (corruptNextApply) {
          corruptNextApply = false;
          fs.writeFileSync(inboxFile, corruptApplyBytes);
        }
      },
      restoreWriteFileFn: (targetPath, data) => {
        fs.writeFileSync(targetPath, data);
        if (corruptNextUndo) {
          corruptNextUndo = false;
          fs.writeFileSync(inboxFile, corruptUndoBytes);
        }
      },
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. HTTP Apply hits commit-stage InboxStoreError -> HTTP 500 + code=STORE_ERROR
      const applyFailRes = await fetch(`${baseUrl}/api/inbox/${item.id}/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedProposalIds: [draft.proposals[0].id], editedContents: {} }),
      });
      const applyFailBody = await applyFailRes.json();
      assert.equal(applyFailRes.status, 500);
      assert.equal(applyFailBody.error.code, "STORE_ERROR");
      assert.deepEqual(fs.readFileSync(inboxFile), corruptApplyBytes);
      assert.deepEqual(fs.readFileSync(sevenPath), origSevenBytes);

      // Restore valid inbox.json -> item is draft_ready -> HTTP Apply retry succeeds!
      fs.writeFileSync(inboxFile, validDraftInboxBytes);
      assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "draft_ready");

      const applyOkRes = await fetch(`${baseUrl}/api/inbox/${item.id}/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedProposalIds: [draft.proposals[0].id], editedContents: {} }),
      });
      const applyOkBody = await applyOkRes.json();
      assert.equal(applyOkRes.status, 200);
      assert.equal(applyOkBody.item.status, "applied");
      const backupId = applyOkBody.backupId;

      const appliedSevenBytes = fs.readFileSync(sevenPath);
      const appliedInboxBytes = fs.readFileSync(inboxFile);
      const manifestPath = path.join(DATA_DIR, "backups", backupId, "manifest.json");
      const origManifestBytes = fs.readFileSync(manifestPath);

      // 2. HTTP Undo hits commit-stage InboxStoreError -> HTTP 500 + code=STORE_ERROR
      corruptNextUndo = true;
      const undoFailRes = await fetch(`${baseUrl}/api/backups/${backupId}/restore`, {
        method: "POST",
      });
      const undoFailBody = await undoFailRes.json();
      assert.equal(undoFailRes.status, 500);
      assert.equal(undoFailBody.error.code, "STORE_ERROR");
      assert.deepEqual(fs.readFileSync(inboxFile), corruptUndoBytes);
      assert.deepEqual(fs.readFileSync(manifestPath), origManifestBytes);
      assert.deepEqual(fs.readFileSync(sevenPath), appliedSevenBytes);

      // Restore valid inbox.json -> item is applied -> HTTP Undo retry with SAME backupId succeeds!
      fs.writeFileSync(inboxFile, appliedInboxBytes);
      assert.equal(getInboxItem(item.id, DATA_DIR)?.status, "applied");

      const undoOkRes = await fetch(`${baseUrl}/api/backups/${backupId}/restore`, {
        method: "POST",
      });
      const undoOkBody = await undoOkRes.json();
      assert.equal(undoOkRes.status, 200);
      assert.equal(undoOkBody.item.status, "draft_ready");
      assert.deepEqual(fs.readFileSync(sevenPath), origSevenBytes);
      assert.ok(JSON.parse(fs.readFileSync(manifestPath, "utf8")).restoredAt);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
