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

test("feedbackDir 对非法 projectId 抛错", () => {
  const userData = tmpUserData();
  assert.throws(() => readFeedbackSnapshots(userData, ""), /无效的反馈项目标识/);
  assert.throws(() => writeFeedbackSnapshot(userData, undefined, { candidateStableId: "x", eventTime: 1, status: "confirmed_goal" }), /无效的反馈项目标识/);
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
