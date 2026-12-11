"use strict";

/**
 * 在浏览器存活期间验证 window.ps1 能否按 --user-data-dir 找到窗口。
 *
 * 用法：node tools/probe-win-match.js [channel]
 *   channel 省略 = Playwright 自带 Chromium；msedge = 系统 Edge
 *
 * 关键点：PowerShell 调用必须发生在浏览器进程还活着的时候，
 * 所以整个流程放在一个脚本里顺序执行，不跨进程。
 */

const { execFile } = require("child_process");
const path = require("path");
const os = require("os");

const PS_SCRIPT = path.resolve(__dirname, "..", "src", "platforms", "window.ps1");

function ps(args) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PS_SCRIPT, ...args],
      { timeout: 20000, windowsHide: true },
      (err, stdout, stderr) =>
        resolve({ out: String(stdout || "").trim(), err: String(stderr || "").trim() }),
    );
  });
}

function listAll() {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name + '|' + ($_.CommandLine -replace '\\|','/') }",
      ],
      { timeout: 20000, windowsHide: true },
      (err, stdout) => resolve(String(stdout || "").trim()),
    );
  });
}

async function main() {
  const channel = process.argv[2] || null;
  const { chromium } = require("playwright");
  const dir = path.join(os.tmpdir(), `probe_match_${channel || "bundled"}`);

  console.log("=== channel:", channel || "(自带 Chromium)", "===");
  console.log("profile:", dir);

  const opts = {
    headless: false,
    viewport: { width: 1440, height: 900 },
    args: ["--disable-blink-features=AutomationControlled"],
  };
  if (channel) opts.channel = channel;
  const browser = await chromium.launchPersistentContext(dir, opts);
  const page = browser.pages()[0] || (await browser.newPage());
  await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);

  const all = await listAll();
  const mine = all
    .split("\n")
    .filter((l) => l.includes(dir.replace(/\\/g, "/")))
    .map((l) => {
      const [pid, name] = l.split("|");
      return { pid, name };
    });
  console.log("探针自己的浏览器进程:", mine.map((m) => `${m.name}(${m.pid})`).join(", ") || "(无)");

  // 打印其中一条完整命令行，确认 --user-data-dir 的实际写法
  const full = all.split("\n").find((l) => l.includes(dir.replace(/\\/g, "/")));
  if (full) {
    const cmd = full.split("|").slice(2).join("|");
    const idx = cmd.indexOf("--user-data-dir");
    console.log("命令行片段:", idx >= 0 ? cmd.slice(idx, idx + 160) : "(未找到 --user-data-dir)");
  }

  const find = await ps(["-UserDataDir", dir, "-Action", "find"]);
  console.log("window.ps1 find   ->", find.out, find.err ? `stderr:${find.err}` : "");
  const restore = await ps(["-UserDataDir", dir, "-Action", "restore"]);
  console.log("window.ps1 restore->", restore.out, restore.err ? `stderr:${restore.err}` : "");

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
