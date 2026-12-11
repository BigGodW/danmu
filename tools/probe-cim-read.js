"use strict";

/**
 * 分离验证：Playwright 启动的 Edge，其命令行能否被 Get-CimInstance 读到。
 *
 * 用法：node tools/probe-cim-read.js <channel>
 */

const { execFile } = require("child_process");
const path = require("path");
const os = require("os");

function ps(script) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 25000, windowsHide: true },
      (err, stdout, stderr) => resolve({ out: String(stdout || "").trim(), err: String(stderr || "").trim() }),
    );
  });
}

async function main() {
  const channel = process.argv[2] || null;
  const { chromium } = require("playwright");
  const { buildLaunchOptions } = require("../src/platforms/browser");
  const dir = path.join(os.tmpdir(), `probe_cim_${channel || "bundled"}`);

  // 走项目真实的启动参数构造逻辑，确保测的是修复后的行为
  const opts = buildLaunchOptions(false, { width: 1440, height: 900 }, channel);

  console.log("=== channel:", channel || "(自带 Chromium)", "===");
  console.log("profile:", dir);
  console.log("args:", JSON.stringify(opts.args));

  const browser = await chromium.launchPersistentContext(dir, opts);
  const page = browser.pages()[0] || (await browser.newPage());
  await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);

  const r1 = await ps(
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name + '|LEN=' + $_.CommandLine.Length }",
  );
  const lines = r1.out.split("\n").filter(Boolean);
  console.log("--- 所有 chrome/msedge 进程（PID|名称|命令行长度）---");
  console.log(lines.length ? lines.join("\n") : "(无)");

  const r2 = await ps(
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and $_.CommandLine -like '*${dir.replace(/\\/g, "\\\\")}*' } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name }`,
  );
  console.log("--- 命令行含本探针 profile 目录的进程 ---");
  console.log(r2.out || "(无)");
  if (r2.err) console.log("stderr:", r2.err);

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
