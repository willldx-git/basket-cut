const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isManualClip,
  isAutomaticClip,
  computeGaps,
  isPointInGap,
  findOverlaps,
  validateManualRange,
  MIN_DURATION,
} = require("../electron/manual-clip-rules.cjs");

// 构造片段辅助：source 手动/自动，可设 isDeleted / reviewStatus。
function autoClip(id, start, duration, extra = {}) {
  return { id, name: `auto-${id}`, start, duration, source: "automatic", eventTime: start + duration / 2, ...extra };
}
function manualClip(id, start, duration, extra = {}) {
  return { id, name: `manual-${id}`, start, duration, source: "manual", ...extra };
}

test("片段来源判定：manual 与 automatic/manual-ball 区分，软删除与误报不占用", () => {
  assert.equal(isManualClip(manualClip(1, 0, 1)), true);
  assert.equal(isManualClip(autoClip(1, 0, 1)), false);
  assert.equal(isAutomaticClip(autoClip(1, 0, 1)), true);
  assert.equal(isAutomaticClip({ id: 2, start: 0, duration: 1, source: "manual-ball" }), true);
  assert.equal(isAutomaticClip(manualClip(1, 0, 1)), false);
});

test("灰色间隙：无片段时整个视频为一个间隙", () => {
  assert.deepEqual(computeGaps([], 10), [{ start: 0, end: 10, duration: 10 }]);
});

test("灰色间隙：片段居中时前后各留一段间隙", () => {
  const gaps = computeGaps([autoClip("a", 3, 4)], 10);
  assert.deepEqual(gaps, [
    { start: 0, end: 3, duration: 3 },
    { start: 7, end: 10, duration: 3 },
  ]);
});

test("灰色间隙：相邻/重叠片段合并，不产生缝隙", () => {
  const gaps = computeGaps([autoClip("a", 2, 3), autoClip("b", 5, 3)], 10);
  assert.deepEqual(gaps, [
    { start: 0, end: 2, duration: 2 },
    { start: 8, end: 10, duration: 2 },
  ]);
  // 重叠片段合并后同样无缝隙
  const overlap = computeGaps([autoClip("a", 2, 3), autoClip("b", 4, 3)], 10);
  assert.deepEqual(overlap, [
    { start: 0, end: 2, duration: 2 },
    { start: 7, end: 10, duration: 3 },
  ]);
});

test("灰色间隙：片段覆盖到视频末尾时不产生尾部间隙", () => {
  const gaps = computeGaps([autoClip("a", 5, 5)], 10);
  assert.deepEqual(gaps, [{ start: 0, end: 5, duration: 5 }]);
});

test("灰色间隙：软删除与误报片段不占用，手动与有效候选占用", () => {
  const clips = [
    autoClip("del", 1, 2, { isDeleted: true }),
    autoClip("fp", 4, 2, { reviewStatus: "false_positive" }),
    autoClip("ok", 7, 2),
    manualClip("m", 0, 1),
  ];
  // 占用：m[0,1] + ok[7,9]；软删除[1,3]、误报[4,6] 均为灰
  const gaps = computeGaps(clips, 10);
  assert.deepEqual(gaps, [
    { start: 1, end: 7, duration: 6 },
    { start: 9, end: 10, duration: 1 },
  ]);
});

test("点在灰内：灰区内部与边界命中，片段上未命中", () => {
  const clips = [autoClip("a", 3, 4)]; // 灰 [0,3] 与 [7,10]
  assert.equal(isPointInGap(1, clips, 10), true);
  assert.equal(isPointInGap(3, clips, 10), true); // 紧贴左边界
  assert.equal(isPointInGap(7, clips, 10), true); // 紧贴右边界
  assert.equal(isPointInGap(5, clips, 10), false); // 片段内部
});

test("重叠判断：紧贴不算重叠，覆盖与跨片段算重叠", () => {
  const clips = [autoClip("a", 3, 2), autoClip("b", 7, 2)]; // [3,5] 与 [7,9]
  assert.equal(findOverlaps(5, 7, clips).length, 0); // 紧贴 [5,7] 落在两片段之间
  assert.equal(findOverlaps(1, 3, clips).length, 0); // 紧贴左边界
  assert.equal(findOverlaps(4, 6, clips).length, 1); // 覆盖 a
  assert.equal(findOverlaps(4, 8, clips).length, 2); // 跨 a 与 b
});

test("范围校验：合法灰区范围通过", () => {
  const clips = [autoClip("a", 3, 2)];
  assert.deepEqual(validateManualRange(0, 2.5, clips, 10), { valid: true });
});

test("范围校验：越界、反向、过短被拒绝", () => {
  const clips = [autoClip("a", 5, 1)];
  assert.equal(validateManualRange(-1, 1, clips, 10).valid, false);
  assert.equal(validateManualRange(1, 11, clips, 10).valid, false);
  assert.equal(validateManualRange(3, 3, clips, 10).valid, false); // 反向/零长
  assert.equal(validateManualRange(2, 1, clips, 10).valid, false); // 反向
  assert.equal(validateManualRange(1, 1.1, clips, 10).valid, false); // 0.1 秒过短
});

test("范围校验：最短 0.2 秒边界与浮点容差", () => {
  const clips = [autoClip("a", 5, 1)];
  assert.equal(validateManualRange(1, 1.2, clips, 10).valid, true); // 正好 0.2
  assert.equal(validateManualRange(1, 1.15, clips, 10).valid, false); // 0.15 过短
});

test("范围校验：覆盖黄色自动候选与淡蓝手动片段均拒绝", () => {
  const clips = [autoClip("a", 3, 2), manualClip("m", 7, 2)];
  assert.equal(validateManualRange(3.5, 4.5, clips, 10).valid, false); // 覆盖黄
  assert.equal(validateManualRange(7.5, 8.5, clips, 10).valid, false); // 覆盖蓝
});

test("范围校验：两端灰但中间跨片段必须拒绝", () => {
  // 灰 [0,3] 与 [5,10]，片段 [3,5]；选 [1,9] 两端都在灰内但中间跨片段
  const clips = [autoClip("a", 3, 2)];
  const result = validateManualRange(1, 9, clips, 10);
  assert.equal(result.valid, false);
  assert.ok(result.overlaps.length > 0);
});

test("范围校验：紧贴片段边界不算重叠，可添加", () => {
  const clips = [autoClip("a", 3, 2)]; // [3,5]
  assert.equal(validateManualRange(0, 3, clips, 10).valid, true); // 终点紧贴片段起点
  assert.equal(validateManualRange(5, 9, clips, 10).valid, true); // 起点紧贴片段终点
});

test("灰色间隙与片段占用完整覆盖视频且不重叠（不变量）", () => {
  const clips = [
    autoClip("a", 1, 2),
    manualClip("m", 4, 1.5),
    autoClip("b", 6, 3, { reviewStatus: "false_positive" }), // 不占用
    autoClip("c", 6, 3), // 占用 [6,9]
  ];
  const duration = 10;
  const gaps = computeGaps(clips, duration);
  // 合并所有区间（gap + 占用），应从 0 覆盖到 duration 且不重叠
  const occupied = [];
  for (const clip of clips.filter((c) => !c.isDeleted && c.reviewStatus !== "false_positive")) {
    occupied.push([Math.max(0, clip.start), Math.min(duration, clip.start + clip.duration)]);
  }
  const all = [...occupied, ...gaps.map((g) => [g.start, g.end])].sort((a, b) => a[0] - b[0]);
  assert.equal(all[0][0], 0);
  assert.equal(all[all.length - 1][1], duration);
  for (let i = 1; i < all.length; i += 1) {
    assert.ok(all[i][0] >= all[i - 1][1] - 0.001, `区间 ${i} 与前一区间重叠`);
  }
  // 时长累加等于视频总长（允许 0.001 误差）
  const total = all.reduce((sum, r) => sum + (r[1] - r[0]), 0);
  assert.ok(Math.abs(total - duration) < 0.01, `覆盖总长 ${total} != ${duration}`);
});

test("MIN_DURATION 与既有 clip-rules 一致（0.2 秒）", () => {
  const { MIN_DURATION: existing } = require("../electron/clip-rules.cjs");
  assert.equal(MIN_DURATION, existing);
});
