const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MANUAL_MIN_DURATION,
  beginManualAdd,
  manualGaps,
  snapManualStart,
  manualEndBounds,
  resolveManualEnd,
  adjustManualStartEdge,
  adjustManualEndEdge,
  manualAddRange,
  computeManualConflicts,
} = require("../src/manual-add-state.ts");

const close = (a, b, eps = 0.001) => assert.ok(Math.abs(a - b) <= eps, `期望 ${a} ≈ ${b}`);

// 固定夹具：30 秒视频，自动候选 [2,7]、手动片段 [12,16]。
// 灰区 = [0,2]、[7,12]、[16,30]。
const CLIPS = [
  { id: 1, name: "自动 1", start: 2, duration: 5, source: "automatic", reviewStatus: "confirmed_goal" },
  { id: 2, name: "手动 1", start: 12, duration: 4, source: "manual" },
];
const DURATION = 30;

test("beginManualAdd 进入等待起点阶段，起终点为空", () => {
  assert.deepEqual(beginManualAdd(), { phase: "waiting-start", start: null, end: null });
});

test("manualGaps 返回所有灰区，过滤不足最短时长的间隙", () => {
  assert.deepEqual(manualGaps(CLIPS, DURATION), [
    { start: 0, end: 2 },
    { start: 7, end: 12 },
    { start: 16, end: 30 },
  ]);
});

test("manualGaps 忽略软删除与误报片段（它们不再占用）", () => {
  const clips = [
    { id: 1, name: "自动", start: 2, duration: 5, source: "automatic", reviewStatus: "false_positive" },
    { id: 2, name: "手动", start: 12, duration: 4, source: "manual", isDeleted: true },
  ];
  assert.deepEqual(manualGaps(clips, 30), [{ start: 0, end: 30 }]);
});

test("manualGaps 把 manual-ball 旧候选当作占用（不是灰区）", () => {
  const clips = [{ id: 1, name: "旧篮球候选", start: 5, duration: 5, source: "manual-ball" }];
  assert.deepEqual(manualGaps(clips, 30), [
    { start: 0, end: 5 },
    { start: 10, end: 30 },
  ]);
});

test("snapManualStart 落在灰区内直接采用，并预留最短时长余量", () => {
  close(snapManualStart(1, CLIPS, DURATION), 1);
  close(snapManualStart(0, CLIPS, DURATION), 0);
  close(snapManualStart(1.9, CLIPS, DURATION), 1.8); // 2 - 0.2
  close(snapManualStart(8, CLIPS, DURATION), 8);
});

test("snapManualStart 落在片段上吸附到最近灰区边界", () => {
  close(snapManualStart(5, CLIPS, DURATION), 7); // 自动候选 [2,7]，最近边界 7
  close(snapManualStart(3, CLIPS, DURATION), 1.8); // 距 [0,2] 右边界更近
  close(snapManualStart(30, CLIPS, DURATION), 29.8); // 视频末尾吸附到 30 - 0.2
});

test("snapManualStart 无可用灰区时返回 null", () => {
  assert.equal(snapManualStart(5, [{ id: 1, name: "全占用", start: 0, duration: 30, source: "automatic" }], 30), null);
});

test("manualEndBounds 返回同灰区内的合法终点范围", () => {
  assert.deepEqual(manualEndBounds(1, CLIPS, DURATION), { minEnd: 1.2, maxEnd: 2 });
  assert.deepEqual(manualEndBounds(8, CLIPS, DURATION), { minEnd: 8.2, maxEnd: 12 });
  assert.equal(manualEndBounds(5, CLIPS, DURATION), null); // 落在片段上
});

test("resolveManualEnd 夹取终点，越界/过短/跨片段都收敛到边界", () => {
  close(resolveManualEnd(1, 1.5, CLIPS, DURATION).end, 1.5);
  close(resolveManualEnd(1, 100, CLIPS, DURATION).end, 2); // 灰区右边界
  close(resolveManualEnd(1, 1.0, CLIPS, DURATION).end, 1.2); // 最短时长
  assert.equal(resolveManualEnd(5, 8, CLIPS, DURATION).valid, false);
});

test("adjustManualStartEdge 把起点夹在灰区左边界与终点-最短时长之间", () => {
  close(adjustManualStartEdge(8, 12, 1, CLIPS, DURATION), 7);
  close(adjustManualStartEdge(8, 12, 9, CLIPS, DURATION), 9);
  close(adjustManualStartEdge(8, 12, 11.9, CLIPS, DURATION), 11.8); // 12 - 0.2
});

test("adjustManualEndEdge 把终点夹在起点+最短时长与灰区右边界之间", () => {
  close(adjustManualEndEdge(8, 12, 20, CLIPS, DURATION), 12);
  close(adjustManualEndEdge(8, 12, 10, CLIPS, DURATION), 10);
  close(adjustManualEndEdge(8, 12, 8.1, CLIPS, DURATION), 8.2); // 8 + 0.2
});

test("manualAddRange 返回四舍五入后的起终点与时长，未定则返回 null", () => {
  assert.deepEqual(manualAddRange({ phase: "confirming", start: 8, end: 10 }), { start: 8, end: 10, duration: 2 });
  assert.deepEqual(manualAddRange({ phase: "confirming", start: 8, end: 10.234 }), { start: 8, end: 10.234, duration: 2.234 });
  assert.equal(manualAddRange({ phase: "waiting-end", start: 8, end: null }), null);
  assert.equal(MANUAL_MIN_DURATION, 0.2);
});

test("computeManualConflicts 返回手动片段与自动候选的重叠区间", () => {
  const clips = [
    { id: "m1", name: "手动", start: 5, duration: 4, source: "manual" },
    { id: "a1", name: "自动", start: 7, duration: 5, source: "automatic" },
  ];
  assert.deepEqual(computeManualConflicts(clips, 30), [
    { manualClipId: "m1", automaticClipId: "a1", overlapStart: 7, overlapEnd: 9 },
  ]);
});

test("computeManualConflicts 忽略软删除、误报和 manual 之外的片段", () => {
  const clips = [
    { id: "m1", name: "手动", start: 5, duration: 4, source: "manual" },
    { id: "m2", name: "手动已删", start: 0, duration: 1, source: "manual", isDeleted: true },
    { id: "a1", name: "自动误报", start: 6, duration: 2, source: "automatic", reviewStatus: "false_positive" },
    { id: "b1", name: "手动篮球", start: 8, duration: 3, source: "manual-ball" },
  ];
  // 只有 m1 与 b1（manual-ball 也视作自动占用）重叠 [8,9]。
  assert.deepEqual(computeManualConflicts(clips, 30), [
    { manualClipId: "m1", automaticClipId: "b1", overlapStart: 8, overlapEnd: 9 },
  ]);
});

test("computeManualConflicts 无重叠或边界相接时返回空", () => {
  const adjacent = [
    { id: "m1", name: "手动", start: 2, duration: 3, source: "manual" },
    { id: "a1", name: "自动", start: 5, duration: 3, source: "automatic" },
  ];
  assert.deepEqual(computeManualConflicts(adjacent, 30), []);
  assert.deepEqual(computeManualConflicts([{ id: "m1", name: "手动", start: 2, duration: 3, source: "manual" }], 30), []);
});
