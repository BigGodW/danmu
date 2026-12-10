"use strict";

/**
 * protobuf 协议加载。
 *
 * 快手、抖音的弹幕协议用 .proto 描述，这里用 protobufjs 在运行时加载，
 * 省去「生成静态 JS」这一步，也方便协议升级时只改 .proto 文件。
 */

const path = require("path");
const protobuf = require("protobufjs");

const { resolveResource } = require("../resources");

/**
 * proto 文件目录。
 *
 * 打包成 Electron app 后要指向解包目录（``app.asar.unpacked``）——
 * protobufjs 读的是真实文件。
 */
const PROTO_DIR = resolveResource("src", "platforms", "proto");

/** 缓存已加载的 root，避免重复解析。 */
const roots = new Map();

/**
 * 加载 .proto 文件并返回根节点。
 *
 * @param {string} fileName proto 文件名（相对 proto 目录）
 * @returns {protobuf.Root}
 */
function loadProto(fileName) {
  if (!roots.has(fileName)) {
    const root = protobuf.loadSync(path.join(PROTO_DIR, fileName));
    roots.set(fileName, root);
  }
  return roots.get(fileName);
}

/**
 * 取协议里的消息类型。
 *
 * @param {string} fileName proto 文件名
 * @param {string} typeName 全限定类型名，如 "KuaiShouPack.SocketMessage"
 * @returns {protobuf.Type}
 */
function lookupType(fileName, typeName) {
  return loadProto(fileName).lookupType(typeName);
}

/**
 * 取协议里的枚举值。
 *
 * @param {string} fileName proto 文件名
 * @param {string} enumName 枚举名，如 "KuaiShouPack.PayloadType"
 * @param {string} valueName 枚举项名，如 "CS_ENTER_ROOM"
 * @returns {number}
 */
function lookupEnum(fileName, enumName, valueName) {
  const root = loadProto(fileName);
  const values = root.lookupEnum(enumName).values;
  const value = values[valueName];
  if (value === undefined) throw new Error(`协议 ${fileName} 中没有枚举项 ${enumName}.${valueName}`);
  return value;
}

module.exports = { loadProto, lookupType, lookupEnum, PROTO_DIR };
