const test = require("node:test");
const assert = require("node:assert/strict");
const { planClipRangeChange, isOccupyingClip } = require("../electron/clip-rules.cjs");

const clip = (id, start, duration, extra = {}) => ({ id, name: `片段${id}`, start, duration, source: "automatic", ...extra });

test("isOccupyingClip：软删除与误报片段不占用时间轴", () => {
  assert.equal(isOccupyingClip(clip("a", 0, 5)), true);
  assert.equal(isOccupyingClip(clip("b", 0, 5, { isDeleted: true })), false);
  assert.equal(isOccupyingClip(clip("c", 0, 5, { reviewStatus: "false_positive" })), false);
  assert.equal(isOccupyingClip(clip("d", 0, 5, { deleted: true })), false);
  // 手动片段即使被标误报也照常占用（与渲染侧 occupyingSourceClips 同口径）
  assert.equal(isOccupyingClip(clip("e", 0, 5, { source: "manual", reviewStatus: "false_positive" })), true);
});

test("邻居判定跳过误报片段：不再把两段视频合并", () => {
  // A(0-10) / B(10-15，误报，时间轴上根本不显示) / C(15-20)。
  // 0102 之前：C 的 previous 直接取数组下标的 B，把 C 的左把手拖到 10 会触发联动，
  // 把 B 缩短成零长 —— 表现为「两段视频被合并」与「时间轴出现空白」。
  const clips = [clip("a", 0, 10), clip("b", 10, 5, { reviewStatus: "false_positive" }), clip("c", 15, 5)];
  const plan = planClipRangeChange(clips, "c", { start: 10, duration: 10 }, 30);
  assert.equal(plan.status, "ready", "误报片段不占时间轴，C 应能自由拖到 10");
  assert.equal(plan.affected.length, 0, "不得联动任何相邻片段");
  assert.equal(plan.clips.find((item) => item.id === "b").duration, 5, "误报片段边界必须原样保留");
});

test("邻居判定跳过软删除片段", () => {
  const clips = [clip("a", 0, 10), clip("b", 10, 5, { isDeleted: true }), clip("c", 15, 5)];
  const plan = planClipRangeChange(clips, "c", { start: 10, duration: 10 }, 30);
  assert.equal(plan.status, "ready");
  assert.equal(plan.affected.length, 0);
});

test("源视频拖动禁止联动：越界直接 blocked，且不改动任何片段", () => {
  const clips = [clip("a", 0, 10), clip("b", 10, 5)];
  const plan = planClipRangeChange(clips, "b", { start: 8, duration: 7 }, 30, { allowNeighborShift: false });
  assert.equal(plan.status, "blocked");
  assert.match(plan.message, /已贴齐相邻片段/);
  // 被拒绝时返回的是原样快照，绝不能有半点改动
  assert.deepEqual(plan.clips.map((item) => [item.id, item.start, item.duration]), [["a", 0, 10], ["b", 10, 5]]);
  assert.equal(plan.affected.length, 0);
});

test("源视频拖动禁止联动：右侧越界同样 blocked", () => {
  const clips = [clip("a", 0, 10), clip("b", 10, 5)];
  const plan = planClipRangeChange(clips, "a", { start: 0, duration: 13 }, 30, { allowNeighborShift: false });
  assert.equal(plan.status, "blocked");
  assert.match(plan.message, /已贴齐相邻片段/);
  assert.deepEqual(plan.clips.map((item) => [item.id, item.start, item.duration]), [["a", 0, 10], ["b", 10, 5]]);
});

test("编辑页保持原有联动确认行为（默认允许联动）", () => {
  const clips = [clip("a", 0, 10), clip("b", 10, 5)];
  const plan = planClipRangeChange(clips, "b", { start: 8, duration: 7 }, 30);
  assert.equal(plan.status, "needs-confirmation");
  assert.equal(plan.affected.length, 1);
  assert.equal(plan.affected[0].id, "a");
  assert.equal(plan.affected[0].duration, 8, "左邻被联动缩短到 8");
});

test("联动右邻：end 越过右邻起点时右邻起点被推后", () => {
  const clips = [clip("a", 0, 10), clip("b", 10, 5)];
  const plan = planClipRangeChange(clips, "a", { start: 0, duration: 13 }, 30);
  assert.equal(plan.status, "needs-confirmation");
  assert.equal(plan.affected[0].id, "b");
  assert.equal(plan.affected[0].start, 13);
  assert.equal(plan.affected[0].duration, 2);
});

test("边界内调整不触发联动，直接 ready", () => {
  const clips = [clip("a", 0, 10), clip("b", 10, 5)];
  const plan = planClipRangeChange(clips, "b", { start: 12, duration: 3 }, 30, { allowNeighborShift: false });
  assert.equal(plan.status, "ready");
  assert.equal(plan.affected.length, 0);
  assert.equal(plan.clips.find((item) => item.id === "b").start, 12);
});

test("基础校验仍然生效：越出视频边界 / 长度过短", () => {
  const clips = [clip("a", 0, 10)];
  assert.equal(planClipRangeChange(clips, "a", { start: 0, duration: 40 }, 30).status, "blocked", "超出视频长度");
  assert.equal(planClipRangeChange(clips, "a", { start: 0, duration: 0.1 }, 30).status, "blocked", "短于 0.2 秒");
  assert.equal(planClipRangeChange(clips, "missing", { start: 0, duration: 5 }, 30).status, "blocked", "找不到片段");
});
