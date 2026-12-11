"use strict";

/**
 * 干净探针：验证系统 Edge 在已有实例运行时，
 * 是否真的使用了 Playwright 指定的 profile 目录。
 *
 * 匹配方式：用 profile 目录的**叶子名**（纯 ASCII，无反斜杠）做 -like，
 * 避免路径转义歧义。
 *
 * 用法：node tools/probe-edge-profile.js <channel> [extraArgs...]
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
      (err, stdout) => resolve(String(stdout || "").trim()),
    );
  });
}

async function main() {
  const channel = process.argv[2] || null;
  const extraArgs = process.argv.slice(3);
  const { chromium } = require("playwright");
  const { buildLaunchOptions } = require("../src/platforms/browser");

  // 叶子名唯一且无特殊字符，便于 -like 匹配
  const leaf = `probe_edge_${Date.now()}`;
  const dir = path.join(os.tmpdir(), leaf);

  const opts = buildLaunchOptions(false, { width: 1440, height: 900 }, channel);
  if (extraArgs.length) opts.args.push(...extraArgs);

  console.log("=== channel:", channel || "(自带 Chromium)", "===");
  console.log("profile:", dir);
  console.log("args:", JSON.stringify(opts.args));

  const browser = await chromium.launchPersistentContext(dir, opts);
  const page = browser.pages()[0] || (await browser.newPage());
  await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);

  // 用叶子名匹配，避开路径分隔符
  const out = await ps(
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and $_.CommandLine -like '*${leaf}*' } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name }`,
  );
  console.log("--- 使用本 profile 的浏览器进程 ---");
  console.log(out || "(无) ★ profile 未被使用");

  // 顺便看这个通道的进程总数
  const total = await ps(
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') } | Measure-Object | Select-Object -ExpandProperty Count",
  );
  console.log("浏览器进程总数:", total);

  await browser.close().catch(() => {});
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
