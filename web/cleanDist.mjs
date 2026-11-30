import fs from "node:fs";
import path from "node:path";

function isSamePath(a, b) {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function isStrictlyInside(rootPath, candidatePath) {
  const normRoot = path.resolve(rootPath);
  const normCand = path.resolve(candidatePath);
  const rootCmp = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
  const candCmp = process.platform === "win32" ? normCand.toLowerCase() : normCand;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return candCmp.startsWith(prefix);
}

/**
 * Safely cleans existing files inside `<webRoot>/dist` before a Vite build.
 *
 * Security invariants:
 * - Resolves `<webRoot>` via `realpathSync` and verifies `targetDir` is the expected `<realWebRoot>/dist`.
 * - Inspects `targetDir` with `lstatSync` before touching anything:
 *   - Missing directory -> no-op (allows Vite to create it normally).
 *   - Symlink / Windows junction / non-directory -> throws and aborts the build.
 * - Verifies `realpathSync(targetDir)` equals `<realWebRoot>/dist`.
 * - Recursively inspects every entry with `lstatSync` and `realpathSync`; rejects any
 *   symlink/junction or path escaping `<realWebRoot>/dist`, and unlinks regular files only
 *   (avoiding recursive `fs.rmSync` on Windows/OneDrive reparse directories).
 */
export function cleanWebDistDir(webRootDir, targetDir) {
  let realWebRoot;
  try {
    realWebRoot = fs.realpathSync(webRootDir);
  } catch (err) {
    throw new Error(
      `拒絕清理輸出目錄：無法解析 web 根目錄真實路徑（${webRootDir}）：${err instanceof Error ? err.message : String(err)}`
    );
  }

  const expectedDistFromReal = path.resolve(realWebRoot, "dist");
  const expectedDistFromRaw = path.resolve(webRootDir, "dist");
  if (!isSamePath(targetDir, expectedDistFromReal) && !isSamePath(targetDir, expectedDistFromRaw)) {
    throw new Error(
      `拒絕清理輸出目錄：目標路徑（${targetDir}）不是預期的 web/dist。`
    );
  }

  let rootLstat;
  try {
    rootLstat = fs.lstatSync(targetDir);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return { cleanedFiles: 0, skippedMissing: true };
    }
    throw new Error(
      `拒絕清理 web/dist：無法檢查輸出目錄狀態：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (rootLstat.isSymbolicLink()) {
    throw new Error(
      `拒絕清理 web/dist：輸出目錄為符號連結或 junction（${targetDir}），已中止建置。`
    );
  }

  if (!rootLstat.isDirectory()) {
    throw new Error(
      `拒絕清理 web/dist：目標不是資料夾（${targetDir}），已中止建置。`
    );
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(targetDir);
  } catch (err) {
    throw new Error(
      `拒絕清理 web/dist：無法確認輸出目錄真實路徑：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!isSamePath(realTarget, expectedDistFromReal)) {
    throw new Error(
      `拒絕清理 web/dist：實際目標（${realTarget}）與預期的 web/dist（${expectedDistFromReal}）不符，已中止建置。`
    );
  }

  let cleanedFiles = 0;

  function cleanInside(currentRealDir) {
    if (!isSamePath(currentRealDir, realTarget) && !isStrictlyInside(realTarget, currentRealDir)) {
      throw new Error(
        `拒絕清理 web/dist：掃描目錄超出邊界（${currentRealDir}），已中止建置。`
      );
    }

    const entries = fs.readdirSync(currentRealDir);
    for (const name of entries) {
      const childPath = path.join(currentRealDir, name);
      const childLstat = fs.lstatSync(childPath);

      if (childLstat.isSymbolicLink()) {
        throw new Error(
          `拒絕清理 web/dist：目錄內包含符號連結或 junction（${childPath}），已中止建置。`
        );
      }

      const childReal = fs.realpathSync(childPath);
      if (!isStrictlyInside(realTarget, childReal) || !isSamePath(childReal, childPath)) {
        throw new Error(
          `拒絕清理 web/dist：子項目實際路徑超出 web/dist 邊界（${childPath} -> ${childReal}），已中止建置。`
        );
      }

      if (childLstat.isDirectory()) {
        cleanInside(childReal);
      } else if (childLstat.isFile()) {
        fs.unlinkSync(childReal);
        cleanedFiles++;
      } else {
        throw new Error(
          `拒絕清理 web/dist：遇到無法確認型別的項目（${childPath}），已中止建置。`
        );
      }
    }
  }

  cleanInside(realTarget);
  return { cleanedFiles, skippedMissing: false };
}
