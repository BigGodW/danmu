"use strict";

/**
 * 决定性验证：
 * 1) 打包版回退到系统 Edge 时，profile 是否被正确使用；
 * 2) window.ps1 能否找到 Edge 窗口（修复前只认 chrome.exe）。
 *
 * 全程在浏览器存活期间完成，进程匹配用叶子名（无路径转义歧义）。
 *
 * 用法：node tools/probe-final-verify.js
 */

const { execFile } = require("child_process");
const path = require("path");
const os = require("os");

const PS_SCRIPT = path.resolve(__dirname, "..", "src", "platforms", "window.ps1");

function ps(script) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 30000, windowsHide: true },
      (err, stdout) => resolve(String(stdout || "").trim()),
    );
  });
}

function runPs1(args) {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PS_SCRIPT, ...args],
      { timeout: 30000, windowsHide: true },
      (err, stdout, stderr) =>
        resolve({ out: String(stdout || "").trim(), err: String(stderr || "").trim() }),
    );
  });
}

async function main() {
  const { chromium } = require("playwright");
  const { buildLaunchOptions } = require("../src/platforms/browser");
  const leaf = `probe_final_${Date.now()}`;
  const dir = path.join(os.tmpdir(), leaf);

  console.log("=== 模拟打包版回退到系统 Edge 的场景 ===");
  console.log("profile:", dir);
  console.log("args:", JSON.stringify(buildLaunchOptions(false, { width: 1440, height: 900 }, "msedge").args));

  const browser = await chromium.launchPersistentContext(dir, {
    ...buildLaunchOptions(false, { width: 1440, height: 900 }, "msedge"),
  });
  const page = browser.pages()[0] || (await browser.newPage());
  await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);

  // 1) profile 是否被使用
  const procs = await ps(
    `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and $_.CommandLine -like '*${leaf}*' } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name }`,
  );
  const lines = procs.split("\n").filter(Boolean);
  console.log("\n[1] 使用指定 profile 的进程:", lines.length, "个",
    lines.length ? `(${[...new Set(lines.map((l) => l.split("|")[1]))].join(",")})` : "");
  console.log(lines.length ? "    ✓ profile 被正确使用" : "    ✗ profile 未被使用");

  // 2) window.ps1 能否找到窗口
  const find = await runPs1(["-UserDataDir", dir, "-Action", "find"]);
  console.log("\n[2] window.ps1 find   ->", find.out, find.err ? `stderr:${find.err}` : "");
  const restore = await runPs1(["-UserDataDir", dir, "-Action", "restore"]);
  console.log("    window.ps1 restore->", restore.out, restore.err ? `stderr:${restore.err}` : "");

  // 3) 凭据是否能拿到
  const cookies = await browser.cookies();
  const ks = cookies.filter((c) => c.domain.includes("kuaishou"));
  const kww = await page.evaluate(() => {
    try {
      const s = window.kwpsec;
      if (!s || typeof s.getData !== "function") return "";
      return s.getData() || "";
    } catch (e) {
      return "";
    }
  });
  console.log("\n[3] kuaishou cookie 数:", ks.length, "| 含 userId:", ks.some((c) => c.name === "userId"));
  console.log("    kww 长度:", String(kww || "").length);

  await browser.close().catch(() => {});
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
