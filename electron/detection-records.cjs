const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * 检测记录存储（调试模式 M4）。
 *
 * 不可变性三条：
 * 1. 同一 runId 的记录只写一次，已存在就抛错，绝不覆盖（覆盖会让旧反馈凭空改换归属）。
 * 2. 先写临时文件再 rename：写入中断只留下 .tmp 残片，不会被读取函数当成完整记录。
 * 3. projectId / runId 都要过路径段白名单，挡住 `..` 与分隔符越界。
 *
 * 这里只存精简结构化记录（候选级 + 归属 + 配置摘要），不复制原视频、不导出片段、
 * 不存整段逐帧数据——帧级轨迹仍只在项目 detectionResult 里存一份。
 */

const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

function assertSafeSegment(value, label) {
  if (typeof value !== "string" || !value || value.length > 128 || value.includes("..") || !SAFE_SEGMENT.test(value)) {
    throw new Error(`无效的${label}`);
  }
  return value;
}

function recordsDir(userData, projectId) {
  return path.join(userData, "detection-runs", assertSafeSegment(projectId, "检测记录项目标识"));
}

function recordPath(userData, projectId, recordId) {
  return path.join(recordsDir(userData, projectId), `${assertSafeSegment(recordId, "检测记录标识")}.json`);
}

function atomicWriteJson(target, payload) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // 临时文件与最终文件同目录，保证 rename 是同一文件系统内的原子操作。
  const temp = path.join(path.dirname(target), `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`);
  try {
    fs.writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(temp, target);
  } catch (error) {
    // 写入失败就把残片删掉：宁可没有记录，也不留一个读出来像完整记录的文件。
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* 清理失败不影响主错误 */ }
    throw error;
  }
}

/**
 * 写入检测记录。只在检测成功完成后调用（record.status 由 buildDetectionRecord 固定为 complete）。
 * @returns {{ok: true, record: object} | {ok: false, reason: "exists", record: object}}
 */
function writeDetectionRecord(userData, projectId, record) {
  if (!record || typeof record !== "object") throw new Error("检测记录为空");
  if (record.status !== "complete") throw new Error("只允许写入状态为 complete 的检测记录");
  if (!/^dr-/.test(String(record.recordId ?? ""))) throw new Error("检测记录缺少合法记录标识");
  const target = recordPath(userData, projectId, record.recordId);
  if (fs.existsSync(target)) return { ok: false, reason: "exists", record };
  atomicWriteJson(target, record);
  return { ok: true, record };
}

function readDetectionRecords(userData, projectId) {
  let directory;
  try { directory = recordsDir(userData, projectId); } catch { return []; }
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    // 只认以 dr- 开头的 .json；临时残片（.tmp- 前缀）天然被排除，不会读成完整记录。
    .filter((name) => name.startsWith("dr-") && name.endsWith(".json"))
    .map((name) => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")); } catch { return null; }
    })
    .filter((record) => record && record.status === "complete")
    .sort((a, b) => String(a?.createdAt ?? "").localeCompare(String(b?.createdAt ?? "")) || String(a?.runId ?? "").localeCompare(String(b?.runId ?? "")));
}

function readDetectionRecord(userData, projectId, runId) {
  const records = readDetectionRecords(userData, projectId);
  return records.find((record) => record.runId === runId) ?? null;
}

function latestDetectionRecord(userData, projectId) {
  const records = readDetectionRecords(userData, projectId);
  return records.length ? records[records.length - 1] : null;
}

/** 供测试与诊断：统计当前残留的临时写入残片数量。正常应为 0。 */
function countTempArtifacts(userData, projectId) {
  let directory;
  try { directory = recordsDir(userData, projectId); } catch { return 0; }
  if (!fs.existsSync(directory)) return 0;
  return fs.readdirSync(directory).filter((name) => name.startsWith(".tmp-")).length;
}

module.exports = {
  recordsDir,
  recordPath,
  writeDetectionRecord,
  readDetectionRecords,
  readDetectionRecord,
  latestDetectionRecord,
  countTempArtifacts,
};
