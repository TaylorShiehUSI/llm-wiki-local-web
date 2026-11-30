import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./types.js";

function resolveProjectRoot(): string {
  const oneUp = path.resolve(import.meta.dirname, "..");
  if (fs.existsSync(path.join(oneUp, "package.json"))) {
    return oneUp;
  }
  const twoUp = path.resolve(import.meta.dirname, "..", "..");
  if (fs.existsSync(path.join(twoUp, "package.json"))) {
    return twoUp;
  }
  return oneUp;
}

const PROJECT_ROOT = resolveProjectRoot();
const DATA_DIR = path.join(PROJECT_ROOT, ".data");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");

const DEFAULT_TIMEOUT_MS = 240_000;

export function getProjectRoot(): string {
  return PROJECT_ROOT;
}

export function getDataDir(): string {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return DATA_DIR;
}

export function loadConfig(): AppConfig {
  const envVault = (process.env.WIKI_VAULT_PATH ?? "").trim();
  const envTimeout = Number(process.env.CODEX_TIMEOUT_MS);
  const defaultTimeout =
    Number.isFinite(envTimeout) && envTimeout >= 10_000 ? envTimeout : DEFAULT_TIMEOUT_MS;

  if (!fs.existsSync(CONFIG_PATH)) {
    return {
      vaultPath: envVault,
      codexTimeoutMs: defaultTimeout,
    };
  }

  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    const vaultPath = typeof parsed.vaultPath === "string" ? parsed.vaultPath.trim() : envVault;
    const codexTimeoutMs =
      typeof parsed.codexTimeoutMs === "number" &&
      Number.isFinite(parsed.codexTimeoutMs) &&
      parsed.codexTimeoutMs >= 10_000
        ? parsed.codexTimeoutMs
        : defaultTimeout;
    return { vaultPath, codexTimeoutMs };
  } catch {
    return {
      vaultPath: envVault,
      codexTimeoutMs: defaultTimeout,
    };
  }
}

export function saveConfig(next: Partial<AppConfig>): AppConfig {
  const current = loadConfig();
  const vaultPath =
    typeof next.vaultPath === "string" ? next.vaultPath.trim() : current.vaultPath;
  const codexTimeoutMs =
    typeof next.codexTimeoutMs === "number" &&
    Number.isFinite(next.codexTimeoutMs) &&
    next.codexTimeoutMs >= 10_000 &&
    next.codexTimeoutMs <= 600_000
      ? Math.round(next.codexTimeoutMs)
      : current.codexTimeoutMs;

  if (!vaultPath) {
    throw new Error("Vault 路徑不可為空。");
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(vaultPath);
  } catch {
    throw new Error(`找不到指定路徑：${vaultPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`指定路徑不是資料夾：${vaultPath}`);
  }

  const normalizedPath = path.resolve(vaultPath);
  const updated: AppConfig = {
    vaultPath: normalizedPath,
    codexTimeoutMs,
  };

  getDataDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(updated, null, 2), "utf8");
  return updated;
}
