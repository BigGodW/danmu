"use strict";

/**
 * 筛选导出：把事件按平台 / 类型过滤后输出 CSV 或 JSON。
 *
 * - CSV 使用 UTF-8 BOM（utf-8-sig），Excel 打开中文不乱码；
 * - 浏览器端走「另存为」对话框（File System Access API），
 *   服务端则提供直接下载与写入指定路径两种方式。
 */

const fs = require("fs");
const path = require("path");
const { PLATFORM_LABELS, EXPORT_KIND_LABELS } = require("./rooms");

/** 导出列定义（与页面上的类型胶囊保持一致）。 */
const EXPORT_COLUMNS = [
  "时间",
  "平台",
  "平台标识",
  "信息类型",
  "类型标识",
  "昵称",
  "内容",
  "Unix时间戳",
];

/** 把 Unix 时间戳格式化成「YYYY-MM-DD HH:MM:SS」。 */
function formatTime(stamp) {
  const date = new Date((Number(stamp) || 0) * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** 把事件转成导出用的一行。 */
function toRow(event) {
  const platform = event.platform || "";
  const kind = event.kind || "";
  return {
    时间: formatTime(event.timestamp),
    平台: PLATFORM_LABELS[platform] || platform,
    平台标识: platform,
    信息类型: EXPORT_KIND_LABELS[kind] || kind,
    类型标识: kind,
    昵称: event.nickname || "",
    内容: event.content || event.text || "",
    Unix时间戳: event.timestamp || "",
  };
}

/** CSV 字段转义：含逗号/引号/换行时用双引号包裹。 */
function csvEscape(value) {
  const text = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * 生成 CSV 文本。
 *
 * @param {object[]} rows 导出行（由 {@link toRow} 生成）
 * @returns {string} CSV 文本
 */
function toCsv(rows) {
  const lines = [EXPORT_COLUMNS.join(",")];
  for (const row of rows) {
    lines.push(EXPORT_COLUMNS.map((col) => csvEscape(row[col])).join(","));
  }
  return lines.join("\r\n");
}

/**
 * 渲染导出内容。
 *
 * @param {object[]} events 事件列表
 * @param {{format?: string}} [options] format: "csv" | "json"
 * @returns {{body: string, contentType: string, filename: string}}
 */
function render(events, options = {}) {
  const format = String(options.format || "csv").toLowerCase() === "json" ? "json" : "csv";
  const rows = (events || []).map(toRow);
  const stamp = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const tag = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}_${pad(
    stamp.getHours(),
  )}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;

  if (format === "json") {
    return {
      body: JSON.stringify(rows, null, 2),
      contentType: "application/json; charset=utf-8",
      filename: `弹幕事件_${tag}.json`,
    };
  }
  // 加 UTF-8 BOM，保证 Excel 打开中文不乱码
  return {
    body: `${String.fromCharCode(0xfeff)}${toCsv(rows)}`,
    contentType: "text/csv; charset=utf-8",
    filename: `弹幕事件_${tag}.csv`,
  };}

/**
 * 写入磁盘。
 *
 * @param {string} filePath 目标路径
 * @param {object[]} events 事件列表
 * @param {{format?: string}} [options]
 * @returns {{ok: boolean, path?: string, count?: number, error?: string}}
 */
function writeToFile(filePath, events, options = {}) {
  const format = String(options.format || "csv").toLowerCase() === "json" ? "json" : "csv";
  const suffix = format === "json" ? ".json" : ".csv";
  let target = String(filePath || "");
  if (!target) return { ok: false, error: "没有指定保存路径" };
  if (!target.toLowerCase().endsWith(suffix)) target += suffix;

  try {
    const rendered = render(events, { format });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, rendered.body, "utf-8");
    return { ok: true, path: target, count: events.length };
  } catch (err) {
    return { ok: false, error: `写入文件失败：${err.message}` };
  }
}

module.exports = { render, writeToFile, toCsv, toRow, formatTime, EXPORT_COLUMNS };
