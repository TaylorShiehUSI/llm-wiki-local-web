import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CodexRunnerError,
  parseCodexJsonlProgress,
  runCodexExecProcess,
  runCodexInboxAnalysis,
  runCodexQuery,
  terminateChildProcess,
} from "../dist/server/codexRunner.js";
import { createApp } from "../dist/server/index.js";
import {
  appendQueryHistory,
  listQueryHistory,
  QueryStoreError,
} from "../dist/server/queryStore.js";
import { saveInboxDraft } from "../dist/server/store.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

function createTempEnv(prefix = "wiki-c03-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vault = path.join(root, "vault");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(vault, "wiki"), { recursive: true });
  fs.mkdirSync(path.join(vault, "raw"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(vault, "AGENTS.md"), "# Test Vault\n", "utf8");
  fs.writeFileSync(
    path.join(vault, "wiki", "index.md"),
    "# Index\n\n- [[test-note]]\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(vault, "wiki", "test-note.md"),
    "# Test Note\n\nOriginal content.\n",
    "utf8"
  );
  return { root, vault, dataDir };
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup race on Windows
  }
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && typeof err === "object" && err.code === "EPERM";
  }
}

async function waitForPidDead(pid, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isPidAlive(pid);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function startAppServer(deps) {
  const app = createApp(deps);
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
    server.on("error", reject);
  });
}

/**
 * Streams a POST SSE request using raw Node http.request so tests can inspect
 * each event in real time and optionally destroy the socket mid-stream.
 */
function openSsePost(baseUrl, urlPath, body, callbacks = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const payload = JSON.stringify(body);
    const events = [];
    let buffer = "";
    let statusCode = 0;
    let headers = {};

    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        statusCode = res.statusCode ?? 0;
        headers = res.headers;

        const flushFrame = (frame) => {
          let eventName = "message";
          const dataLines = [];
          for (const rawLine of frame.split(/\r?\n/)) {
            if (!rawLine || rawLine.startsWith(":")) continue;
            if (rawLine.startsWith("event:")) {
              eventName = rawLine.slice("event:".length).trim();
            } else if (rawLine.startsWith("data:")) {
              dataLines.push(rawLine.slice("data:".length).trim());
            }
          }
          if (dataLines.length === 0) return;
          let parsed;
          try {
            parsed = JSON.parse(dataLines.join("\n"));
          } catch {
            parsed = dataLines.join("\n");
          }
          const ev = { event: eventName, data: parsed };
          events.push(ev);
          callbacks.onEvent?.(ev, req, res);
        };

        res.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          let sep = buffer.indexOf("\n\n");
          while (sep !== -1) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            flushFrame(frame);
            sep = buffer.indexOf("\n\n");
          }
        });

        res.on("end", () => {
          if (buffer.trim()) flushFrame(buffer.trim());
          resolve({ statusCode, headers, events, aborted: false });
        });

        res.on("close", () => {
          if (!res.complete) {
            resolve({ statusCode, headers, events, aborted: true });
          }
        });
      }
    );

    req.on("error", (err) => {
      if (callbacks.expectSocketAbort) {
        resolve({ statusCode, headers, events, aborted: true, error: err });
        return;
      }
      reject(err);
    });

    req.write(payload);
    req.end();
  });
}

function makeSampleQueryResult(question, coverage = "wiki_only") {
  return {
    question,
    coverage,
    coverageLabel: coverage === "raw_only" ? "僅原始資料" : "已有正式筆記",
    coverageSummary: "測試用回答摘要。",
    answerMarkdown: "這是測試回答內容。",
    sources: [],
    droppedSourceCount: 0,
    suggestedNextStep:
      coverage === "raw_only" ? "建議將此原始資料轉入 Inbox 整理。" : "無需額外操作。",
    elapsedMs: 120,
  };
}

/**
 * Helper runner backed by a REAL child Node process spawned via runCodexExecProcess.
 * The child prints its PID as a custom marker in a JSONL progress line and sleeps
 * until killed (via timeout or AbortSignal), letting tests verify real OS PID exit.
 */
function makeSleepingChildRunner({ pidSink, onSpawned }) {
  const childScript = [
    `process.stdout.write(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "PID:" + process.pid } }) + "\\n");`,
    `setInterval(() => {}, 1000);`,
  ].join(" ");

  return async (_vaultRoot, _questionOrItem, timeoutMs, options) => {
    const execRes = await runCodexExecProcess({
      inv: { command: process.execPath, prefixArgs: [], display: process.execPath },
      args: ["-e", childScript],
      prompt: "test",
      timeoutMs,
      signal: options?.signal,
      onProgress: (p) => {
        const m = /PID:(\d+)/.exec(p.detail);
        if (m) {
          pidSink.pid = Number(m[1]);
          onSpawned?.(pidSink.pid);
        }
        options?.onProgress?.(p);
      },
    });

    if (execRes.cancelled || options?.signal?.aborted) {
      throw new CodexRunnerError("CANCELLED", "查詢已取消。");
    }
    if (execRes.timedOut) {
      throw new CodexRunnerError("TIMEOUT", "Codex 查詢逾時。");
    }
    throw new CodexRunnerError("CODEX_ERROR", "Unexpected child exit");
  };
}

function runBatCommand(batPath, args, envExtra = {}) {
  return new Promise((resolve) => {
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `""${batPath}" ${args.join(" ")}"`], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        WIKI_LAUNCHER_NO_PAUSE: "1",
        WIKI_LAUNCHER_NO_OPEN: "1",
        ...envExtra,
      },
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

// ============================================================================
// Tests
// ============================================================================

test("C03-01: SSE 查詢成功 — 串流 started/progress/單一 result，歷史精準落盤 1 筆不重複並可刪除", async () => {
  const env = createTempEnv();
  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: async (_v, question, _t, options) => {
      options?.onProgress?.({
        step: "reading",
        detail: "正在閱讀 wiki/index.md",
        timestamp: new Date().toISOString(),
      });
      return makeSampleQueryResult(question, "wiki_only");
    },
  });

  try {
    const sse = await openSsePost(srv.baseUrl, "/api/query", {
      question: "測試成功查詢",
    });

    assert.equal(sse.statusCode, 200);
    assert.ok(String(sse.headers["content-type"]).includes("text/event-stream"));

    const names = sse.events.map((e) => e.event);
    assert.equal(names[0], "started");
    assert.ok(names.includes("progress"));
    const terminalEvents = sse.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(terminalEvents.length, 1, "Must emit exactly one terminal event");
    assert.equal(terminalEvents[0].event, "result");

    const runId = sse.events[0].data.runId;
    assert.equal(terminalEvents[0].data.runId, runId);

    // History persisted exactly once
    const listRes = await fetch(`${srv.baseUrl}/api/queries`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.items.length, 1);
    assert.equal(listBody.items[0].id, runId);
    assert.equal(listBody.items[0].question, "測試成功查詢");

    // Dedup check: calling appendQueryHistory again with same id does NOT duplicate
    appendQueryHistory(
      {
        id: runId,
        vaultRoot: fs.realpathSync(env.vault),
        result: makeSampleQueryResult("測試成功查詢", "wiki_only"),
      },
      env.dataDir
    );
    assert.equal(listQueryHistory(env.dataDir).length, 1);

    // Delete works
    const delRes = await fetch(`${srv.baseUrl}/api/queries/${encodeURIComponent(runId)}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    assert.equal(listQueryHistory(env.dataDir).length, 0);
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-02: SSE 查詢執行失敗 — 發出單一 error 終態、不寫入歷史且後續可再查詢", async () => {
  const env = createTempEnv();
  let callCount = 0;
  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: async (_v, question, _t, options) => {
      callCount++;
      options?.onProgress?.({
        step: "preflight",
        detail: "檢查登入狀態",
        timestamp: new Date().toISOString(),
      });
      if (callCount === 1) {
        throw new CodexRunnerError("NOT_LOGGED_IN", "Codex CLI 尚未登入");
      }
      return makeSampleQueryResult(question);
    },
  });

  try {
    const first = await openSsePost(srv.baseUrl, "/api/query", {
      question: "未登入測試",
    });
    assert.equal(first.statusCode, 200);
    const terminals = first.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].event, "error");
    assert.equal(terminals[0].data.code, "NOT_LOGGED_IN");
    assert.equal(listQueryHistory(env.dataDir).length, 0);

    // Follow-up query succeeds
    const second = await openSsePost(srv.baseUrl, "/api/query", {
      question: "重試查詢",
    });
    const terminals2 = second.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(terminals2.length, 1);
    assert.equal(terminals2[0].event, "result");
    assert.equal(listQueryHistory(env.dataDir).length, 1);
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-03: SSE 查詢逾時 — 真實子行程於逾時後終止，單一 error(TIMEOUT)，不寫歷史", async () => {
  const env = createTempEnv();
  const pidSink = { pid: 0 };

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 1_200 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: makeSleepingChildRunner({ pidSink }),
  });

  try {
    const sse = await openSsePost(srv.baseUrl, "/api/query", {
      question: "逾時測試",
      timeoutMs: 1_000,
    });

    assert.equal(sse.statusCode, 200);
    const terminals = sse.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].event, "error");
    assert.equal(terminals[0].data.code, "TIMEOUT");
    assert.ok(pidSink.pid > 0, "Expected real child process PID to be spawned");
    assert.equal(await waitForPidDead(pidSink.pid), true, "Child PID must exit on timeout");
    assert.equal(listQueryHistory(env.dataDir).length, 0);
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-04: 手動取消查詢 — POST /api/runs/:runId/cancel 終止真實子行程、單一 cancelled、不寫歷史且可再查詢", async () => {
  const env = createTempEnv();
  const pidSink = { pid: 0 };
  let mode = "sleep";
  let runIdFromStart = "";
  let cancelHttpResult = null;
  let cancelTriggered = false;

  const sleepRunner = makeSleepingChildRunner({
    pidSink,
    onSpawned: async () => {
      if (cancelTriggered || !runIdFromStart) return;
      cancelTriggered = true;
      const res = await fetch(
        `${srv.baseUrl}/api/runs/${encodeURIComponent(runIdFromStart)}/cancel`,
        { method: "POST" }
      );
      cancelHttpResult = { status: res.status, body: await res.json() };
    },
  });

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: async (v, q, t, opts) => {
      if (mode === "sleep") return sleepRunner(v, q, t, opts);
      return makeSampleQueryResult(q);
    },
  });

  try {
    const sse = await openSsePost(
      srv.baseUrl,
      "/api/query",
      { question: "手動取消測試" },
      {
        onEvent: (ev) => {
          if (ev.event === "started") {
            runIdFromStart = ev.data.runId;
            if (pidSink.pid > 0 && !cancelTriggered) {
              cancelTriggered = true;
              void fetch(
                `${srv.baseUrl}/api/runs/${encodeURIComponent(runIdFromStart)}/cancel`,
                { method: "POST" }
              ).then(async (res) => {
                cancelHttpResult = { status: res.status, body: await res.json() };
              });
            }
          }
        },
      }
    );

    assert.ok(cancelHttpResult, "Cancel API should have been called");
    assert.equal(cancelHttpResult.status, 200);
    assert.equal(cancelHttpResult.body.cancelled, true);

    const terminals = sse.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].event, "cancelled");
    assert.ok(pidSink.pid > 0);
    assert.equal(await waitForPidDead(pidSink.pid), true, "Child PID must exit after cancel");
    assert.equal(listQueryHistory(env.dataDir).length, 0);

    // Subsequent query succeeds cleanly
    mode = "ok";
    const retry = await openSsePost(srv.baseUrl, "/api/query", {
      question: "取消後重新查詢",
    });
    const retryTerms = retry.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(retryTerms.length, 1);
    assert.equal(retryTerms[0].event, "result");
    assert.equal(listQueryHistory(env.dataDir).length, 1);
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-05: SSE 客戶端斷線 — 後端偵測 socket 中斷並終止真實子行程，不寫歷史", async () => {
  const env = createTempEnv();
  const pidSink = { pid: 0 };
  let activeReq = null;
  let disconnected = false;

  const sleepRunner = makeSleepingChildRunner({
    pidSink,
    onSpawned: () => {
      if (!disconnected && activeReq) {
        disconnected = true;
        activeReq.destroy();
      }
    },
  });

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: sleepRunner,
  });

  try {
    await openSsePost(
      srv.baseUrl,
      "/api/query",
      { question: "斷線測試" },
      {
        expectSocketAbort: true,
        onEvent: (ev, req) => {
          activeReq = req;
          if (ev.event === "progress" && pidSink.pid > 0 && !disconnected) {
            disconnected = true;
            req.destroy();
          }
        },
      }
    );

    assert.ok(pidSink.pid > 0, "Real child PID must have started before disconnect");
    assert.equal(
      await waitForPidDead(pidSink.pid),
      true,
      "Child PID must be killed on SSE client disconnect"
    );
    assert.equal(listQueryHistory(env.dataDir).length, 0);
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-06: 取消與完成競態（雙向） — 單次查詢永遠只有單一終態且歷史寫入一致", async () => {
  const env = createTempEnv();

  // --- Direction A: Complete wins right before cancel arrives ---
  {
    let releaseRunner;
    const srv = await startAppServer({
      loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
      getDataDirFn: () => env.dataDir,
      runQueryFn: async (_v, question) => {
        await new Promise((r) => {
          releaseRunner = r;
        });
        return makeSampleQueryResult(question);
      },
    });

    try {
      let runId = "";
      let cancelResPromise = null;
      const ssePromise = openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: "競態A完成勝出" },
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              runId = ev.data.runId;
              // Resolve runner first, then immediately race cancel
              releaseRunner();
              setTimeout(() => {
                cancelResPromise = fetch(
                  `${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`,
                  { method: "POST" }
                );
              }, 10);
            }
          },
        }
      );

      const sse = await ssePromise;
      // Wait for cancel call
      while (!cancelResPromise) await new Promise((r) => setTimeout(r, 10));
      const cancelRes = await cancelResPromise;
      const cancelJson = await cancelRes.json();

      assert.equal(cancelRes.status, 409);
      assert.equal(cancelJson.error.code, "ALREADY_FINISHED");

      const terminals = sse.events.filter((e) =>
        ["result", "error", "cancelled"].includes(e.event)
      );
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].event, "result");
      assert.equal(listQueryHistory(env.dataDir).length, 1);
    } finally {
      await srv.close();
    }
  }

  // --- Direction B: Cancel wins just before runner resolves with a valid result ---
  {
    const envB = createTempEnv("wiki-c03-raceb-");
    const srv = await startAppServer({
      loadConfigFn: () => ({ vaultPath: envB.vault, codexTimeoutMs: 30_000 }),
      getDataDirFn: () => envB.dataDir,
      runQueryFn: async (_v, question, _t, options) => {
        // Deliberately wait for abort and STILL resolve with a valid result (worst-case race)
        await new Promise((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return makeSampleQueryResult(question);
      },
    });

    try {
      let cancelRes = null;
      const sse = await openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: "競態B取消勝出" },
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              void fetch(
                `${srv.baseUrl}/api/runs/${encodeURIComponent(ev.data.runId)}/cancel`,
                { method: "POST" }
              ).then(async (res) => {
                cancelRes = { status: res.status, body: await res.json() };
              });
            }
          },
        }
      );

      assert.ok(cancelRes);
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.body.cancelled, true);

      const terminals = sse.events.filter((e) =>
        ["result", "error", "cancelled"].includes(e.event)
      );
      assert.equal(terminals.length, 1, "Must emit ONLY cancelled, never result");
      assert.equal(terminals[0].event, "cancelled");
      assert.equal(
        listQueryHistory(envB.dataDir).length,
        0,
        "Cancelled run must NEVER write history even if runner resolved"
      );
    } finally {
      await srv.close();
      removeDirSafe(envB.root);
    }
  }

  removeDirSafe(env.root);
});

test("C03-07: Inbox SSE 分析與手動取消 — 子行程結束、狀態回復 pending、鎖立即釋放且重試成功", async () => {
  const env = createTempEnv();
  const pidSink = { pid: 0 };
  let mode = "sleep";
  let runId = "";
  let cancelTriggered = false;
  let cancelResult = null;

  const sleepRunner = makeSleepingChildRunner({
    pidSink,
    onSpawned: async () => {
      if (cancelTriggered || !runId) return;
      cancelTriggered = true;
      const res = await fetch(
        `${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`,
        { method: "POST" }
      );
      cancelResult = { status: res.status, body: await res.json() };
    },
  });

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runInboxAnalyzeFn: async (v, item, t, opts) => {
      if (mode === "sleep") return sleepRunner(v, item, t, opts);
      return {
        vaultRoot: fs.realpathSync(v),
        summary: "重新分析成功摘要",
        relatedNotes: [],
        proposals: [],
        analyzedAt: new Date().toISOString(),
        elapsedMs: 50,
      };
    },
  });

  try {
    // 1. Create inbox item
    const createRes = await fetch(`${srv.baseUrl}/api/inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "OSI 靈感", content: "七層架構與分層治理對照" }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();

    // 2. Analyze via SSE and cancel mid-flight
    const sse = await openSsePost(
      srv.baseUrl,
      `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
      {},
      {
        onEvent: (ev) => {
          if (ev.event === "started") {
            runId = ev.data.runId;
            if (pidSink.pid > 0 && !cancelTriggered) {
              cancelTriggered = true;
              void fetch(
                `${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`,
                { method: "POST" }
              ).then(async (res) => {
                cancelResult = { status: res.status, body: await res.json() };
              });
            }
          }
        },
      }
    );

    assert.ok(cancelResult);
    assert.equal(cancelResult.status, 200);
    const terms = sse.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(terms.length, 1);
    assert.equal(terms[0].event, "cancelled");
    assert.equal(await waitForPidDead(pidSink.pid), true);

    // 3. Status immediately restored to pending & lock released
    const listRes = await fetch(`${srv.baseUrl}/api/inbox`);
    const listBody = await listRes.json();
    assert.equal(listBody.items[0].status, "pending");
    assert.equal(listBody.items[0].lastError, null);

    // 4. Immediate retry succeeds (no 409 lock stuck)
    mode = "ok";
    const retry = await openSsePost(
      srv.baseUrl,
      `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
      {}
    );
    const retryTerms = retry.events.filter((e) =>
      ["result", "error", "cancelled"].includes(e.event)
    );
    assert.equal(retryTerms.length, 1);
    assert.equal(retryTerms[0].event, "result");
    assert.equal(retryTerms[0].data.status, "draft_ready");
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-08: 查詢歷史 fail-closed — queries.json 損毀或非陣列時保留原檔並回 500 STORE_ERROR，查詢主結果仍回傳並附警告", async () => {
  const env = createTempEnv();
  const queriesPath = path.join(env.dataDir, "queries.json");
  const brokenBytes = Buffer.from("{ broken json !!!", "utf8");
  fs.writeFileSync(queriesPath, brokenBytes);

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: async (_v, question) => makeSampleQueryResult(question, "raw_only"),
  });

  try {
    // GET returns 500 STORE_ERROR
    const getRes = await fetch(`${srv.baseUrl}/api/queries`);
    assert.equal(getRes.status, 500);
    const getBody = await getRes.json();
    assert.equal(getBody.error.code, "STORE_ERROR");
    assert.deepEqual(fs.readFileSync(queriesPath), brokenBytes);

    // DELETE returns 500 STORE_ERROR and preserves bytes
    const delRes = await fetch(`${srv.baseUrl}/api/queries/run_fake`, { method: "DELETE" });
    assert.equal(delRes.status, 500);
    const delBody = await delRes.json();
    assert.equal(delBody.error.code, "STORE_ERROR");
    assert.deepEqual(fs.readFileSync(queriesPath), brokenBytes);

    // Successful query still emits result with historyWarning and preserves broken file
    const sse = await openSsePost(srv.baseUrl, "/api/query", {
      question: "損毀歷史檔仍應回傳答案",
    });
    const resEvent = sse.events.find((e) => e.event === "result");
    assert.ok(resEvent, "Query result must still be delivered");
    assert.ok(
      typeof resEvent.data.historyWarning === "string" &&
        resEvent.data.historyWarning.includes("queries.json")
    );
    assert.deepEqual(
      fs.readFileSync(queriesPath),
      brokenBytes,
      "Corrupted queries.json must NOT be overwritten"
    );

    // Non-array JSON also fails closed
    const objBytes = Buffer.from('{"not":"an_array"}', "utf8");
    fs.writeFileSync(queriesPath, objBytes);
    assert.throws(
      () => listQueryHistory(env.dataDir),
      (err) => err instanceof QueryStoreError && err.code === "STORE_ERROR"
    );
    assert.deepEqual(fs.readFileSync(queriesPath), objBytes);
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-09: parseCodexJsonlProgress 單元測試 — 正確解析 Codex JSONL 事件並忽略非 JSON 行", () => {
  const s1 = parseCodexJsonlProgress(JSON.stringify({ type: "thread.started" }));
  assert.equal(s1?.step, "started");

  const s2 = parseCodexJsonlProgress(
    JSON.stringify({
      type: "item.started",
      item: { type: "command_execution", command: "cat wiki/index.md" },
    })
  );
  assert.equal(s2?.step, "reading");
  assert.ok(s2?.detail.includes("cat wiki/index.md"));

  const s3 = parseCodexJsonlProgress(
    JSON.stringify({ type: "item.completed", item: { type: "agent_message" } })
  );
  assert.equal(s3?.step, "drafting");

  const s4 = parseCodexJsonlProgress(JSON.stringify({ type: "turn.completed" }));
  assert.equal(s4?.step, "validating");

  assert.equal(parseCodexJsonlProgress("not json at all"), null);
  assert.equal(parseCodexJsonlProgress(""), null);
});

test("C03-10: Windows 啟動腳本 start-wiki-web.bat（含空格與中文路徑）— 正常自檢通過與失敗提示驗證", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows launcher test runs only on Windows");
    return;
  }

  const batPath = path.join(PROJECT_ROOT, "start-wiki-web.bat");
  assert.ok(fs.existsSync(batPath), "start-wiki-web.bat must exist");

  // Failure 1: Missing Node executable
  const missingNodeRes = await runBatCommand(batPath, ["--check-only"], {
    NODE_EXE: "C:\\nonexistent_dir_xyz\\node_missing.exe",
  });
  assert.equal(missingNodeRes.code, 1);
  assert.ok(
    (missingNodeRes.stdout + missingNodeRes.stderr).includes("Node.js not found"),
    `Expected missing Node error, got: ${missingNodeRes.stdout} ${missingNodeRes.stderr}`
  );

  // Failure 2: Port occupied by another non-Wiki server
  const busyPort = await getFreePort();
  const blocker = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("other app");
  });
  await new Promise((r) => blocker.listen(busyPort, "127.0.0.1", r));
  try {
    const portBusyRes = await runBatCommand(batPath, ["--check-only"], {
      PORT: String(busyPort),
    });
    assert.notEqual(portBusyRes.code, 0);
    const combined = portBusyRes.stdout + portBusyRes.stderr;
    assert.ok(
      combined.includes("已被其他程式佔用"),
      `Expected port-occupied error, got: ${combined}`
    );
  } finally {
    await new Promise((r) => blocker.close(r));
  }

  // Success: Launch from real Chinese + space path on a free port, verify /api/health & /, and exit cleanly
  const freePort = await getFreePort();
  const okRes = await runBatCommand(batPath, ["--check-only"], {
    PORT: String(freePort),
  });
  assert.equal(
    okRes.code,
    0,
    `Expected launcher --check-only to exit 0, got ${okRes.code}\nSTDOUT:\n${okRes.stdout}\nSTDERR:\n${okRes.stderr}`
  );
  assert.ok(
    okRes.stdout.includes("啟動檢查通過"),
    `Expected success banner, got: ${okRes.stdout}`
  );
});

// ============================================================================
// PR #3 Review Round 1 Fixes: Major 1, Major 2 & Major 4 Regression Tests
// ============================================================================

async function waitForFileLineCount(filePath, minLines, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const lines = fs
        .readFileSync(filePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length >= minLines) return lines;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

test("C03-11 (Major 1): 雙 7.2s 登入預檢取消 — 收到 cancelled 當下雙 PID 已死、鎖已釋放、原草稿與歷史未動、同項立即可重試", async () => {
  const env = createTempEnv("wiki-c03-m1-preflight-");
  const pidLogPath = path.join(env.root, "preflight-pids.log");
  const fakeCodexPath = path.join(env.root, "fake-codex-7200.mjs");

  // Fake codex CLI that logs its PID and delays 7.2s for both `--version` and `login status`
  fs.writeFileSync(
    fakeCodexPath,
    [
      'import fs from "node:fs";',
      `fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");`,
      "setTimeout(() => {",
      '  if (process.argv.includes("--version")) console.log("codex-cli 0.171.0");',
      '  else console.log("Logged in using ChatGPT");',
      "}, 7200);",
    ].join("\n"),
    "utf8"
  );

  const slowInv = {
    command: process.execPath,
    prefixArgs: [fakeCodexPath],
    display: fakeCodexPath,
  };

  let inboxMode = "slow_preflight";

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    runQueryFn: (v, q, t, opts) =>
      runCodexQuery(v, q, t, {
        ...opts,
        invocationOverride: slowInv,
      }),
    runInboxAnalyzeFn: async (v, item, t, opts) => {
      if (inboxMode === "slow_preflight") {
        return runCodexInboxAnalysis(v, item, t, {
          ...opts,
          invocationOverride: slowInv,
        });
      }
      return {
        vaultRoot: fs.realpathSync(v),
        summary: "立即重試分析成功",
        relatedNotes: [],
        proposals: [],
        analyzedAt: new Date().toISOString(),
        elapsedMs: 42,
      };
    },
  });

  try {
    // --- Part A: Query preflight cancel ---
    {
      let runId = "";
      let cancelRes = null;
      const t0 = Date.now();
      const ssePromise = openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: "雙 7.2 秒預檢取消查詢" },
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              runId = ev.data.runId;
            }
          },
        }
      );

      // Wait until both preflight processes have spawned and logged their PIDs
      const pidLines = await waitForFileLineCount(pidLogPath, 2, 5_000);
      assert.equal(pidLines.length, 2, "Expected 2 preflight PIDs to be spawned");
      const queryPreflightPids = pidLines.map(Number);

      while (!runId) await new Promise((r) => setTimeout(r, 20));
      const cRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      cancelRes = { status: cRes.status, body: await cRes.json() };

      const sse = await ssePromise;
      const elapsed = Date.now() - t0;

      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.body.cancelled, true);

      const terminals = sse.events.filter((e) =>
        ["result", "error", "cancelled"].includes(e.event)
      );
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].event, "cancelled");
      assert.ok(elapsed < 4_500, `Cancel should finish promptly, took ${elapsed}ms`);

      // Immediately at the moment cancelled arrived, BOTH preflight PIDs must already be dead
      for (const pid of queryPreflightPids) {
        assert.equal(isPidAlive(pid), false, `Query preflight PID ${pid} must be dead on cancelled`);
      }
      assert.equal(listQueryHistory(env.dataDir).length, 0);
    }

    // --- Part B: Inbox preflight cancel preserving existing draft + immediate retry ---
    {
      fs.writeFileSync(pidLogPath, "", "utf8");
      const createRes = await fetch(`${srv.baseUrl}/api/inbox`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "既有草稿項目", content: "原始素材內容" }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();

      // Pre-populate an existing draft_ready draft to verify it is NEVER overwritten on cancel
      const existingDraft = {
        vaultRoot: fs.realpathSync(env.vault),
        summary: "原本的草稿摘要（取消時不可覆寫）",
        relatedNotes: [],
        proposals: [],
        analyzedAt: "2026-01-01T00:00:00.000Z",
        elapsedMs: 100,
      };
      saveInboxDraft(created.id, existingDraft, env.dataDir);
      const inboxFilePath = path.join(env.dataDir, "inbox.json");
      const beforeDraftJson = JSON.stringify(existingDraft);

      let runId = "";
      let cancelRes = null;
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              runId = ev.data.runId;
            }
          },
        }
      );

      const pidLines = await waitForFileLineCount(pidLogPath, 2, 5_000);
      assert.equal(pidLines.length, 2, "Expected 2 Inbox preflight PIDs");
      const inboxPreflightPids = pidLines.map(Number);

      while (!runId) await new Promise((r) => setTimeout(r, 20));
      const cRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      cancelRes = { status: cRes.status, body: await cRes.json() };

      const sse = await ssePromise;
      assert.equal(cancelRes.status, 200);
      const terminals = sse.events.filter((e) =>
        ["result", "error", "cancelled"].includes(e.event)
      );
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].event, "cancelled");

      // IMMEDIATELY on receiving cancelled (zero sleep!):
      for (const pid of inboxPreflightPids) {
        assert.equal(isPidAlive(pid), false, `Inbox preflight PID ${pid} must be dead immediately`);
      }
      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready", "Status must restore to draft_ready immediately");
      assert.equal(listNow.items[0].lastError, null);
      assert.equal(JSON.stringify(listNow.items[0].draft), beforeDraftJson, "Existing draft must remain intact");
      assert.ok(fs.existsSync(inboxFilePath));

      // IMMEDIATELY retry the SAME Inbox item — must NOT return 409 CONFLICT!
      inboxMode = "fast_ok";
      const retrySse = await openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {}
      );
      assert.equal(retrySse.statusCode, 200, "Immediate retry must not hit 409 CONFLICT");
      const retryTerms = retrySse.events.filter((e) =>
        ["result", "error", "cancelled"].includes(e.event)
      );
      assert.equal(retryTerms.length, 1);
      assert.equal(retryTerms[0].event, "result");
      assert.equal(retryTerms[0].data.draft.summary, "立即重試分析成功");
    }
  } finally {
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-12 (Major 1): 快照期間取消與 SSE 斷線、abort 後非 CANCELLED 拒絕恢復，以及清理逾時回報 CLEANUP_FAILED", async () => {
  const env = createTempEnv("wiki-c03-m1-snap-");
  // Add multiple wiki files so snapshot scanning iterates multiple steps
  fs.writeFileSync(path.join(env.vault, "wiki", "note-a.md"), "# Note A\n", "utf8");
  fs.writeFileSync(path.join(env.vault, "wiki", "note-b.md"), "# Note B\n", "utf8");

  const fastCodexPath = path.join(env.root, "fast-codex.mjs");
  fs.writeFileSync(
    fastCodexPath,
    [
      'if (process.argv.includes("--version")) console.log("codex-cli 0.171.0");',
      'else if (process.argv.includes("login")) console.log("Logged in using ChatGPT");',
      'else setTimeout(() => process.exit(0), 50);',
    ].join("\n"),
    "utf8"
  );
  const fastInv = {
    command: process.execPath,
    prefixArgs: [fastCodexPath],
    display: fastCodexPath,
  };

  let mode = "snapshot_cancel";
  let capturedSnapshotDir = "";
  let releaseSnapshotPause = null;

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    cleanupWatchdogMs: 350,
    runQueryFn: async (_v, _q, _t, opts) => {
      if (mode === "query_non_cancel_err") {
        await new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("Simulated EPIPE after abort");
      }
      if (mode === "query_cleanup_hang") {
        // Deliberately ignore abort and hang past cleanupWatchdogMs
        await new Promise((r) => setTimeout(r, 2_000));
        return makeSampleQueryResult("should never emit");
      }
      return makeSampleQueryResult("ok");
    },
    runInboxAnalyzeFn: async (v, item, t, opts) => {
      if (mode === "snapshot_cancel" || mode === "snapshot_disconnect") {
        return runCodexInboxAnalysis(v, item, t, {
          ...opts,
          invocationOverride: fastInv,
          onSnapshotFileCopied: async (_rel, snapDir) => {
            if (!capturedSnapshotDir) {
              capturedSnapshotDir = snapDir;
              await new Promise((resolve) => {
                releaseSnapshotPause = resolve;
                opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          },
        });
      }
      if (mode === "inbox_non_cancel_err") {
        await new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("Simulated non-CANCELLED error after abort");
      }
      return {
        vaultRoot: fs.realpathSync(v),
        summary: "快照取消後重試成功",
        relatedNotes: [],
        proposals: [],
        analyzedAt: new Date().toISOString(),
        elapsedMs: 30,
      };
    },
  });

  try {
    const createRes = await fetch(`${srv.baseUrl}/api/inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "快照測試", content: "內容" }),
    });
    const created = await createRes.json();
    const origDraft = {
      vaultRoot: fs.realpathSync(env.vault),
      summary: "既有草稿不可損壞",
      relatedNotes: [],
      proposals: [],
      analyzedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 10,
    };
    saveInboxDraft(created.id, origDraft, env.dataDir);

    // --- Subcase A: Cancel during snapshot scanning ---
    {
      mode = "snapshot_cancel";
      capturedSnapshotDir = "";
      let runId = "";
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
          },
        }
      );

      while (!capturedSnapshotDir || !runId) await new Promise((r) => setTimeout(r, 20));
      assert.equal(fs.existsSync(capturedSnapshotDir), true, "Temp snapshot dir should exist mid-scan");

      const cRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      assert.equal(cRes.status, 200);
      const sse = await ssePromise;

      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1);
      assert.equal(terms[0].event, "cancelled");
      assert.equal(fs.existsSync(capturedSnapshotDir), false, "Temp snapshot dir MUST be deleted on cancel");

      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready");
      assert.equal(listNow.items[0].draft.summary, "既有草稿不可損壞");
    }

    // --- Subcase B: SSE disconnect during snapshot scanning ---
    {
      mode = "snapshot_disconnect";
      capturedSnapshotDir = "";
      let activeReq = null;
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          expectSocketAbort: true,
          onEvent: (_ev, req) => {
            activeReq = req;
          },
        }
      );

      while (!capturedSnapshotDir || !activeReq) await new Promise((r) => setTimeout(r, 20));
      activeReq.destroy();
      await ssePromise;

      // Wait briefly for server disconnect handler & snapshot cleanup to settle
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && fs.existsSync(capturedSnapshotDir)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(fs.existsSync(capturedSnapshotDir), false, "Temp snapshot dir MUST be deleted on SSE disconnect");
      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready");
      assert.equal(listNow.items[0].draft.summary, "既有草稿不可損壞");
    }

    // --- Subcase C: Non-CANCELLED error thrown after abort restores cleanly (Inbox + Query) ---
    {
      mode = "inbox_non_cancel_err";
      const sse = await openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              void fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(ev.data.runId)}/cancel`, {
                method: "POST",
              });
            }
          },
        }
      );
      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1);
      assert.equal(terms[0].event, "cancelled");
      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready");
      assert.equal(listNow.items[0].lastError, null);
      assert.equal(listNow.items[0].draft.summary, "既有草稿不可損壞");

      mode = "query_non_cancel_err";
      const qSse = await openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: "abort 後拋一般錯誤" },
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              void fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(ev.data.runId)}/cancel`, {
                method: "POST",
              });
            }
          },
        }
      );
      const qTerms = qSse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(qTerms.length, 1);
      assert.equal(qTerms[0].event, "cancelled");
      assert.equal(listQueryHistory(env.dataDir).length, 0);
    }

    // --- Subcase D: Cleanup watchdog timeout reports explicit CLEANUP_FAILED (NOT cancelled) ---
    {
      mode = "query_cleanup_hang";
      const qSse = await openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: "清理逾時不可冒充 cancelled" },
        {
          onEvent: (ev) => {
            if (ev.event === "started") {
              void fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(ev.data.runId)}/cancel`, {
                method: "POST",
              });
            }
          },
        }
      );
      const qTerms = qSse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(qTerms.length, 1, "Must still emit exactly one terminal event");
      assert.equal(qTerms[0].event, "error", "Cleanup timeout must emit error, NEVER fake cancelled");
      assert.equal(qTerms[0].data.code, "CLEANUP_FAILED");
      assert.equal(listQueryHistory(env.dataDir).length, 0);
    }
  } finally {
    if (releaseSnapshotPause) releaseSnapshotPause();
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-13 (Major 2): Windows 多層行程樹清理 — 父先 close 不得提前結案；cancel/timeout/斷線皆清光後代；清理非零／逾時回報 CLEANUP_FAILED", async () => {
  const env = createTempEnv("wiki-c03-m2-tree-");
  const parentScriptPath = path.join(env.root, "parent-spawns-grandchild.mjs");

  // Two-level process tree fixture: parent spawns grandchild sleeper, reports both PIDs via JSONL
  fs.writeFileSync(
    parentScriptPath,
    [
      'import { spawn } from "node:child_process";',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {',
      '  stdio: "ignore",',
      "  windowsHide: true,",
      "});",
      'process.stdout.write(JSON.stringify({',
      '  type: "item.started",',
      '  item: { type: "command_execution", command: `TREE:${process.pid}:${gc.pid}` },',
      '}) + "\\n");',
      "setInterval(() => {}, 1000);",
    ].join("\n"),
    "utf8"
  );

  const treeInv = {
    command: process.execPath,
    prefixArgs: [parentScriptPath],
    display: parentScriptPath,
  };

  function killPidSyncBestEffort(pid) {
    if (!pid || !isPidAlive(pid)) return;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // ignore
    }
  }

  // --- Case A: Parent closes FIRST while delayed tree cleanup is still running ---
  {
    const pids = { parent: 0, grandchild: 0 };
    let parentClosedBeforeCleanupFinished = false;
    let cleanupFinishedAt = 0;

    const srv = await startAppServer({
      loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
      getDataDirFn: () => env.dataDir,
      runQueryFn: async (_v, _q, timeoutMs, opts) => {
        const res = await runCodexExecProcess({
          inv: treeInv,
          args: [parentScriptPath],
          prompt: "tree",
          timeoutMs,
          signal: opts?.signal,
          onProgress: (p) => {
            const m = /TREE:(\d+):(\d+)/.exec(p.detail);
            if (m) {
              pids.parent = Number(m[1]);
              pids.grandchild = Number(m[2]);
            }
            opts?.onProgress?.(p);
          },
          terminateFn: async (child) => {
            // Force direct child (parent) to exit & emit `close` FIRST while grandchild stays alive!
            try {
              process.kill(child.pid, "SIGKILL");
            } catch {
              // ignore
            }
            await waitForPidDead(child.pid, 2_000);
            parentClosedBeforeCleanupFinished = !isPidAlive(child.pid) && isPidAlive(pids.grandchild);
            // Delay cleanup for 350ms to verify runner waits for stopPromise instead of settling on parent close
            await new Promise((r) => setTimeout(r, 350));
            // Now kill the grandchild tree cleanly
            if (pids.grandchild && isPidAlive(pids.grandchild)) {
              await terminateChildProcess({ pid: pids.grandchild, exitCode: null, killed: false, kill() {} }, 3_000);
            }
            cleanupFinishedAt = Date.now();
            return { ok: true, timedOut: false, exitCode: 0 };
          },
        });
        if (res.cleanupFailed) throw new CodexRunnerError("CLEANUP_FAILED", res.cleanupError ?? "cleanup failed");
        if (res.cancelled || opts?.signal?.aborted) throw new CodexRunnerError("CANCELLED", "已取消");
        throw new CodexRunnerError("CODEX_ERROR", "unexpected");
      },
    });

    try {
      let runId = "";
      let cancelTriggered = false;
      const sse = await openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: "父先退出延遲清理測試" },
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
            if (ev.event === "progress" && pids.grandchild > 0 && runId && !cancelTriggered) {
              cancelTriggered = true;
              void fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
                method: "POST",
              });
            }
          },
        }
      );

      assert.ok(pids.parent > 0 && pids.grandchild > 0, "Expected 2-level PIDs");
      assert.equal(
        parentClosedBeforeCleanupFinished,
        true,
        "Fixture must verify parent exited while grandchild was still alive"
      );
      assert.ok(cleanupFinishedAt > 0, "SSE must not finish before delayed tree cleanup resolved");
      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1);
      assert.equal(terms[0].event, "cancelled");
      assert.equal(isPidAlive(pids.parent), false, "Parent PID must be dead");
      assert.equal(isPidAlive(pids.grandchild), false, "Grandchild PID must be dead when cancelled arrives");
      assert.equal(listQueryHistory(env.dataDir).length, 0);
    } finally {
      killPidSyncBestEffort(pids.grandchild);
      killPidSyncBestEffort(pids.parent);
      await srv.close();
    }
  }

  // --- Case B: Real Windows taskkill /T /F kills BOTH parent & grandchild on Timeout AND SSE Disconnect ---
  for (const scenario of ["timeout", "disconnect"]) {
    const pids = { parent: 0, grandchild: 0 };
    let activeReq = null;
    let disconnected = false;

    const srv = await startAppServer({
      loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
      getDataDirFn: () => env.dataDir,
      runQueryFn: async (_v, _q, timeoutMs, opts) => {
        const res = await runCodexExecProcess({
          inv: treeInv,
          args: [parentScriptPath],
          prompt: "tree",
          timeoutMs,
          signal: opts?.signal,
          onProgress: (p) => {
            const m = /TREE:(\d+):(\d+)/.exec(p.detail);
            if (m) {
              pids.parent = Number(m[1]);
              pids.grandchild = Number(m[2]);
            }
            opts?.onProgress?.(p);
          },
        });
        if (res.cleanupFailed) throw new CodexRunnerError("CLEANUP_FAILED", res.cleanupError ?? "cleanup failed");
        if (res.cancelled || opts?.signal?.aborted) throw new CodexRunnerError("CANCELLED", "已取消");
        if (res.timedOut) throw new CodexRunnerError("TIMEOUT", "逾時");
        throw new CodexRunnerError("CODEX_ERROR", "unexpected");
      },
    });

    try {
      const sse = await openSsePost(
        srv.baseUrl,
        "/api/query",
        {
          question: `兩層行程樹-${scenario}`,
          ...(scenario === "timeout" ? { timeoutMs: 1_000 } : {}),
        },
        {
          expectSocketAbort: scenario === "disconnect",
          onEvent: (ev, req) => {
            activeReq = req;
            if (
              scenario === "disconnect" &&
              ev.event === "progress" &&
              pids.grandchild > 0 &&
              !disconnected
            ) {
              disconnected = true;
              activeReq.destroy();
            }
          },
        }
      );

      assert.ok(pids.parent > 0 && pids.grandchild > 0);
      assert.equal(await waitForPidDead(pids.parent, 4_000), true, `${scenario}: parent must exit`);
      assert.equal(
        await waitForPidDead(pids.grandchild, 4_000),
        true,
        `${scenario}: grandchild must exit`
      );
      if (scenario === "timeout") {
        const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
        assert.equal(terms.length, 1);
        assert.equal(terms[0].event, "error");
        assert.equal(terms[0].data.code, "TIMEOUT");
      }
      assert.equal(listQueryHistory(env.dataDir).length, 0);
    } finally {
      killPidSyncBestEffort(pids.grandchild);
      killPidSyncBestEffort(pids.parent);
      await srv.close();
    }
  }

  // --- Case C: taskkill non-zero AND cleanup timeout report explicit bounded CLEANUP_FAILED ---
  for (const failureMode of ["nonzero", "cleanup_timeout"]) {
    const pids = { parent: 0, grandchild: 0 };
    const srv = await startAppServer({
      loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
      getDataDirFn: () => env.dataDir,
      runQueryFn: async (_v, _q, timeoutMs, opts) => {
        const res = await runCodexExecProcess({
          inv: treeInv,
          args: [parentScriptPath],
          prompt: "tree",
          timeoutMs,
          signal: opts?.signal,
          onProgress: (p) => {
            const m = /TREE:(\d+):(\d+)/.exec(p.detail);
            if (m) {
              pids.parent = Number(m[1]);
              pids.grandchild = Number(m[2]);
            }
            opts?.onProgress?.(p);
          },
          terminateFn: async () =>
            failureMode === "nonzero"
              ? {
                  ok: false,
                  timedOut: false,
                  exitCode: 128,
                  message: "taskkill 終止行程樹回傳非零結束碼（128），無法確認所有後代行程已結束。",
                }
              : {
                  ok: false,
                  timedOut: true,
                  exitCode: null,
                  message: "終止行程樹逾時，無法確認所有後代行程均已結束。",
                },
        });
        if (res.cleanupFailed) {
          throw new CodexRunnerError("CLEANUP_FAILED", res.cleanupError ?? "清理失敗");
        }
        if (res.cancelled || opts?.signal?.aborted) {
          throw new CodexRunnerError("CANCELLED", "已取消");
        }
        throw new CodexRunnerError("CODEX_ERROR", "unexpected");
      },
    });

    try {
      let runId = "";
      let cancelTriggered = false;
      const sse = await openSsePost(
        srv.baseUrl,
        "/api/query",
        { question: `清理失敗-${failureMode}` },
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
            if (ev.event === "progress" && pids.grandchild > 0 && runId && !cancelTriggered) {
              cancelTriggered = true;
              void fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
                method: "POST",
              });
            }
          },
        }
      );

      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1, "Must emit single terminal event");
      assert.equal(
        terms[0].event,
        "error",
        `${failureMode} must emit error(CLEANUP_FAILED), NOT fake cancelled`
      );
      assert.equal(terms[0].data.code, "CLEANUP_FAILED");
      assert.ok(String(terms[0].data.message).includes("無法確認"));
      assert.equal(listQueryHistory(env.dataDir).length, 0);
    } finally {
      // Clean up the test fixture PIDs after verifying CLEANUP_FAILED reporting
      if (pids.parent) {
        await terminateChildProcess({ pid: pids.parent, exitCode: null, killed: false, kill() {} }, 3_000);
      }
      if (pids.grandchild && isPidAlive(pids.grandchild)) {
        await terminateChildProcess({ pid: pids.grandchild, exitCode: null, killed: false, kill() {} }, 3_000);
      }
      await srv.close();
    }
  }

  removeDirSafe(env.root);
});

test("C03-14 (Major 4): Windows 啟動器埠識別與重入 — 偽裝 /api/config 須拒開；既有 Wiki 一般與 --check-only 重入均回 0、保留原 PID 且無 0xC0000409", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows launcher test runs only on Windows");
    return;
  }

  const batPath = path.join(PROJECT_ROOT, "start-wiki-web.bat");
  assert.ok(fs.existsSync(batPath), "start-wiki-web.bat must exist");

  // --- Subcase A: External server spoofing IDENTICAL /api/config fields ---
  const spoofPort = await getFreePort();
  const spoofServer = http.createServer((req, res) => {
    if (req.url === "/api/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ vaultPath: "C:\\fake\\vault", codexTimeoutMs: 180_000 }));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not wiki");
  });
  await new Promise((r) => spoofServer.listen(spoofPort, "127.0.0.1", r));

  try {
    const spoofRes = await runBatCommand(batPath, ["--no-open"], {
      PORT: String(spoofPort),
    });
    assert.notEqual(
      spoofRes.code,
      0,
      `Spoofed /api/config server MUST exit non-zero, got 0.\nSTDOUT:\n${spoofRes.stdout}`
    );
    const out = spoofRes.stdout + spoofRes.stderr;
    assert.ok(
      out.includes("已被其他程式佔用"),
      `Expected port-occupied message for spoofed server, got: ${out}`
    );
  } finally {
    await new Promise((r) => spoofServer.close(r));
  }

  // --- Subcase B: Genuine existing Wiki server — normal re-entry + repeated --check-only re-entry ---
  const livePort = await getFreePort();
  const serverEntry = path.join(PROJECT_ROOT, "dist", "server", "index.js");
  const serverChild = spawn(process.execPath, [serverEntry], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PORT: String(livePort) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  try {
    // Wait for genuine server /api/meta to respond
    let origPid = 0;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${livePort}/api/meta`, {
          headers: { Connection: "close" },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.app === "llm-wiki-local-web" && data.pid) {
            origPid = data.pid;
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(origPid, serverChild.pid, "Genuine server must report its own PID in /api/meta");

    // 1) Normal re-entry (--no-open) must exit 0, keep original PID, and not spawn a 2nd server
    const normalReentry = await runBatCommand(batPath, ["--no-open"], {
      PORT: String(livePort),
    });
    assert.equal(
      normalReentry.code,
      0,
      `Normal re-entry failed with code ${normalReentry.code}\nSTDOUT:\n${normalReentry.stdout}\nSTDERR:\n${normalReentry.stderr}`
    );
    assert.ok(normalReentry.stdout.includes(`PID ${origPid}`));
    assert.equal(isPidAlive(origPid), true, "Original Wiki PID must remain alive");

    // 2) Repeated --check-only re-entry (2 consecutive runs) must BOTH exit 0 (NO 0xC0000409!) and preserve origPid
    for (let i = 1; i <= 2; i++) {
      const checkReentry = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(livePort),
      });
      assert.equal(
        checkReentry.code,
        0,
        `--check-only re-entry #${i} exited with ${checkReentry.code} (expected 0, no 0xC0000409)\nSTDOUT:\n${checkReentry.stdout}\nSTDERR:\n${checkReentry.stderr}`
      );
      assert.ok(checkReentry.stdout.includes("啟動檢查通過"));
      assert.equal(isPidAlive(origPid), true, `Original PID must remain alive after --check-only #${i}`);

      const metaAfter = await (
        await fetch(`http://127.0.0.1:${livePort}/api/meta`, { headers: { Connection: "close" } })
      ).json();
      assert.equal(metaAfter.pid, origPid, "Port must still be served by the exact same PID");
    }
  } finally {
    await terminateChildProcess(serverChild, 3_000);
  }
});

// ============================================================================
// PR #3 Review Round 2 Merge Conditions:
//   Condition 1: Strict cancel cleanup error propagation (CLEANUP_FAILED)
//   Condition 2: Bounded Windows cold-start --check-only shutdown & verification
// ============================================================================

function isTcpPortOpen(targetPort, timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: targetPort });
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(open);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

test("C03-15 (Condition 1): 取消清理故障注入（掃描中 rmSync EPERM、快照完成後 cleanup EPERM、Inbox 回寫 rename EPERM）與正常控制組", async () => {
  const env = createTempEnv("wiki-c03-cond1-");
  fs.writeFileSync(path.join(env.vault, "wiki", "extra.md"), "# Extra\n", "utf8");

  // Pre-seed 1 query history record to verify queries.json bytes stay untouched across all cases
  appendQueryHistory(
    {
      id: "run_seed_keep",
      vaultRoot: fs.realpathSync(env.vault),
      result: makeSampleQueryResult("既有歷史不可更動"),
    },
    env.dataDir
  );
  const queriesPath = path.join(env.dataDir, "queries.json");
  const initialQueriesBytes = fs.readFileSync(queriesPath);

  const fastCodexPath = path.join(env.root, "fast-codex.mjs");
  fs.writeFileSync(
    fastCodexPath,
    [
      'if (process.argv.includes("--version")) console.log("codex-cli 0.171.0");',
      'else if (process.argv.includes("login")) console.log("Logged in using ChatGPT");',
      "else setInterval(() => {}, 1000);",
    ].join("\n"),
    "utf8"
  );
  const fastInv = {
    command: process.execPath,
    prefixArgs: [fastCodexPath],
    display: fastCodexPath,
  };

  let scenario = "scan_eperm";
  let injectRestoreRenameEperm = false;
  let capturedSnapDir = "";
  const leftoverSnapDirs = [];

  const srv = await startAppServer({
    loadConfigFn: () => ({ vaultPath: env.vault, codexTimeoutMs: 30_000 }),
    getDataDirFn: () => env.dataDir,
    cancelRestoreRenameFn: (oldPath, newPath) => {
      if (injectRestoreRenameEperm) {
        const err = new Error("EPERM: operation not permitted, rename inbox.json");
        err.code = "EPERM";
        throw err;
      }
      fs.renameSync(oldPath, newPath);
    },
    runInboxAnalyzeFn: async (v, item, t, opts) => {
      if (scenario === "retry_ok") {
        return {
          vaultRoot: fs.realpathSync(v),
          summary: "故障移除後重試成功",
          relatedNotes: [],
          proposals: [],
          analyzedAt: new Date().toISOString(),
          elapsedMs: 25,
        };
      }
      if (scenario === "inbox_rename_eperm") {
        // Wait for abort after Inbox is already persisted as `analyzing`
        await new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new CodexRunnerError("CANCELLED", "Inbox 分析已取消。");
      }

      return runCodexInboxAnalysis(v, item, t, {
        ...opts,
        invocationOverride: fastInv,
        onSnapshotFileCopied:
          scenario === "scan_eperm" || scenario === "control_ok"
            ? async (_rel, snapDir) => {
                if (!capturedSnapDir) {
                  capturedSnapDir = snapDir;
                  await new Promise((resolve) => {
                    opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
                  });
                }
              }
            : undefined,
        onSnapshotReady:
          scenario === "post_snapshot_eperm"
            ? async (snap) => {
                capturedSnapDir = snap.snapshotDir;
                await new Promise((resolve) => {
                  opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
                });
              }
            : undefined,
        snapshotRmSyncFn:
          scenario === "scan_eperm" || scenario === "post_snapshot_eperm"
            ? (targetPath) => {
                leftoverSnapDirs.push(targetPath);
                const err = new Error(`EPERM: operation not permitted, rmSync ${targetPath}`);
                err.code = "EPERM";
                throw err;
              }
            : undefined,
      });
    },
  });

  try {
    // Create Inbox item & pre-seed an existing draft_ready draft
    const createRes = await fetch(`${srv.baseUrl}/api/inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "清理故障注入測試", content: "原始素材內容" }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();

    const origDraft = {
      vaultRoot: fs.realpathSync(env.vault),
      summary: "既有草稿內容（取消或清理失敗均不可覆寫）",
      relatedNotes: [],
      proposals: [],
      analyzedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 50,
    };
    saveInboxDraft(created.id, origDraft, env.dataDir);
    const origDraftJson = JSON.stringify(origDraft);

    // Helper to assert immediate retry succeeds after removing faults
    const assertRetrySucceeds = async (label) => {
      scenario = "retry_ok";
      injectRestoreRenameEperm = false;
      const retrySse = await openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {}
      );
      assert.equal(retrySse.statusCode, 200, `${label}: retry must not hit 409 lock`);
      const terms = retrySse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1);
      assert.equal(terms[0].event, "result");
      assert.equal(terms[0].data.draft.summary, "故障移除後重試成功");
      // Reset back to origDraft for next subcase
      saveInboxDraft(created.id, origDraft, env.dataDir);
    };

    // --- Fault 1: Cancel during snapshot scan, rmSync throws EPERM ---
    {
      scenario = "scan_eperm";
      capturedSnapDir = "";
      let runId = "";
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
          },
        }
      );

      while (!capturedSnapDir || !runId) await new Promise((r) => setTimeout(r, 20));
      const cancelRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      assert.equal(cancelRes.status, 200);
      const sse = await ssePromise;

      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1, "Fault 1: must emit exactly 1 terminal event");
      assert.equal(terms[0].event, "error", "Fault 1: must NOT emit cancelled");
      assert.equal(terms[0].data.code, "CLEANUP_FAILED");
      assert.ok(String(terms[0].data.message).includes("暫存快照"));
      assert.equal(fs.existsSync(capturedSnapDir), true, "Fault 1: injected EPERM leaves snapshot dir");

      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready");
      assert.equal(JSON.stringify(listNow.items[0].draft), origDraftJson);
      assert.deepEqual(fs.readFileSync(queriesPath), initialQueriesBytes);

      // Clean up injected leftover dir & verify lock released via immediate retry
      removeDirSafe(capturedSnapDir);
      await assertRetrySucceeds("Fault 1");
    }

    // --- Fault 2: Cancel AFTER snapshot built, final cleanup() throws EPERM ---
    {
      scenario = "post_snapshot_eperm";
      capturedSnapDir = "";
      let runId = "";
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
          },
        }
      );

      while (!capturedSnapDir || !runId) await new Promise((r) => setTimeout(r, 20));
      const cancelRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      assert.equal(cancelRes.status, 200);
      const sse = await ssePromise;

      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1, "Fault 2: must emit exactly 1 terminal event");
      assert.equal(terms[0].event, "error", "Fault 2: must NOT emit cancelled");
      assert.equal(terms[0].data.code, "CLEANUP_FAILED");
      assert.ok(String(terms[0].data.message).includes("暫存快照"));
      assert.equal(fs.existsSync(capturedSnapDir), true);

      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready");
      assert.equal(JSON.stringify(listNow.items[0].draft), origDraftJson);
      assert.deepEqual(fs.readFileSync(queriesPath), initialQueriesBytes);

      removeDirSafe(capturedSnapDir);
      await assertRetrySucceeds("Fault 2");
    }

    // --- Fault 3: Inbox entered analyzing, cancel status-restore atomic rename throws EPERM ---
    {
      scenario = "inbox_rename_eperm";
      injectRestoreRenameEperm = true;
      let runId = "";
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
          },
        }
      );

      // Wait until inbox.json actually reflects `analyzing`
      while (!runId) await new Promise((r) => setTimeout(r, 20));
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const cur = (await (await fetch(`${srv.baseUrl}/api/inbox`)).json()).items[0];
        if (cur.status === "analyzing") break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const cancelRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      assert.equal(cancelRes.status, 200);
      const sse = await ssePromise;

      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1, "Fault 3: must emit exactly 1 terminal event");
      assert.equal(terms[0].event, "error", "Fault 3: must NOT emit cancelled");
      assert.equal(terms[0].data.code, "CLEANUP_FAILED");
      assert.ok(
        String(terms[0].data.message).includes("狀態未恢復"),
        `Fault 3 message must explicitly state status not restored, got: ${terms[0].data.message}`
      );

      // Inbox remained `analyzing` due to rename EPERM, draft & queries.json untouched, no .tmp leftover
      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "analyzing");
      assert.equal(JSON.stringify(listNow.items[0].draft), origDraftJson);
      assert.deepEqual(fs.readFileSync(queriesPath), initialQueriesBytes);
      const tmpFiles = fs.readdirSync(env.dataDir).filter((f) => f.endsWith(".tmp"));
      assert.equal(tmpFiles.length, 0, "Atomic replace failure must clean up .tmp file");

      // In-process lock MUST already be released: removing fault & retrying recovers cleanly!
      await assertRetrySucceeds("Fault 3");
    }

    // --- Control Group (No Faults): normal cancel emits cancelled ONLY after snapshot deleted & Inbox restored ---
    {
      scenario = "control_ok";
      injectRestoreRenameEperm = false;
      capturedSnapDir = "";
      let runId = "";
      const ssePromise = openSsePost(
        srv.baseUrl,
        `/api/inbox/${encodeURIComponent(created.id)}/analyze`,
        {},
        {
          onEvent: (ev) => {
            if (ev.event === "started") runId = ev.data.runId;
          },
        }
      );

      while (!capturedSnapDir || !runId) await new Promise((r) => setTimeout(r, 20));
      assert.equal(fs.existsSync(capturedSnapDir), true);

      const cancelRes = await fetch(`${srv.baseUrl}/api/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });
      assert.equal(cancelRes.status, 200);
      const sse = await ssePromise;

      const terms = sse.events.filter((e) => ["result", "error", "cancelled"].includes(e.event));
      assert.equal(terms.length, 1);
      assert.equal(terms[0].event, "cancelled");
      // IMMEDIATELY at cancelled: snapshot deleted, Inbox restored, queries.json intact, immediate retry works
      assert.equal(fs.existsSync(capturedSnapDir), false, "Control: snapshot must be deleted on cancelled");
      const listNow = await (await fetch(`${srv.baseUrl}/api/inbox`)).json();
      assert.equal(listNow.items[0].status, "draft_ready");
      assert.equal(listNow.items[0].lastError, null);
      assert.equal(JSON.stringify(listNow.items[0].draft), origDraftJson);
      assert.deepEqual(fs.readFileSync(queriesPath), initialQueriesBytes);

      await assertRetrySucceeds("Control Group");
    }
  } finally {
    for (const dir of leftoverSnapDirs) removeDirSafe(dir);
    await srv.close();
    removeDirSafe(env.root);
  }
});

test("C03-16 (Condition 2): Windows 冷啟動 --check-only 有界清理與故障注入（正常冷啟動、taskkill 非零／逾時、無法確認釋放非零、啟動失敗／逾時）", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows launcher test runs only on Windows");
    return;
  }

  const batPath = path.join(PROJECT_ROOT, "start-wiki-web.bat");
  assert.ok(fs.existsSync(batPath), "start-wiki-web.bat must exist");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-c03-cond2-"));
  const fakeTaskkillNonZero = path.join(tempRoot, "fake-taskkill-nonzero.mjs");
  const fakeTaskkillHang = path.join(tempRoot, "fake-taskkill-hang.mjs");
  const crashServerScript = path.join(tempRoot, "crash-server.mjs");
  const hangServerScript = path.join(tempRoot, "hang-server.mjs");
  const spawnedPidsToClean = [];

  fs.writeFileSync(
    fakeTaskkillNonZero,
    'console.error("ERROR: Access is denied."); process.exit(5);\n',
    "utf8"
  );
  fs.writeFileSync(
    fakeTaskkillHang,
    "setInterval(() => {}, 1000);\n",
    "utf8"
  );
  fs.writeFileSync(
    crashServerScript,
    'console.error("simulated startup crash"); process.exit(7);\n',
    "utf8"
  );
  fs.writeFileSync(
    hangServerScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(path.join(tempRoot, "hang-pid.txt"))}, String(process.pid)); setInterval(() => {}, 1000);\n`,
    "utf8"
  );

  try {
    // --- Subcase A: Normal cold-start --check-only stops spawned PID & releases port BEFORE printing pass ---
    {
      const freePort = await getFreePort();
      const res = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort),
      });
      assert.equal(
        res.code,
        0,
        `Normal cold-start --check-only failed (${res.code})\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
      );
      const pidMatch = /本輪 PID (\d+) 已退出且連接埠 (\d+) 已釋放/.exec(res.stdout);
      assert.ok(pidMatch, `Expected verified PID/port release message, got:\n${res.stdout}`);
      const spawnedPid = Number(pidMatch[1]);
      assert.equal(Number(pidMatch[2]), freePort);
      assert.equal(isPidAlive(spawnedPid), false, `Spawned PID ${spawnedPid} must be exited`);
      assert.equal(await isTcpPortOpen(freePort), false, `Port ${freePort} must be released`);
    }

    // --- Subcase B: taskkill non-zero (exit 5) -> bounded fallback kills spawned PID & releases port ---
    {
      const freePort = await getFreePort();
      const t0 = Date.now();
      const res = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort),
        WIKI_LAUNCHER_TASKKILL_SCRIPT: fakeTaskkillNonZero,
      });
      const elapsed = Date.now() - t0;
      assert.equal(
        res.code,
        0,
        `taskkill non-zero fallback should succeed cleanly, got ${res.code}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
      );
      assert.ok(elapsed < 15_000, `Expected bounded exit, took ${elapsed}ms`);
      assert.ok(res.stdout.includes("備援清理終止本輪 PID"));
      assert.ok(res.stdout.includes("啟動檢查通過"));
      assert.equal(await isTcpPortOpen(freePort), false, "Port must be released after fallback");
    }

    // --- Subcase C: taskkill non-zero AND unable to confirm PID exit/port release -> bounded non-zero ---
    {
      const freePort = await getFreePort();
      const t0 = Date.now();
      const res = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort),
        WIKI_LAUNCHER_TASKKILL_SCRIPT: fakeTaskkillNonZero,
        WIKI_LAUNCHER_DISABLE_FALLBACK_KILL: "1",
        WIKI_LAUNCHER_VERIFY_TIMEOUT_MS: "700",
      });
      const elapsed = Date.now() - t0;
      assert.notEqual(res.code, 0, "Must exit non-zero when PID/port cleanup cannot be confirmed");
      assert.ok(elapsed < 12_000, `Must exit boundedly, took ${elapsed}ms`);
      assert.equal(
        res.stdout.includes("啟動檢查通過"),
        false,
        "Must NEVER print 啟動檢查通過 when cleanup failed"
      );
      const combined = res.stdout + res.stderr;
      assert.ok(combined.includes("taskkill 回傳非零結束碼 5"), `Got: ${combined}`);
      const m = /本輪啟動的伺服器 PID (\d+) 仍在執行/.exec(combined);
      assert.ok(m, `Expected unverified PID error, got: ${combined}`);
      assert.ok(combined.includes(`連接埠 ${freePort} 仍未釋放`));
      spawnedPidsToClean.push(Number(m[1]));
    }

    // --- Subcase D: taskkill timeout -> bounded abort + fallback (pass) AND unconfirmed (non-zero) ---
    {
      const freePort1 = await getFreePort();
      const t0 = Date.now();
      const okRes = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort1),
        WIKI_LAUNCHER_TASKKILL_SCRIPT: fakeTaskkillHang,
        WIKI_LAUNCHER_TASKKILL_TIMEOUT_MS: "600",
      });
      const elapsed1 = Date.now() - t0;
      assert.equal(
        okRes.code,
        0,
        `taskkill timeout with fallback should exit 0, got ${okRes.code}\nSTDOUT:\n${okRes.stdout}\nSTDERR:\n${okRes.stderr}`
      );
      assert.ok(elapsed1 < 15_000, `Expected bounded exit, took ${elapsed1}ms`);
      assert.ok(okRes.stdout.includes("taskkill 逾時"));
      assert.ok(okRes.stdout.includes("啟動檢查通過"));
      assert.equal(await isTcpPortOpen(freePort1), false);

      const freePort2 = await getFreePort();
      const t1 = Date.now();
      const failRes = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort2),
        WIKI_LAUNCHER_TASKKILL_SCRIPT: fakeTaskkillHang,
        WIKI_LAUNCHER_TASKKILL_TIMEOUT_MS: "600",
        WIKI_LAUNCHER_VERIFY_TIMEOUT_MS: "600",
        WIKI_LAUNCHER_DISABLE_FALLBACK_KILL: "1",
      });
      const elapsed2 = Date.now() - t1;
      assert.notEqual(failRes.code, 0);
      assert.ok(elapsed2 < 12_000, `Expected bounded exit, took ${elapsed2}ms`);
      const combined = failRes.stdout + failRes.stderr;
      assert.ok(combined.includes("taskkill 逾時"), `Got: ${combined}`);
      const m = /本輪啟動的伺服器 PID (\d+) 仍在執行/.exec(combined);
      assert.ok(m, `Expected PID error, got: ${combined}`);
      spawnedPidsToClean.push(Number(m[1]));
    }

    // --- Subcase E: Startup failure (early crash) AND Startup timeout ---
    {
      const freePort1 = await getFreePort();
      const crashRes = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort1),
        WIKI_LAUNCHER_SERVER_ENTRY: crashServerScript,
      });
      assert.notEqual(crashRes.code, 0);
      assert.ok((crashRes.stdout + crashRes.stderr).includes("結束碼 7"));
      assert.equal(await isTcpPortOpen(freePort1), false);

      const freePort2 = await getFreePort();
      const t0 = Date.now();
      const timeoutRes = await runBatCommand(batPath, ["--check-only"], {
        PORT: String(freePort2),
        WIKI_LAUNCHER_SERVER_ENTRY: hangServerScript,
        WIKI_LAUNCHER_STARTUP_TIMEOUT_MS: "1000",
      });
      const elapsed = Date.now() - t0;
      assert.notEqual(timeoutRes.code, 0);
      assert.ok(elapsed < 10_000, `Startup timeout must finish boundedly, took ${elapsed}ms`);
      assert.ok((timeoutRes.stdout + timeoutRes.stderr).includes("伺服器啟動逾時"));
      const hangPidPath = path.join(tempRoot, "hang-pid.txt");
      if (fs.existsSync(hangPidPath)) {
        const hangPid = Number(fs.readFileSync(hangPidPath, "utf8").trim());
        assert.equal(isPidAlive(hangPid), false, "Hung startup child PID must be cleaned up");
      }
    }
  } finally {
    for (const pid of spawnedPidsToClean) {
      if (pid && isPidAlive(pid)) {
        await terminateChildProcess({ pid, exitCode: null, killed: false, kill() {} }, 3_000);
      }
    }
    removeDirSafe(tempRoot);
  }
});
