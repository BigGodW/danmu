"use strict";

/**
 * 登录凭据的读取与导入。
 *
 * 独立成模块是为了避开循环依赖：``app.js`` 要引入 ``server.js``，
 * 而 ``server.js`` 又要用这里的函数去导入快手凭据。
 *
 * **为什么需要导入**：打包版与源码版的数据目录是分开的——
 *
 * - 源码运行时用项目根目录；
 * - 打包后用 ``userData/data``（装到 Program Files 写不进去）。
 *
 * 于是源码版扫码登录得到的 cookie / kww 不会出现在打包版的数据目录里，
 * 而快手的弹幕**必须**登录才能抓（匿名请求 ``websocketinfo`` 恒返回
 * ``result=2``），于是表现为「exe 版获取失败，npm start 正常」。
 */

const fs = require("fs");
const path = require("path");

/**
 * 从 JSON 文件里读快手凭据。
 *
 * 两种格式都支持：
 *
 * - 凭据文件（``ks_creds.json``）：``{ cookie, kww, user_agent }``
 * - 配置文件（``config.json``）：``{ kuaishou: { cookie, kww, ... } }``
 *
 * @param {string} filePath 文件路径
 * @returns {{cookie: string, kww: string, user_agent: string}}
 */
function readCredentialsFrom(filePath) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (!data || typeof data !== "object") return { cookie: "", kww: "", user_agent: "" };
    // 凭据文件：{ cookie, kww, ... }；配置文件：{ kuaishou: { cookie, kww } }
    const section = data.kuaishou && typeof data.kuaishou === "object" ? data.kuaishou : data;
    return {
      cookie: String(section.cookie || "").trim(),
      kww: String(section.kww || "").trim(),
      user_agent: String(section.room_user_agent || section.user_agent || "").trim(),
    };
  } catch {
    return { cookie: "", kww: "", user_agent: "" };
  }
}

/**
 * 在一个目录里找可用的快手凭据。
 *
 * @param {string} dir 目录
 * @returns {{cookie: string, kww: string, user_agent: string, source: string}|null}
 *   找不到返回 null
 */
function findCredentialsInDir(dir) {
  if (!dir) return null;
  // 规范化：用户可能填成 "E:/项目/node-danmu" 或 "E:\项目\node-danmu"，
  // 也可能带上多余的分隔符。统一成系统能识别的形式。
  const normalized = normalizeDir(dir);
  const candidates = [
    path.join(normalized, "ks_creds.json"),
    path.join(normalized, "config.json"),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const creds = readCredentialsFrom(candidate);
    if (!creds.cookie || !creds.kww) continue;
    return { ...creds, source: candidate };
  }
  return null;
}

/**
 * 规范化目录路径。
 *
 * 修掉这几类输入：
 *
 * - 混用分隔符（``E:/项目\\node-danmu``）；
 * - 重复分隔符（``E://项目//node-danmu``）；
 * - 首尾空白与引号。
 *
 * @param {string} dir 原始输入
 * @returns {string} 规范化后的路径
 */
function normalizeDir(dir) {
  let value = String(dir || "").trim();
  // 去掉可能存在的引号
  value = value.replace(/^["']|["']$/g, "").trim();
  if (!value) return "";
  // 统一分隔符后压掉重复的
  value = value.replace(/[\\/]+/g, path.sep);
  // 去掉结尾多余的分隔符（根目录除外）
  if (value.length > 3) value = value.replace(/[\\/]+$/, "");
  return path.normalize(value);
}

/**
 * 把凭据写进凭据文件。
 *
 * @param {string} credsFile 凭据文件路径
 * @param {{cookie: string, kww: string, user_agent?: string}} creds 凭据
 * @returns {boolean} 是否写入成功
 */
function writeCredentialsFile(credsFile, creds) {
  if (!credsFile) return false;
  try {
    fs.mkdirSync(path.dirname(credsFile), { recursive: true });
    fs.writeFileSync(
      credsFile,
      `${JSON.stringify(
        {
          cookie: creds.cookie || "",
          kww: creds.kww || "",
          user_agent: creds.user_agent || "",
          updated_at: Date.now() / 1000,
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  readCredentialsFrom,
  findCredentialsInDir,
  writeCredentialsFile,
  normalizeDir,
};
