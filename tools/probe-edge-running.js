"use strict";

/**
 * 真实场景复现：系统 Edge 已经在运行时，Playwright 启动的 Edge
 * 是否还能用上指定的 profile 目录。
 *
 * 用法：node tools/probe-edge-running.js
 */

const { execFile } = require("child_process");
const path = require("path");
const os = require("os");

function ps(script, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 30000, windowsHide: true, ...opts },
      (err, stdout) => resolve(String(stdout || "").trim()),
    );
  });
}

async function countByName(leaf) {
  const out = await ps(
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name + '|' + $(if ($_.CommandLine -like '*${leaf}*') { 'MINE' } else { 'OTHER' }) }`,
  );
  const lines = out.split("\n").filter(Boolean);
  const mine = lines.filter((l) => l.endsWith("MINE"));
  const other = lines.filter((l) => l.endsWith("OTHER"));
  return {
    mine: mine.length,
    other: other.length,
    mineNames: [...new Set(mine.map((l) => l.split("|")[1]))].join(","),
  };
}

async function run(label, args) {
  const { chromium } = require("playwright");
  const leaf = `probe_run_${label}_${Date.now()}`;
  const dir = path.join(os.tmpdir(), leaf);

  console.log(`\n=== ${label} ===`);
  console.log("args:", JSON.stringify(args));

  let browser = null;
  try {
    browser = await chromium.launchPersistentContext(dir, {
      headless: false,
      viewport: { width: 1440, height: 900 },
      channel: "msedge",
      args,
    });
    const page = browser.pages()[0] || (await browser.newPage());
    await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);

    const r = await countByName(leaf);
    console.log("本 profile 的进程:", r.mine, r.mineNames ? `(${r.mineNames})` : "");
    console.log("其他 Edge 进程:", r.other);
    console.log(r.mine > 0 ? "✓ profile 被正确使用" : "✗ profile 未被使用 —— 实例被转交给已有 Edge");
  } catch (err) {
    console.log("启动/访问失败:", err && err.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function main() {
  // 先人为启动一个常驻 Edge（模拟用户日常开着浏览器）
  console.log("--- 启动一个常驻 Edge 实例（模拟用户日常浏览器）---");
  await ps(
    "Start-Process -FilePath 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' -ArgumentList '--no-first-run','--new-window','https://live.kuaishou.com/'",
  );
  await new Promise((r) => setTimeout(r, 8000));
  const standing = await ps(
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*--user-data-dir=*' } | ForEach-Object { $_.ProcessId.ToString() }",
  );
  const standingCount = standing.split("\n").filter(Boolean).length;
  console.log("常驻 Edge 进程数(带 user-data-dir):", standingCount);
  if (standingCount < 3) {
    console.log("⚠ 常驻 Edge 没起来，对照条件不成立");
    process.exit(2);
  }

  const base = ["--disable-blink-features=AutomationControlled"];
  await run("without-extra-args", base);
  await run("with-extra-args", [...base, "--no-first-run", "--no-default-browser-check"]);

  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
