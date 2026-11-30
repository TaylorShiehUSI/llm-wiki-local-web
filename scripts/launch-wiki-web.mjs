import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CANONICAL_PROJECT_ROOT = (() => {
  try {
    return fs.realpathSync(PROJECT_ROOT);
  } catch {
    return PROJECT_ROOT;
  }
})();
const APP_IDENTITY = "llm-wiki-local-web";

const args = process.argv.slice(2);
const checkOnly = args.includes("--check-only");
const rebuild = args.includes("--rebuild");
const noOpen =
  args.includes("--no-open") || process.env.WIKI_LAUNCHER_NO_OPEN === "1";

let portArg;
for (const arg of args) {
  if (arg.startsWith("--port=")) {
    portArg = Number(arg.slice("--port=".length));
  }
}
const port = portArg ?? (Number(process.env.PORT) || 4310);

const STARTUP_TIMEOUT_MS =
  Number(process.env.WIKI_LAUNCHER_STARTUP_TIMEOUT_MS) || 15_000;
const TASKKILL_TIMEOUT_MS =
  Number(process.env.WIKI_LAUNCHER_TASKKILL_TIMEOUT_MS) || 3_000;
const VERIFY_EXIT_TIMEOUT_MS =
  Number(process.env.WIKI_LAUNCHER_VERIFY_TIMEOUT_MS) || 3_000;
const DISABLE_FALLBACK_KILL = process.env.WIKI_LAUNCHER_DISABLE_FALLBACK_KILL === "1";
const TASKKILL_SCRIPT_OVERRIDE = process.env.WIKI_LAUNCHER_TASKKILL_SCRIPT || "";
const SERVER_ENTRY_OVERRIDE = process.env.WIKI_LAUNCHER_SERVER_ENTRY || "";

function normalizePathForCompare(p) {
  const cleaned = path.resolve(String(p || "")).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && err.code === "EPERM");
  }
}

function detachChildHandles(child) {
  if (!child) return;
  try {
    child.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
  try {
    child.unref();
  } catch {
    // ignore
  }
}

function runTaskkillBounded(pid, timeoutMs = TASKKILL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let killer = null;
    let out = "";
    let errText = "";

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detachChildHandles(killer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        killer?.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({
        ok: false,
        timedOut: true,
        exitCode: null,
        detail: `taskkill 逾時（超過 ${timeoutMs} ms）`,
      });
    }, timeoutMs);

    try {
      killer = TASKKILL_SCRIPT_OVERRIDE
        ? spawn(process.execPath, [TASKKILL_SCRIPT_OVERRIDE, String(pid)], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
    } catch (err) {
      finish({
        ok: false,
        timedOut: false,
        exitCode: null,
        detail: `無法啟動 taskkill：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    killer.stdout?.on("data", (c) => {
      if (out.length < 2_000) out += c.toString("utf8");
    });
    killer.stderr?.on("data", (c) => {
      if (errText.length < 2_000) errText += c.toString("utf8");
    });
    killer.on("error", (err) => {
      finish({
        ok: false,
        timedOut: false,
        exitCode: null,
        detail: `taskkill 執行失敗：${err.message}`,
      });
    });
    killer.on("close", (code) => {
      const detail = [errText.trim(), out.trim()].filter(Boolean).join(" ").slice(0, 240);
      if (code === 0) {
        finish({ ok: true, timedOut: false, exitCode: 0, detail });
      } else {
        finish({
          ok: false,
          timedOut: false,
          exitCode: code,
          detail: `taskkill 回傳非零結束碼 ${code ?? "未知"}${detail ? `（${detail}）` : ""}`,
        });
      }
    });
  });
}

function isTcpPortListening(targetPort, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: targetPort });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}

/**
 * Stops ONLY this run's spawned server child with bounded time limits,
 * performs fallback kill on this child PID if taskkill fails/times out,
 * and verifies BOTH PID exit AND TCP port release before returning.
 */
async function stopSpawnedServer(child, targetPort) {
  const pid = child?.pid ?? 0;
  if (!child || !pid) {
    const portReleased = !(await isTcpPortListening(targetPort, 250));
    return {
      ok: portReleased,
      pid: 0,
      pidExited: true,
      portReleased,
      fallbackUsed: false,
      taskkillResult: { ok: true, timedOut: false, exitCode: 0, detail: "" },
      reason: portReleased ? "" : `連接埠 ${targetPort} 仍處於監聽狀態`,
    };
  }

  let taskkillResult = { ok: true, timedOut: false, exitCode: 0, detail: "" };
  let fallbackUsed = false;

  const alreadyExited = child.exitCode !== null || child.signalCode !== null || !isPidAlive(pid);
  if (!alreadyExited) {
    if (process.platform === "win32" || TASKKILL_SCRIPT_OVERRIDE) {
      taskkillResult = await runTaskkillBounded(pid, TASKKILL_TIMEOUT_MS);
    } else {
      taskkillResult = { ok: false, timedOut: false, exitCode: null, detail: "non-win32" };
    }

    const stillRunning =
      child.exitCode === null && child.signalCode === null && isPidAlive(pid);

    if (!taskkillResult.ok || stillRunning) {
      if (!DISABLE_FALLBACK_KILL) {
        fallbackUsed = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 150));
        if (child.exitCode === null && child.signalCode === null && isPidAlive(pid)) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // Bounded verification: confirm BOTH PID has exited AND port is released
  const verifyDeadline = Date.now() + VERIFY_EXIT_TIMEOUT_MS;
  let pidExited = false;
  let portReleased = false;
  while (Date.now() < verifyDeadline) {
    pidExited =
      child.exitCode !== null || child.signalCode !== null || !isPidAlive(pid);
    portReleased = !(await isTcpPortListening(targetPort, 250));
    if (pidExited && portReleased) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  // Always detach child pipes & unref so launcher exits boundedly even if cleanup failed
  detachChildHandles(child);

  const ok = pidExited && portReleased;
  const reasons = [];
  if (!taskkillResult.ok && taskkillResult.detail && taskkillResult.detail !== "non-win32") {
    reasons.push(taskkillResult.detail);
  }
  if (!pidExited) {
    reasons.push(`本輪啟動的伺服器 PID ${pid} 仍在執行`);
  }
  if (!portReleased) {
    reasons.push(`連接埠 ${targetPort} 仍未釋放`);
  }

  return {
    ok,
    pid,
    pidExited,
    portReleased,
    fallbackUsed,
    taskkillResult,
    reason: reasons.join("；"),
  };
}

function openBrowser(url) {
  if (noOpen) return;
  try {
    if (process.platform === "win32") {
      const proc = spawn("explorer.exe", [url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      proc.unref();
    } else if (process.platform === "darwin") {
      const proc = spawn("open", [url], { detached: true, stdio: "ignore" });
      proc.unref();
    } else {
      const proc = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      proc.unref();
    }
  } catch (err) {
    console.warn(
      `[提示] 無法自動開啟瀏覽器，請手動開啟：${url}（${err instanceof Error ? err.message : String(err)}）`
    );
  }
}

/**
 * Performs a one-shot HTTP GET with `agent: false` and `Connection: close` so
 * NO keep-alive sockets linger on Node 24 Windows (avoids 0xC0000409 libuv abort).
 */
function httpGetOnce(targetPort, urlPath, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: targetPort,
        path: urlPath,
        method: "GET",
        agent: false,
        headers: {
          Connection: "close",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          finish({
            reachable: true,
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
        res.on("error", () => {
          finish({ reachable: false, status: 0, headers: {}, body: "" });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
      finish({ reachable: false, status: 0, headers: {}, body: "" });
    });

    req.on("error", () => {
      finish({ reachable: false, status: 0, headers: {}, body: "" });
    });

    req.end();
  });
}

async function probeWikiIdentity(targetPort, timeoutMs = 1500) {
  const res = await httpGetOnce(targetPort, "/api/meta", timeoutMs);
  if (!res.reachable) {
    return { reachable: false, isSameWiki: false, status: 0, pid: null, reason: "" };
  }

  const headerId = String(res.headers["x-llm-wiki-app"] ?? "").trim();
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = null;
  }

  const hasValidIdentity =
    res.status === 200 &&
    headerId === APP_IDENTITY &&
    json &&
    typeof json === "object" &&
    json.app === APP_IDENTITY &&
    Number.isInteger(json.pid) &&
    json.pid > 0 &&
    typeof json.projectRoot === "string" &&
    normalizePathForCompare(json.projectRoot) ===
      normalizePathForCompare(CANONICAL_PROJECT_ROOT);

  if (!hasValidIdentity) {
    const mismatchReason =
      json && json.app === APP_IDENTITY && typeof json.projectRoot === "string"
        ? `（該埠由另一份專案副本佔用：${json.projectRoot}）`
        : `（HTTP ${res.status}，非本專案 LLM Wiki 服務）`;
    return {
      reachable: true,
      isSameWiki: false,
      status: res.status,
      pid: null,
      reason: mismatchReason,
    };
  }

  return {
    reachable: true,
    isSameWiki: true,
    status: res.status,
    pid: json.pid,
    reason: "",
  };
}

async function probeHealth(targetPort, timeoutMs = 8000) {
  const res = await httpGetOnce(targetPort, "/api/health", timeoutMs);
  if (!res.reachable) {
    return { reachable: false, isWikiHealth: false, status: 0, json: null };
  }
  const headerId = String(res.headers["x-llm-wiki-app"] ?? "").trim();
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = null;
  }
  const isWikiHealth =
    res.status === 200 &&
    headerId === APP_IDENTITY &&
    json &&
    typeof json === "object" &&
    typeof json.ok === "boolean" &&
    json.vault &&
    typeof json.vault === "object" &&
    json.codex &&
    typeof json.codex === "object";
  return { reachable: true, isWikiHealth, status: res.status, json };
}

async function verifyWebRoot(targetPort, timeoutMs = 3000) {
  const res = await httpGetOnce(targetPort, "/", timeoutMs);
  if (!res.reachable || res.status !== 200) return false;
  return (
    res.body.includes('id="root"') &&
    res.body.includes("LLM Wiki 本機工作台")
  );
}

async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[錯誤] 無效的連接埠設定：${process.env.PORT ?? portArg}`);
    return 1;
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`[LLM Wiki] 專案目錄：${PROJECT_ROOT}`);

  const nodeModulesDir = path.join(PROJECT_ROOT, "node_modules");
  if (!fs.existsSync(nodeModulesDir)) {
    console.error("[錯誤] 找不到 node_modules，請先在專案目錄執行 npm install 後再啟動。");
    return 1;
  }

  const serverEntry =
    SERVER_ENTRY_OVERRIDE || path.join(PROJECT_ROOT, "dist", "server", "index.js");
  const webIndex = path.join(PROJECT_ROOT, "web", "dist", "index.html");

  if (!SERVER_ENTRY_OVERRIDE && (rebuild || !fs.existsSync(serverEntry) || !fs.existsSync(webIndex))) {
    console.log("[LLM Wiki] 尚未建置或指定重建，正在執行 npm run build ...");
    const buildRes =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm run build"], {
            cwd: PROJECT_ROOT,
            stdio: "inherit",
            env: process.env,
          })
        : spawnSync("npm", ["run", "build"], {
            cwd: PROJECT_ROOT,
            stdio: "inherit",
            env: process.env,
          });

    if (buildRes.status !== 0) {
      console.error("[錯誤] npm run build 失敗，無法啟動伺服器。請修正建置錯誤後再試。");
      return buildRes.status || 1;
    }

    if (!fs.existsSync(serverEntry) || !fs.existsSync(webIndex)) {
      console.error(
        "[錯誤] 建置完成但找不到 dist/server/index.js 或 web/dist/index.html，請檢查建置設定。"
      );
      return 1;
    }
  }

  // Check if port is already bound before spawning (strict identity + web root verification)
  const preIdentity = await probeWikiIdentity(port, 1500);
  if (preIdentity.reachable) {
    if (preIdentity.isSameWiki) {
      const rootOk = await verifyWebRoot(port, 3000);
      if (!rootOk) {
        console.error(
          `[錯誤] 連接埠 ${port} 雖回應 /api/meta，但首頁 ${baseUrl}/ 未回傳 LLM Wiki 前端網頁，已拒絕重入。`
        );
        return 1;
      }
      console.log(`[LLM Wiki] 服務已在執行中（PID ${preIdentity.pid}）：${baseUrl}`);
      if (checkOnly) {
        const healthRes = await probeHealth(port, 8000);
        if (!healthRes.isWikiHealth) {
          console.error(`[錯誤] 既有服務的健康檢查未通過（${baseUrl}/api/health）。`);
          return 1;
        }
        console.log(
          `[LLM Wiki] 啟動檢查通過（既有服務 PID ${preIdentity.pid}，/api/meta、/api/health 與 / 均正常）：${baseUrl}`
        );
        return 0;
      }
      openBrowser(`${baseUrl}/`);
      return 0;
    }

    console.error(
      `[錯誤] 連接埠 ${port} 已被其他程式佔用${preIdentity.reason}，請關閉該程式或設定環境變數 PORT（例如 set PORT=4311）後再試。`
    );
    return 1;
  }

  if (await isTcpPortListening(port, 500)) {
    console.error(
      `[錯誤] 連接埠 ${port} 已被其他非本服務程式佔用，請關閉該程式或設定環境變數 PORT（例如 set PORT=4311）後再試。`
    );
    return 1;
  }

  console.log(`[LLM Wiki] 正在啟動本機伺服器（${baseUrl}）...`);
  const child = spawn(process.execPath, [serverEntry], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderrTail = "";
  let exitedEarly = false;
  let earlyExitCode = null;

  child.stdout?.on("data", (chunk) => {
    process.stdout.write(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    if (stderrTail.length < 8_000) stderrTail += text;
    process.stderr.write(chunk);
  });
  child.on("exit", (code) => {
    exitedEarly = true;
    earlyExitCode = code;
  });

  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline) {
    if (exitedEarly) break;
    const probe = await probeWikiIdentity(port, 1500);
    if (probe.isSameWiki) {
      ready = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  if (!ready) {
    const crashedBeforeTimeout = exitedEarly;
    const crashExitCode = earlyExitCode;
    const stopRes = await stopSpawnedServer(child, port);
    if (crashedBeforeTimeout) {
      console.error(
        `[錯誤] 伺服器啟動中途結束（結束碼 ${crashExitCode ?? "未知"}）。${stderrTail ? `\n${stderrTail.trim()}` : ""}`
      );
    } else {
      console.error(
        `[錯誤] 伺服器啟動逾時（${Math.round(STARTUP_TIMEOUT_MS / 1000)} 秒內未通過 ${baseUrl}/api/meta 身分驗證）。${stderrTail ? `\n${stderrTail.trim()}` : ""}`
      );
    }
    if (!stopRes.ok) {
      console.error(`[錯誤] 啟動失敗後的子行程清理未確認完成：${stopRes.reason}`);
    }
    return 1;
  }

  const rootOk = await verifyWebRoot(port, 3000);
  if (!rootOk) {
    const stopRes = await stopSpawnedServer(child, port);
    console.error(
      `[錯誤] 伺服器已啟動，但首頁 ${baseUrl}/ 未回傳 LLM Wiki 前端網頁，請重新執行 npm run build。`
    );
    if (!stopRes.ok) {
      console.error(`[錯誤] 清理本輪伺服器失敗：${stopRes.reason}`);
    }
    return 1;
  }

  if (checkOnly) {
    const healthRes = await probeHealth(port, 8000);
    if (!healthRes.isWikiHealth) {
      const stopRes = await stopSpawnedServer(child, port);
      console.error(`[錯誤] 伺服器健康檢查 ${baseUrl}/api/health 未通過。`);
      if (!stopRes.ok) {
        console.error(`[錯誤] 清理本輪伺服器失敗：${stopRes.reason}`);
      }
      return 1;
    }

    // Stop THIS run's spawned server and verify PID exit + port release BEFORE reporting pass
    const stopRes = await stopSpawnedServer(child, port);
    if (!stopRes.ok) {
      console.error(
        `[錯誤] 冷啟動自檢收尾失敗，無法確認本輪伺服器已完成清理：${stopRes.reason}`
      );
      return 1;
    }

    if (stopRes.fallbackUsed) {
      console.log(
        `[LLM Wiki] taskkill 未成功（${stopRes.taskkillResult.detail}），已以備援清理終止本輪 PID ${stopRes.pid} 並確認連接埠 ${port} 已釋放。`
      );
    }
    console.log(
      `[LLM Wiki] 啟動檢查通過（/api/meta、/api/health 與 / 均正常；本輪 PID ${stopRes.pid} 已退出且連接埠 ${port} 已釋放）：${baseUrl}`
    );
    return 0;
  }

  console.log(`[LLM Wiki] 已就緒：${baseUrl}/`);
  console.log("[LLM Wiki] 按下 Ctrl+C 或關閉此視窗即可停止本機伺服器。");
  openBrowser(`${baseUrl}/`);

  return await new Promise((resolve) => {
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      const stopRes = await stopSpawnedServer(child, port);
      if (!stopRes.ok) {
        console.error(`[錯誤] 關閉伺服器時未確認完全釋放：${stopRes.reason}`);
        resolve(1);
        return;
      }
      resolve(0);
    };

    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());

    child.on("close", (code) => {
      if (!stopping) {
        resolve(code ?? 0);
      }
    });
  });
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(
      `[錯誤] 啟動腳本發生未預期錯誤：${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 1;
  });
