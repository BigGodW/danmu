"use strict";

/**
 * 打包后的资源路径解析。
 *
 * 打包成 Electron app 后源码被塞进 ``app.asar``（一个虚拟归档），
 * 而**外部程序读不了 asar 里的文件**——本项目有两个这样的依赖：
 *
 * - ``window.ps1``：由 PowerShell 执行，必须是真实文件；
 * - ``.proto``：由 protobufjs 读取（Electron 打了 fs 补丁，能读 asar，
 *   但统一走这里更稳妥）。
 *
 * Electron 提供了 ``process.resourcesPath.app.asar.unpacked`` 作为解包目录，
 * 因此做法是：**需要外部程序访问的资源一律放进 unpacked**，
 * 打包配置里用 ``asarUnpack`` 声明。
 */

/** 是否运行在 Electron 打包环境。 */
function isPackaged() {
  return Boolean(process.resourcesPath && process.versions && process.versions.electron);
}

/**
 * 解析资源文件的真实路径。
 *
 * @param {...string} parts 相对项目根目录的路径片段
 * @returns {string} 绝对路径
 */
function resolveResource(...parts) {
  const relative = parts.join("/");
  const fs = require("fs");

  const candidates = [];
  // 打包后：优先用解包目录（外部程序可读）
  if (isPackaged() && process.resourcesPath) {
    candidates.push(
      require("path").join(process.resourcesPath, "app.asar.unpacked", relative),
    );
  }
  // 打包后：asar 内部（Electron 自己的 fs 能读）
  if (isPackaged() && process.resourcesPath) {
    candidates.push(require("path").join(process.resourcesPath, "app.asar", relative));
  }
  // 源码运行时
  candidates.push(require("path").join(__dirname, "..", relative));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 忽略 */
    }
  }
  // 都没找到时返回最可能的那个，调用方的报错信息更有参考价值
  return candidates[candidates.length - 1];
}

module.exports = { resolveResource, isPackaged };
