const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  FEEDBACK_SCHEMA_VERSION,
  buildSnapshotId,
  buildFeedbackSnapshot,
  writeFeedbackSnapshot,
  readFeedbackSnapshots,
  deleteFeedbackSnapshot,
} = require("../electron/feedback-snapshots.cjs");

function tmpUserData() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-feedback-"));
  return directory;
}

test("buildSnapshotId 对相同输入确定性可复现", () => {
  const a = buildSnapshotId({ candidateStableId: "v.automatic.1000.2", eventTime: 1, status: "confirmed_goal" });
  const b = buildSnapshotId({ candidateStableId: "v.automatic.1000.2", eventTime: 1, status: "confirmed_goal" });
  assert.equal(a, b);
  assert.ok(a.startsWith("v.automatic.1000.2-"));
});

test("buildFeedbackSnapshot 白名单化字段，丢弃未登记字段", () => {
  const snapshot = buildFeedbackSnapshot({
    candidateStableId: "v.automatic.1000.2",
    videoFingerprint: "oldfp",
    videoFingerprintV2: "newfp",
    source: "automatic",
    eventTime: 1,
    status: "confirmed_goal",
    reason: "ignored",
    hoopRegion: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
    surpriseField: "should-drop",
    nested: { deep: true },
  });
  assert.equal(snapshot.schemaVersion, FEEDBACK_SCHEMA_VERSION);
  assert.equal(snapshot.candidateStableId, "v.automatic.1000.2");
  assert.equal(snapshot.videoFingerprintV2, "newfp");
  assert.equal(snapshot.status, "confirmed_goal");
  assert.equal(snapshot.reason, undefined);
  assert.equal(snapshot.surpriseField, undefined);
  assert.equal(snapshot.nested, undefined);
});

test("buildFeedbackSnapshot 非误报状态丢弃 reason，误报状态补默认原因", () => {
  const confirmed = buildFeedbackSnapshot({ candidateStableId: "v.a.1.1", eventTime: 1, status: "confirmed_goal", reason: "x" });
  assert.equal(confirmed.reason, undefined);
  const fp = buildFeedbackSnapshot({ candidateStableId: "v.a.1.1", eventTime: 1, status: "false_positive" });
  assert.equal(fp.status, "false_positive");
  assert.equal(fp.reason, "未说明");
});

test("buildFeedbackSnapshot 无效 hoopRegion 回落 undefined", () => {
  const outOfRange = buildFeedbackSnapshot({ candidateStableId: "v.a.1.1", eventTime: 1, status: "confirmed_goal", hoopRegion: { x: 0.9, y: 0, width: 0.5, height: 0.2 } });
  assert.equal(outOfRange.hoopRegion, undefined);
  const valid = buildFeedbackSnapshot({ candidateStableId: "v.a.1.1", eventTime: 1, status: "confirmed_goal", hoopRegion: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } });
  assert.deepEqual(valid.hoopRegion, { x: 0.1, y: 0.1, width: 0.2, height: 0.2 });
});

test("buildFeedbackSnapshot missedGoal 始终为布尔", () => {
  const on = buildFeedbackSnapshot({ candidateStableId: "v.a.1.1", eventTime: 1, status: "confirmed_goal", missedGoal: true });
  assert.equal(on.missedGoal, true);
  const off = buildFeedbackSnapshot({ candidateStableId: "v.a.1.1", eventTime: 1, status: "confirmed_goal" });
  assert.equal(off.missedGoal, false);
});

test("buildFeedbackSnapshot algorithmTrack 白名单化逐帧检测", () => {
  const snapshot = buildFeedbackSnapshot({
    candidateStableId: "v.a.1.1",
    eventTime: 1,
    status: "confirmed_goal",
    algorithmTrack: [
      { time: 0.1, detections: [{ classKey: "sports_ball", confidence: 0.9, x: 0.1, y: 0.1, width: 0.05, height: 0.05, trackId: 2 }] },
      { time: NaN, detections: [] },
    ],
  });
  assert.equal(snapshot.algorithmTrack.length, 1);
  assert.equal(snapshot.algorithmTrack[0].time, 0.1);
  assert.equal(snapshot.algorithmTrack[0].detections[0].classKey, "sports_ball");
});

test("writeFeedbackSnapshot 落盘并可通过 readFeedbackSnapshots 读回", (context) => {
  const userData = tmpUserData();
  context.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const projectId = "proj-1";
  const written = writeFeedbackSnapshot(userData, projectId, {
    candidateStableId: "v.automatic.1000.2",
    videoFingerprintV2: "newfp",
    source: "automatic",
    eventTime: 1,
    status: "confirmed_goal",
    hoopRegion: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
  });
  assert.equal(written.projectId, projectId);
  assert.ok(fs.existsSync(path.join(userData, "feedback", projectId, `${written.id}.json`)));
  const list = readFeedbackSnapshots(userData, projectId);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, written.id);
});

test("writeFeedbackSnapshot 同一 id 不可覆盖（抛错）", (context) => {
  const userData = tmpUserData();
  context.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const projectId = "proj-2";
  const input = { candidateStableId: "v.automatic.5000.1", eventTime: 5, status: "confirmed_goal" };
  writeFeedbackSnapshot(userData, projectId, input);
  assert.throws(() => writeFeedbackSnapshot(userData, projectId, input), /不可覆盖/);
});

test("writeFeedbackSnapshot 缺少候选稳定标识时抛错", () => {
  const userData = tmpUserData();
  assert.throws(() => writeFeedbackSnapshot(userData, "proj-x", { eventTime: 1, status: "confirmed_goal" }), /缺少候选稳定标识/);
});

test("写入对非法 projectId 抛错，读取与删除容错不抛", () => {
  const userData = tmpUserData();
  // 写入必须拒绝，否则会落到 feedback 目录之外的位置
  assert.throws(() => writeFeedbackSnapshot(userData, undefined, { candidateStableId: "x", eventTime: 1, status: "confirmed_goal" }), /无效的反馈项目标识/);
  assert.throws(() => writeFeedbackSnapshot(userData, "", { candidateStableId: "x", eventTime: 1, status: "confirmed_goal" }), /无效的反馈项目标识/);
  // 读取/删除是幂等查询，脏输入返回空结果而不是把 UI 打崩
  assert.deepEqual(readFeedbackSnapshots(userData, ""), []);
  assert.equal(deleteFeedbackSnapshot(userData, "", "whatever"), false);
});

test("projectId 与快照 id 挡住路径穿越", () => {
  const userData = tmpUserData();
  const escaped = path.join(path.dirname(userData), "escaped-marker.json");
  for (const evil of ["../escaped-marker", "../../escaped-marker", "a/b", "..", "a\\b"]) {
    assert.throws(() => writeFeedbackSnapshot(userData, evil, { candidateStableId: "x", eventTime: 1, status: "confirmed_goal" }), /无效的反馈项目标识/, `projectId=${evil} 应当被拒绝`);
    assert.equal(deleteFeedbackSnapshot(userData, evil, "x-y"), false, `projectId=${evil} 删除应返回 false`);
  }
  // 越权删除：即便 projectId 合法，id 也不能爬出目录
  assert.equal(deleteFeedbackSnapshot(userData, "proj-safe", "../../escaped-marker"), false);
  assert.equal(fs.existsSync(escaped), false, "穿越写/删不得在 feedback 目录外留下痕迹");
});

test("同一候选重复提交不会留下互相矛盾的两条快照", () => {
  const userData = tmpUserData();
  const projectId = "proj-conflict";
  const base = { projectId, candidateStableId: "vid.automatic.1000.3", eventTime: 1, videoFingerprintV2: "vid" };
  const first = writeFeedbackSnapshot(userData, projectId, { ...base, status: "false_positive", reason: "看错了" });
  assert.equal(first.status, "false_positive");
  // 改主意直接覆盖会被拒绝——快照不可原地改写（D-6）
  assert.throws(() => writeFeedbackSnapshot(userData, projectId, { ...base, status: "confirmed_goal" }), /已存在/);
  const list = readFeedbackSnapshots(userData, projectId);
  assert.equal(list.length, 1, "同一候选至多一份有效反馈");
  assert.equal(list[0].status, "false_positive", "旧结论保持不变，直到用户显式删除");
  // 正确路径：先删除再重新提交
  assert.equal(deleteFeedbackSnapshot(userData, projectId, first.id), true);
  const second = writeFeedbackSnapshot(userData, projectId, { ...base, status: "confirmed_goal" });
  assert.equal(second.status, "confirmed_goal");
  assert.equal(readFeedbackSnapshots(userData, projectId).length, 1);
});

test("快照 id 只由候选稳定标识决定，不受状态与时间字段影响", () => {
  const userData = tmpUserData();
  const a = buildSnapshotId({ candidateStableId: "vid.automatic.1000.3" });
  const b = buildSnapshotId({ candidateStableId: "vid.automatic.1000.3", status: "false_positive", eventTime: 9.9 });
  const c = buildSnapshotId({ candidateStableId: "vid.automatic.1000.4" });
  assert.equal(a, b, "同一候选的不同提交内容必须收敛到同一 id");
  assert.notEqual(a, c, "不同候选不得共用 id");
  assert.equal(userData.includes("undefined"), false);
});

test("手动添加片段（source=manual）不被归一成 automatic", () => {
  const userData = tmpUserData();
  const snapshot = buildFeedbackSnapshot({ source: "manual", candidateStableId: "vid.manual.5000.na", missedGoal: true, status: "confirmed_goal" });
  assert.equal(snapshot.source, "manual", "manual 是 D-9 漏检语义的载体，不能与 automatic 合并");
  assert.equal(snapshot.missedGoal, true);
  const automatic = buildFeedbackSnapshot({ source: "automatic", candidateStableId: "vid.automatic.5000.na" });
  assert.equal(automatic.source, "automatic");
  assert.equal(automatic.missedGoal, false);
  assert.equal(userData.includes("undefined"), false);
});

test("事件时间缺失或非数值时不落假值", () => {
  const missing = buildFeedbackSnapshot({ candidateStableId: "vid.manual.0.na", status: "confirmed_goal" });
  assert.equal("eventTime" in missing, false, "手动片段没有事件时间，应缺字段而不是写 0 或 NaN");
  const nan = buildFeedbackSnapshot({ candidateStableId: "vid.manual.0.na", eventTime: Number("abc"), status: "confirmed_goal" });
  assert.equal("eventTime" in nan, false);
  assert.doesNotThrow(() => JSON.stringify(nan), "NaN 会变成 null，序列化前必须已剔除");
});

test("篮筐区域负值坐标被拒绝", () => {
  assert.equal(buildFeedbackSnapshot({ candidateStableId: "x", hoopRegion: { x: -0.1, y: 0.2, width: 0.3, height: 0.2 } }).hoopRegion, undefined);
  assert.equal(buildFeedbackSnapshot({ candidateStableId: "x", hoopRegion: { x: 0.1, y: -0.05, width: 0.3, height: 0.2 } }).hoopRegion, undefined);
  assert.notEqual(buildFeedbackSnapshot({ candidateStableId: "x", hoopRegion: { x: 0.1, y: 0.2, width: 0.3, height: 0.2 } }).hoopRegion, undefined);
});

test("readFeedbackSnapshots 顺序稳定，且按创建时间升序", () => {
  const userData = tmpUserData();
  const projectId = "proj-order";
  // 直接落盘，制造确定且互不相同的 createdAt，绕开同毫秒写入的歧义
  const directory = path.join(userData, "feedback", projectId);
  fs.mkdirSync(directory, { recursive: true });
  const stamps = ["2026-09-05T02:00:00.000Z", "2026-09-05T01:00:00.000Z", "2026-09-05T03:00:00.000Z"];
  stamps.forEach((createdAt, index) => {
    fs.writeFileSync(path.join(directory, `snap-${index}.json`), JSON.stringify({ id: `snap-${index}`, candidateStableId: `vid-${index}`, createdAt }));
  });
  const listed = readFeedbackSnapshots(userData, projectId);
  assert.deepEqual(listed.map((item) => item.createdAt), [stamps[1], stamps[0], stamps[2]], "必须按创建时间升序");
  // 同一批数据重复读取，顺序不得抖动（readdirSync 顺序不保证跨平台一致）
  const again = readFeedbackSnapshots(userData, projectId);
  assert.deepEqual(again.map((item) => item.id), listed.map((item) => item.id));
});

test("readFeedbackSnapshots 对不存在目录返回空数组", () => {
  const userData = tmpUserData();
  assert.deepEqual(readFeedbackSnapshots(userData, "no-such-project"), []);
});

test("deleteFeedbackSnapshot 删除后不可读回", (context) => {
  const userData = tmpUserData();
  context.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const projectId = "proj-3";
  const written = writeFeedbackSnapshot(userData, projectId, { candidateStableId: "v.a.9.9", eventTime: 9, status: "false_positive", reason: "net_motion" });
  assert.equal(deleteFeedbackSnapshot(userData, projectId, written.id), true);
  assert.equal(deleteFeedbackSnapshot(userData, projectId, written.id), false);
  assert.equal(readFeedbackSnapshots(userData, projectId).length, 0);
});

test("readFeedbackSnapshots 容忍目录中的损坏 JSON", (context) => {
  const userData = tmpUserData();
  context.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const projectId = "proj-4";
  const dir = path.join(userData, "feedback", projectId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "broken.json"), "{not valid json", "utf8");
  writeFeedbackSnapshot(userData, projectId, { candidateStableId: "v.a.1.1", eventTime: 1, status: "confirmed_goal" });
  const list = readFeedbackSnapshots(userData, projectId);
  assert.equal(list.length, 1);
});

// ---- 阻塞项 4：恢复结构化误报原因（原因透传 + 重复提交保护）----

test("buildFeedbackSnapshot 透传结构化误报原因，不写死兜底文案", () => {
  const snapshot = buildFeedbackSnapshot({ candidateStableId: "v.a.3.2", source: "automatic", eventTime: 3, status: "false_positive", reason: "wrong_track" });
  assert.equal(snapshot.status, "false_positive");
  assert.equal(snapshot.reason, "wrong_track", "误报原因必须由结构化选择流程确认后透传");
  // confirmed_goal 不应携带原因（原因仅属于误报语义）
  const confirmed = buildFeedbackSnapshot({ candidateStableId: "v.a.3.2", source: "automatic", eventTime: 3, status: "confirmed_goal" });
  assert.equal(confirmed.reason, undefined);
});

test("同一候选重复提交反馈会被拒绝（单份不可变快照）", (context) => {
  const userData = tmpUserData();
  context.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const projectId = "proj-dup";
  const base = { candidateStableId: "v.a.7.7", source: "automatic", eventTime: 7, status: "confirmed_goal" };
  const first = writeFeedbackSnapshot(userData, projectId, base);
  assert.ok(first.id);
  // 先标误报再点确认：同一候选稳定标识，必须报“已存在”，不得留下两条矛盾快照
  assert.throws(() => writeFeedbackSnapshot(userData, projectId, { ...base, status: "false_positive", reason: "net_motion" }), /已存在/);
  const list = readFeedbackSnapshots(userData, projectId);
  assert.equal(list.length, 1, "同一候选至多一份有效反馈");
  assert.equal(list[0].status, "confirmed_goal");
});

test("手动片段漏检快照使用独立 feedbackIdentity 作为稳定标识", (context) => {
  const userData = tmpUserData();
  context.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const projectId = "proj-manual";
  const identity = "manual-stable-identity-xyz";
  const first = writeFeedbackSnapshot(userData, projectId, {
    candidateStableId: identity, source: "manual", status: "confirmed_goal", missedGoal: true,
    clipRange: { start: 12.169, end: 17.099 },
  });
  assert.equal(first.candidateStableId, identity);
  assert.equal(first.missedGoal, true);
  assert.equal(first.source, "manual");
  assert.deepEqual(first.clipRange, { start: 12.169, end: 17.099 });
  // 调整 start/duration 不影响 identity，重复提交被拒；不可变快照仍保留首次提交范围。
  assert.throws(() => writeFeedbackSnapshot(userData, projectId, {
    candidateStableId: identity, source: "manual", status: "confirmed_goal", missedGoal: true,
    clipRange: { start: 13, end: 16 },
  }), /已存在/);
  assert.deepEqual(readFeedbackSnapshots(userData, projectId)[0].clipRange, { start: 12.169, end: 17.099 });
});

test("clipRange 仅为手动漏检保留，非法或自动候选范围不会进入快照", () => {
  const manual = buildFeedbackSnapshot({
    candidateStableId: "manual-range", source: "manual", status: "confirmed_goal", missedGoal: true,
    clipRange: { start: 3.25, end: 5.75 },
  });
  assert.deepEqual(manual.clipRange, { start: 3.25, end: 5.75 });
  for (const clipRange of [
    { start: -1, end: 2 },
    { start: 2, end: 2 },
    { start: 3, end: 2 },
    { start: Number.NaN, end: 2 },
  ]) {
    assert.equal(buildFeedbackSnapshot({ candidateStableId: "bad-range", source: "manual", clipRange }).clipRange, undefined);
  }
  assert.equal(buildFeedbackSnapshot({
    candidateStableId: "automatic-range", source: "automatic", eventTime: 4,
    clipRange: { start: 1, end: 5 },
  }).clipRange, undefined);
});
