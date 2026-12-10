"use strict";

/**
 * 浏览器窗口的收起 / 恢复。
 *
 * 两条实现路径：
 * 1. **CDP**（首选）：``Browser.setWindowBounds`` 直接把窗口设为最小化，
 *    无需外部进程，跨平台可用；
 * 2. **PowerShell + Win32**（兜底）：负责「彻底隐藏」这种 CDP 不支持的
 *    动作，以及 CDP 失效时的最小化 / 恢复。
 */

const path = require("path");
const { execFile } = require("child_process");

const { resolveResource } = require("../resources");

/**
 * PowerShell 脚本路径。
 *
 * 打包成 Electron app 后脚本在 ``app.asar.unpacked`` 里——
 * PowerShell 读不了 asar 内的文件，必须走真实路径。
 */
const PS_SCRIPT = resolveResource("src", "platforms", "window.ps1");

/** 是否是 Windows 平台。 */
function isWindows() {
  return process.platform === "win32";
}

/**
 * 调用 PowerShell 脚本执行窗口操作。
 *
 * @param {string} action minimize | hide | restore | find
 * @param {string} userDataDir 浏览器 profile 目录
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
function runPowerShell(action, userDataDir) {
  return new Promise((resolve) => {
    if (!isWindows()) {
      resolve({ ok: false, error: "not-windows" });
      return;
    }
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        PS_SCRIPT,
        "-UserDataDir",
        path.resolve(userDataDir),
        "-Action",
        action,
      ],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout).trim() || "{}");
          resolve(parsed && typeof parsed.ok === "boolean" ? parsed : { ok: false, error: "bad-output" });
        } catch {
          resolve({ ok: false, error: "bad-output" });
        }
      },
    );
  });
}

/**
 * 用 CDP 把窗口最小化。
 *
 * @param {import('playwright').Page} page 页面对象
 * @returns {Promise<boolean>}
 */
async function minimizeViaCdp(page) {
  let session = null;
  try {
    session = await page.context().newCDPSession(page);
    const { windowId } = await session.send("Browser.getWindowForTarget");
    await session.send("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState: "minimized" },
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (session) await session.detach();
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 用 CDP 把窗口恢复到前台。
 *
 * @param {import('playwright').Page} page 页面对象
 * @returns {Promise<boolean>}
 */
async function restoreViaCdp(page) {
  let session = null;
  try {
    session = await page.context().newCDPSession(page);
    const { windowId } = await session.send("Browser.getWindowForTarget");
    await session.send("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState: "normal" },
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (session) await session.detach();
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 把浏览器窗口收进后台。
 *
 * @param {import('playwright').Page} page 页面对象
 * @param {string} userDataDir 浏览器 profile 目录
 * @param {string} mode minimize | hide | none
 * @returns {Promise<boolean>} 是否成功
 */
async function collapseWindow(page, userDataDir, mode = "minimize") {
  const value = String(mode || "minimize").toLowerCase();
  if (value === "none" || value === "off" || value === "false") return false;
  if (value !== "hide" && value !== "minimize") return collapseWindow(page, userDataDir, "minimize");

  if (value === "hide") {
    // 彻底隐藏只有 Win32 能做
    const result = await runPowerShell("hide", userDataDir);
    return Boolean(result.ok);
  }

  if (page && (await minimizeViaCdp(page))) return true;
  const fallback = await runPowerShell("minimize", userDataDir);
  return Boolean(fallback.ok);
}

/**
 * 把收起的窗口恢复到前台。
 *
 * @param {import('playwright').Page} page 页面对象（可为空）
 * @param {string} userDataDir 浏览器 profile 目录
 * @returns {Promise<boolean>}
 */
async function restoreWindow(page, userDataDir) {
  if (page && (await restoreViaCdp(page))) return true;
  const result = await runPowerShell("restore", userDataDir);
  return Boolean(result.ok);
}

module.exports = { collapseWindow, restoreWindow, minimizeViaCdp, restoreViaCdp, runPowerShell };
