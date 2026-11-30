import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  CodexRunnerError,
  NOT_FOUND_CANONICAL_MESSAGE,
  validateAndNormalizeQueryOutput,
} from "../dist/server/codexRunner.js";
import {
  decodeTextBuffer,
  instantSearch,
  MAX_CSV_STREAM_BYTES,
  readNotePreview,
} from "../dist/server/wikiFs.js";
import { cleanWebDistDir } from "../web/cleanDist.mjs";

const FIXTURE_ROOT = path.join(os.tmpdir(), `llm-wiki-regression-${process.pid}`);
const VAULT = path.join(FIXTURE_ROOT, "vault");

before(() => {
  fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(VAULT, "wiki", "concepts"), { recursive: true });
  fs.mkdirSync(path.join(VAULT, "raw", "sample-data"), { recursive: true });
  fs.writeFileSync(path.join(VAULT, "AGENTS.md"), "# Guide\n", "utf8");
  fs.writeFileSync(
    path.join(VAULT, "wiki", "concepts", "sample.md"),
    "# Sample\nAI Agent 七層架構\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(VAULT, "raw", "sample-data", "quotes.csv"),
    "symbol,name,close\n1234,範例公司,359.5\n",
    "utf8"
  );
});

after(() => {
  fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true });
});

describe("Major 1: not_found deterministic output and contradiction guard", () => {
  it("replaces contradictory model answerMarkdown and coverageSummary with canonical not_found copy", () => {
    const contradictoryPayload = JSON.stringify({
      coverage: "not_found",
      coverageSummary: "本次查詢未找到，但已找到相關正式筆記",
      answerMarkdown:
        "本次查詢未找到個股專文，但已找到正式筆記《假想專文》與完整財務分析：EPS 30 元。",
      sources: [],
      suggestedNextStep: "可新增筆記",
    });

    const result = validateAndNormalizeQueryOutput(
      VAULT,
      "不存在主題",
      contradictoryPayload,
      42
    );

    assert.equal(result.coverage, "not_found");
    assert.equal(result.coverageLabel, "本次查詢未找到");
    assert.equal(result.coverageSummary, NOT_FOUND_CANONICAL_MESSAGE);
    assert.equal(result.answerMarkdown, NOT_FOUND_CANONICAL_MESSAGE);
    assert.ok(!result.answerMarkdown.includes("已找到正式筆記"));
    assert.ok(!result.answerMarkdown.includes("EPS"));
    assert.deepEqual(result.sources, []);
  });

  it("still throws INVALID_OUTPUT when coverage is not_found with non-empty sources", () => {
    const badPayload = JSON.stringify({
      coverage: "not_found",
      coverageSummary: "本次查詢未找到",
      answerMarkdown: "本次查詢未找到相關資料。",
      sources: [
        {
          path: "wiki/concepts/sample.md",
          sourceType: "wiki",
          reason: "check",
          excerpt: "Sample",
        },
      ],
      suggestedNextStep: "",
    });

    assert.throws(
      () => validateAndNormalizeQueryOutput(VAULT, "不存在主題", badPayload, 42),
      (err) => err instanceof CodexRunnerError && err.code === "INVALID_OUTPUT"
    );
  });

  it("preserves existing wiki_only and raw_only verified behaviors", () => {
    const rawResult = validateAndNormalizeQueryOutput(
      VAULT,
      "範例公司 1234",
      JSON.stringify({
        coverage: "raw_only",
        coverageSummary: "ignored model summary",
        answerMarkdown: "僅在 raw 找到報價紀錄。",
        sources: [
          {
            path: "raw/sample-data/quotes.csv",
            sourceType: "raw",
            reason: "報價",
            excerpt: "1234,範例公司,359.5",
          },
        ],
        suggestedNextStep: "可整理專文",
      }),
      50
    );
    assert.equal(rawResult.coverage, "raw_only");
    assert.ok(rawResult.coverageSummary.includes("本次查詢未找到個股專文"));
    assert.equal(rawResult.answerMarkdown, "僅在 raw 找到報價紀錄。");

    const wikiResult = validateAndNormalizeQueryOutput(
      VAULT,
      "AI Agent 七層架構",
      JSON.stringify({
        coverage: "wiki_only",
        coverageSummary: "ignored model summary",
        answerMarkdown: "已整理七層架構。",
        sources: [
          {
            path: "wiki/concepts/sample.md",
            sourceType: "wiki",
            reason: "主文",
            excerpt: "AI Agent 七層架構",
          },
        ],
        suggestedNextStep: "",
      }),
      50
    );
    assert.equal(wikiResult.coverage, "wiki_only");
    assert.equal(wikiResult.sources.length, 1);
  });
});

describe("Major 2: bounded UTF-8 truncation preserves valid prefix and Big5 support", () => {
  function writeUtf8CsvCutInsideChinese(fileName, cutOffsetIn3ByteChar) {
    // 3-byte UTF-8 char '中' = [0xE4, 0xB8, 0xAD]
    const targetPath = path.join(VAULT, "raw", "sample-data", fileName);
    const headerAndTarget = Buffer.from(
      "symbol,name,close,note\n1234,範例公司,359.5,市場報價與篩選紀錄\n",
      "utf8"
    );
    const fillerRow = Buffer.from(`9999,FILLER,100.0,${"A".repeat(180)}\n`, "utf8");
    const chineseChar = Buffer.from("中", "utf8"); // 3 bytes
    assert.equal(chineseChar.length, 3);

    const chunks = [headerAndTarget];
    let byteLen = headerAndTarget.length;

    // Leave enough room to place a final padding row whose '中' spans MAX_CSV_STREAM_BYTES
    const rowPrefix = Buffer.from("8888,PAD,50.0,", "utf8");
    while (byteLen + fillerRow.length + rowPrefix.length + 10 < MAX_CSV_STREAM_BYTES) {
      chunks.push(fillerRow);
      byteLen += fillerRow.length;
    }

    const bytesNeededBeforeChinese =
      MAX_CSV_STREAM_BYTES - byteLen - rowPrefix.length - cutOffsetIn3ByteChar;
    assert.ok(bytesNeededBeforeChinese >= 0);

    const boundaryRow = Buffer.concat([
      rowPrefix,
      Buffer.from("B".repeat(bytesNeededBeforeChinese), "ascii"),
      chineseChar, // byte MAX_CSV_STREAM_BYTES lands strictly inside this 3-byte UTF-8 char!
      Buffer.from("尾端後續文字\n", "utf8"),
    ]);
    chunks.push(boundaryRow);
    chunks.push(Buffer.from("7777,AFTER,10.0,超越上限列\n", "utf8"));

    const fullBuf = Buffer.concat(chunks);
    // Double-check the exact byte slice at MAX_CSV_STREAM_BYTES is invalid UTF-8 by itself
    assert.throws(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        fullBuf.subarray(0, MAX_CSV_STREAM_BYTES)
      )
    );

    fs.writeFileSync(targetPath, fullBuf);
    return `raw/sample-data/${fileName}`;
  }

  for (const cutOffset of [1, 2]) {
    it(`preserves 範例公司 record, highlighting, and truncation notice when 2 MiB cuts UTF-8 at byte ${cutOffset}/3`, async () => {
      const relPath = writeUtf8CsvCutInsideChinese(
        `utf8-cut-${cutOffset}.csv`,
        cutOffset
      );
      const preview = await readNotePreview(VAULT, relPath, "範例公司／1234");

      assert.equal(preview.readBytes, MAX_CSV_STREAM_BYTES);
      assert.ok(preview.sizeBytes > MAX_CSV_STREAM_BYTES);
      assert.equal(preview.truncated, true);
      assert.equal(preview.csv?.streamTruncated, true);
      assert.ok(preview.csv?.truncationReason?.includes("串流讀取上限"));
      assert.equal(preview.csv?.rows[0].matched, true);
      assert.equal(preview.csv?.rows[0].cells[0], "1234");
      assert.equal(preview.csv?.rows[0].cells[1], "範例公司");
      assert.equal(preview.csv?.rows[0].cells[3], "市場報價與篩選紀錄");
      assert.ok(preview.content.includes("1234,範例公司,359.5,市場報價與篩選紀錄"));
    });
  }

  it("keeps full Big5 file decoding intact", async () => {
    // Big5 bytes for "中文測試" (0xA4 0xA4 0xA4 0xE5 0xB4 0xFA 0xB8 0xD5)
    const big5Csv = Buffer.concat([
      Buffer.from("symbol,name,note\n1234,", "ascii"),
      Buffer.from([0xa4, 0xa4, 0xa4, 0xe5, 0xb4, 0xfa, 0xb8, 0xd5]),
      Buffer.from(",ok\n", "ascii"),
    ]);
    const decoded = decodeTextBuffer(big5Csv, { truncated: false });
    assert.ok(decoded.includes("1234,中文測試,ok"));

    const big5Rel = "raw/sample-data/big5-sample.csv";
    fs.writeFileSync(path.join(VAULT, big5Rel), big5Csv);

    const preview = await readNotePreview(VAULT, big5Rel, "中文測試");
    assert.equal(preview.csv?.rows[0].cells[1], "中文測試");
    assert.equal(preview.csv?.rows[0].matched, true);

    const search = await instantSearch(VAULT, "中文測試");
    assert.ok(search.results.some((r) => r.path === big5Rel));
  });
});

describe("Blocker fix: cleanWebDistDir lstat and realpath boundary guards", () => {
  it("allows missing web/dist so normal build can create it", () => {
    const webDir = path.join(FIXTURE_ROOT, "web-missing");
    fs.mkdirSync(webDir, { recursive: true });
    const res = cleanWebDistDir(webDir, path.join(webDir, "dist"));
    assert.deepEqual(res, { cleanedFiles: 0, skippedMissing: true });
  });

  it("rejects web/dist when it is a junction pointing outside and preserves external files", () => {
    const webDir = path.join(FIXTURE_ROOT, "web-junction");
    const externalDir = path.join(FIXTURE_ROOT, "external-target");
    const externalFile = path.join(externalDir, "keep-me.txt");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(externalFile, "DO_NOT_DELETE", "utf8");

    const distLink = path.join(webDir, "dist");
    fs.symlinkSync(externalDir, distLink, "junction");

    assert.throws(
      () => cleanWebDistDir(webDir, distLink),
      /符號連結或 junction/
    );
    assert.equal(fs.readFileSync(externalFile, "utf8"), "DO_NOT_DELETE");
  });

  it("rejects web/dist when it is a regular file instead of a directory", () => {
    const webDir = path.join(FIXTURE_ROOT, "web-file");
    fs.mkdirSync(webDir, { recursive: true });
    const distFile = path.join(webDir, "dist");
    fs.writeFileSync(distFile, "not a directory", "utf8");

    assert.throws(
      () => cleanWebDistDir(webDir, distFile),
      /目標不是資料夾/
    );
    assert.equal(fs.readFileSync(distFile, "utf8"), "not a directory");
  });

  it("rejects nested junction inside web/dist and preserves external files", () => {
    const webDir = path.join(FIXTURE_ROOT, "web-nested-junction");
    const distDir = path.join(webDir, "dist");
    const assetsDir = path.join(distDir, "assets");
    const externalDir = path.join(FIXTURE_ROOT, "external-nested");
    const externalFile = path.join(externalDir, "nested-keep.txt");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(externalFile, "NESTED_SAFE", "utf8");
    fs.symlinkSync(externalDir, path.join(assetsDir, "linked-out"), "junction");

    assert.throws(
      () => cleanWebDistDir(webDir, distDir),
      /符號連結或 junction/
    );
    assert.equal(fs.readFileSync(externalFile, "utf8"), "NESTED_SAFE");
  });

  it("cleans regular stale files inside a valid web/dist directory", () => {
    const webDir = path.join(FIXTURE_ROOT, "web-normal");
    const distDir = path.join(webDir, "dist");
    const assetsDir = path.join(distDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    const staleJs = path.join(assetsDir, "index-OLD.js");
    const staleHtml = path.join(distDir, "index.html");
    fs.writeFileSync(staleJs, "/* old */", "utf8");
    fs.writeFileSync(staleHtml, "<html>old</html>", "utf8");

    const res = cleanWebDistDir(webDir, distDir);
    assert.deepEqual(res, { cleanedFiles: 2, skippedMissing: false });
    assert.equal(fs.existsSync(staleJs), false);
    assert.equal(fs.existsSync(staleHtml), false);
  });
});
