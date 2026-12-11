"use strict";

/**
 * 定位 window.ps1 匹配失败的具体原因：
 * 打印 Edge 进程命令行里 --user-data-dir 的**原始值**，
 * 以及脚本里 target / full 的比较结果。
 */

const { execFile } = require("child_process");
const path = require("path");
const os = require("os");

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

async function main() {
  const { chromium } = require("playwright");
  const { buildLaunchOptions } = require("../src/platforms/browser");
  const leaf = `probe_dbg_${Date.now()}`;
  const dir = path.join(os.tmpdir(), leaf);

  const browser = await chromium.launchPersistentContext(dir, {
    ...buildLaunchOptions(false, { width: 1440, height: 900 }, "msedge"),
  });
  const page = browser.pages()[0] || (await browser.newPage());
  await page.goto("https://live.kuaishou.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);

  // 复刻 window.ps1 里的解析逻辑，逐段打印
  const script = `
$dir = '${dir.replace(/\\/g, "\\\\")}'
$target = ''
try { $target = [System.IO.Path]::GetFullPath($dir).TrimEnd('\\') } catch { Write-Output "TARGET-ERR" }
Write-Output ("target=[" + $target + "]")
$names = @('chrome.exe','msedge.exe','brave.exe','chromium.exe')
foreach ($name in $names) {
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='$name'")
  Write-Output ("name=$name count=" + $procs.Count)
  foreach ($proc in $procs) {
    $cmd = $proc.CommandLine
    if (-not $cmd) { continue }
    if ($cmd -notlike '*--user-data-dir=*') { continue }
    $matched = $false
    foreach ($part in ($cmd -split '\\s+')) {
      if ($part -like '--user-data-dir=*') {
        $value = $part.Substring(16).Trim('"')
        $full = ''
        try { $full = [System.IO.Path]::GetFullPath($value).TrimEnd('\\') } catch { }
        Write-Output ("  pid=" + $proc.ProcessId + " raw=[" + $value + "] full=[" + $full + "] eq=" + ($full -eq $target))
        if ($full -eq $target) { $matched = $true }
      }
    }
    if ($matched) { Write-Output ("  PID MATCH: " + $proc.ProcessId) }
  }
}
`;
  const out = await ps(script);
  console.log(out);

  await browser.close().catch(() => {});
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
