"use strict";

/**
 * 对照实验：同一台机器上，比较「加 / 不加」SYSTEM_BROWSER_ARGS 时，
 * 系统 Edge 是否真的使用了 Playwright 指定的 profile 目录。
 *
 * 用法：node tools/probe-edge-control.js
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

async function checkProfileUsed(leaf) {
  const out = await ps(
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and $_.CommandLine -like '*${leaf}*' } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name }`,
  );
  const lines = out.split("\n").filter(Boolean);
  return { used: lines.length > 0, count: lines.length, names: [...new Set(lines.map((l) => l.split("|")[1]))].join(",") };
}

async function run(label, args) {
  const { chromium } = require("playwright");
  const leaf = `probe_ctl_${label}_${Date.now()}`;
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
    await page.waitForTimeout(2500);

    const r = await checkProfileUsed(leaf);
    console.log("使用指定 profile 的进程数:", r.count, r.names ? `(${r.names})` : "");
    console.log(r.used ? "✓ profile 被正确使用" : "✗ profile 未被使用（实例被转交）");
  } catch (err) {
    console.log("启动/访问失败:", err && err.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function main() {
  const base = ["--disable-blink-features=AutomationControlled"];
  await run("without-extra-args", base);
  await run("with-extra-args", [
    ...base,
    "--no-first-run",
    "--no-default-browser-check",
  ]);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
