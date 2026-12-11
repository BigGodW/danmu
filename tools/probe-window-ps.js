"use strict";

/**
 * 验证 window.ps1 在「系统 Edge」渠道下能否找到浏览器窗口。
 *
 * window.ps1 用 `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"`
 * 匹配进程——但系统 Edge 的进程名是 msedge.exe，匹配不上，
 * 于是 restoreWindow / collapseWindow 全部失效。
 */

const { execFile } = require("child_process");
const path = require("path");

const PS_SCRIPT = path.resolve(__dirname, "..", "src", "platforms", "window.ps1");

function runPowerShell(args) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PS_SCRIPT, ...args],
      { timeout: 20000, windowsHide: true },
      (err, stdout) => resolve(String(stdout || "").trim() || (err ? `ERR: ${err.message}` : "")),
    );
  });
}

function listBrowserProcesses() {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and $_.CommandLine -like '*--user-data-dir=*' } | ForEach-Object { $_.Name + ' :: ' + $_.CommandLine }",
      ],
      { timeout: 20000, windowsHide: true },
      (err, stdout) => resolve(String(stdout || "").trim()),
    );
  });
}

async function main() {
  const { chromium } = require("playwright");
  const channel = process.env.CHANNEL === "bundled" ? null : process.env.CHANNEL || "msedge";
  const dir = path.join(require("os").tmpdir(), `probe_win_${process.env.CHANNEL || "msedge"}`);

  console.log("=== channel:", channel || "(Playwright 自带 Chromium)", "| profile:", dir, "===");

  const launchOpts = {
    headless: false,
    viewport: { width: 1440, height: 900 },
    args: ["--disable-blink-features=AutomationControlled"],
  };
  if (channel) launchOpts.channel = channel;
  const browser = await chromium.launchPersistentContext(dir, launchOpts);
  const page = browser.pages()[0] || (await browser.newPage());
  await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);

  const procs = await listBrowserProcesses();
  const names = (procs || "")
    .split("\n")
    .map((l) => l.split(" :: ")[0].trim())
    .filter(Boolean);
  console.log("--- 带 --user-data-dir 的浏览器进程名 ---");
  console.log([...new Set(names)].join(", ") || "(无)");
  const mine = (procs || "")
    .split("\n")
    .filter((l) => l.includes(dir))
    .map((l) => l.split(" :: ")[0].trim());
  console.log("--- 本探针自己的进程 ---");
  console.log(mine.join(", ") || "(无匹配)");

  const find = await runPowerShell(["-UserDataDir", dir, "-Action", "find"]);
  console.log("--- window.ps1 find ---");
  console.log(find);

  const restore = await runPowerShell(["-UserDataDir", dir, "-Action", "restore"]);
  console.log("--- window.ps1 restore ---");
  console.log(restore);

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
