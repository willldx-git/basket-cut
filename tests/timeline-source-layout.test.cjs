const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MIN_VISIBLE_SECONDS,
  MAX_VISIBLE_SECONDS,
  clampVisibleSeconds,
  clampScrollLeft,
  defaultSourceViewport,
  zoomViewport,
  timeToX,
  xToTime,
  buildSourceBlocks,
  occupyingSourceClips,
  visibleSourceBlocks,
} = require("../src/timeline-source-layout.ts");

const close = (a, b, eps = 0.001) => assert.ok(Math.abs(a - b) <= eps, `期望 ${a} ≈ ${b}`);

test("可视时长范围：2～300 秒，短于 2 秒显示实际长度", () => {
  assert.equal(clampVisibleSeconds(400, 500), 300);
  assert.equal(clampVisibleSeconds(1, 500), 2);
  assert.equal(clampVisibleSeconds(300, 10), 10); // 视频 10 秒上限即 10
  assert.equal(clampVisibleSeconds(2, 1.5), 1.5); // 视频不足 2 秒固定实际长度
  assert.equal(clampVisibleSeconds(300, 1.5), 1.5);
});

test("横向滚动边界：不越过视频末尾，短视口可滚到末尾", () => {
  assert.equal(clampScrollLeft(50, 300, 500), 50);
  assert.equal(clampScrollLeft(250, 300, 500), 200); // 500-300=200 上限
  assert.equal(clampScrollLeft(-5, 300, 500), 0);
  assert.equal(clampScrollLeft(100, 500, 500), 0); // 视频=视口时不可滚
});

test("默认视口：从头显示 min(视频时长, 300 秒)", () => {
  assert.deepEqual(defaultSourceViewport(500), { visibleSeconds: 300, scrollLeft: 0 });
  assert.deepEqual(defaultSourceViewport(10), { visibleSeconds: 10, scrollLeft: 0 });
  assert.deepEqual(defaultSourceViewport(1.5), { visibleSeconds: 1.5, scrollLeft: 0 });
});

test("缩放围绕锚点时间，保持锚点相对位置不变", () => {
  const current = { visibleSeconds: 100, scrollLeft: 200 }; // 视口 [200,300]
  const anchor = 250; // 视口内 50% 处
  const zoomed = zoomViewport(current, 500, 2, anchor); // 放大一倍 → 50 秒
  assert.equal(zoomed.visibleSeconds, 50);
  // 锚点新视口内相对位置仍 50%：scrollLeft = 250 - 0.5*50 = 225
  close(zoomed.scrollLeft, 225);
  close((anchor - zoomed.scrollLeft) / zoomed.visibleSeconds, 0.5);
});

test("无锚点时围绕视口中心缩放", () => {
  const current = { visibleSeconds: 100, scrollLeft: 200 }; // 中心 250
  const zoomed = zoomViewport(current, 500, 2, null);
  assert.equal(zoomed.visibleSeconds, 50);
  close(zoomed.scrollLeft, 225); // 250 - 0.5*50
});

test("缩放不改变片段固定起点（仅视口变化），且 clamp 到边界", () => {
  const current = { visibleSeconds: 300, scrollLeft: 0 };
  const zoomed = zoomViewport(current, 500, 0.5, 0); // 缩小 → 可视 600 → clamp 300
  assert.equal(zoomed.visibleSeconds, 300);
  assert.equal(zoomed.scrollLeft, 0);
});

test("时间↔像素映射：往返一致，视口左右缘对应边界时间", () => {
  const scrollLeft = 120;
  const visibleSeconds = 60;
  const width = 600;
  assert.equal(timeToX(120, scrollLeft, visibleSeconds, width), 0); // 左缘
  assert.equal(timeToX(180, scrollLeft, visibleSeconds, width), 600); // 右缘
  const t = 150;
  close(xToTime(timeToX(t, scrollLeft, visibleSeconds, width), scrollLeft, visibleSeconds, width), t);
});

test("像素映射：容器宽度为 0 时不产生 NaN（防御）", () => {
  assert.ok(Number.isFinite(timeToX(10, 0, 60, 0)));
  assert.ok(Number.isFinite(xToTime(0, 0, 60, 0)));
});

test("常量：2 秒下限 / 300 秒上限", () => {
  assert.equal(MIN_VISIBLE_SECONDS, 2);
  assert.equal(MAX_VISIBLE_SECONDS, 300);
});

// ===== 三色分块 buildSourceBlocks / visibleSourceBlocks =====

const autoClip = (id, start, duration, extra = {}) => ({ id, name: `auto-${id}`, start, duration, source: "automatic", ...extra });
const manualClip = (id, start, duration, extra = {}) => ({ id, name: `manual-${id}`, start, duration, source: "manual", ...extra });

test("三色分块：无片段时整个视频为一个灰色块", () => {
  assert.deepEqual(buildSourceBlocks([], 10), [{ kind: "gap", start: 0, duration: 10 }]);
});

test("三色分块：黄/蓝片段与灰区正确切分，无重叠无缝隙", () => {
  const blocks = buildSourceBlocks([autoClip("a", 2, 3), manualClip("m", 6, 2)], 10);
  assert.deepEqual(blocks, [
    { kind: "gap", start: 0, duration: 2 },
    { kind: "automatic", start: 2, duration: 3, clipId: "a", name: "auto-a" },
    { kind: "gap", start: 5, duration: 1 },
    { kind: "manual", start: 6, duration: 2, clipId: "m", name: "manual-m" },
    { kind: "gap", start: 8, duration: 2 },
  ]);
});

test("三色分块：软删除与误报片段退为灰色", () => {
  const blocks = buildSourceBlocks([
    autoClip("del", 1, 2, { isDeleted: true }),
    autoClip("fp", 4, 2, { reviewStatus: "false_positive" }),
    autoClip("ok", 7, 2),
  ], 10);
  // del[1,3] 与 fp[4,6] 均退灰，只有 ok[7,9] 是 automatic
  const automatic = blocks.filter((b) => b.kind === "automatic");
  assert.deepEqual(automatic, [{ kind: "automatic", start: 7, duration: 2, clipId: "ok", name: "auto-ok" }]);
  assert.equal(blocks.filter((b) => b.kind === "gap").length, 2); // [0,7] 与 [9,10]
});

test("三色分块：分块完整覆盖视频且不重叠（不变量）", () => {
  const clips = [autoClip("a", 1, 2), manualClip("m", 4, 1.5), autoClip("b", 6, 3)];
  const duration = 10;
  const blocks = buildSourceBlocks(clips, duration);
  assert.equal(blocks[0].start, 0);
  const last = blocks[blocks.length - 1];
  assert.ok(Math.abs(last.start + last.duration - duration) < 0.001);
  for (let i = 1; i < blocks.length; i += 1) {
    const prev = blocks[i - 1];
    assert.ok(blocks[i].start >= prev.start + prev.duration - 0.001, `块 ${i} 与前一块重叠`);
  }
});

test("可视分块：只返回视口附近的分块，含缓冲", () => {
  const blocks = buildSourceBlocks([autoClip("a", 10, 1), autoClip("b", 200, 1)], 400);
  const visible = visibleSourceBlocks(blocks, 100, 60, 60); // 视口 [100,160]，缓冲后 [40,220]
  // 落入 [40,220] 的块：gap[11,200]、b[200,201]、gap[201,400]；a[10,11] 在缓冲外被排除
  assert.equal(visible.length, 3);
  const clips = visible.filter((b) => b.clipId !== undefined);
  assert.deepEqual(clips.map((b) => b.clipId), ["b"]); // 只有 b 一个片段块
  assert.equal(visible[0].kind, "gap");
});

test("可视分块：缩放覆盖全片时返回所有块", () => {
  const blocks = buildSourceBlocks([autoClip("a", 10, 1), manualClip("m", 20, 1)], 30);
  assert.equal(visibleSourceBlocks(blocks, 0, 30, 0).length, blocks.length);
});

// ── 0100：拖把手的邻居边界必须与渲染/后端同口径，误报片段不能形成「隐形墙」 ──
function rawClip(id, start, duration, extra = {}) {
  return { id, name: String(id), start, duration, source: "automatic", ...extra };
}

test("有效占用：误报与软删除都不挡路，手动片段始终占位", () => {
  const clips = [
    rawClip("a", 0, 2),
    rawClip("fp", 3, 2, { reviewStatus: "false_positive" }),
    rawClip("del", 6, 2, { isDeleted: true }),
    rawClip("m", 9, 2, { source: "manual" }),
    rawClip("ball", 12, 2, { source: "manual-ball" }),
    rawClip("fpball", 15, 2, { source: "manual-ball", reviewStatus: "false_positive" }),
  ];
  assert.deepEqual(occupyingSourceClips(clips).map((clip) => clip.id), ["a", "m", "ball"]);
});

test("有效占用：按 start 升序，且忽略零长/非法区间", () => {
  const clips = [rawClip("b", 8, 1), rawClip("a", 2, 1), rawClip("zero", 5, 0), rawClip("neg", 6, -1)];
  assert.deepEqual(occupyingSourceClips(clips).map((clip) => clip.id), ["a", "b"]);
});

test("有效占用：与 buildSourceBlocks 的渲染口径一致（误报不产生片段块）", () => {
  const clips = [rawClip("a", 0, 2), rawClip("fp", 5, 2, { reviewStatus: "false_positive" })];
  const rendered = buildSourceBlocks(clips, 12).filter((block) => block.clipId !== undefined);
  assert.deepEqual(rendered.map((block) => block.clipId), ["a"]);
  assert.deepEqual(occupyingSourceClips(clips).map((clip) => clip.id), ["a"]);
});

test("0104：贴齐片段不合并，保留独立块（各自名字/把手）", () => {
  // 两个 manual 片段首尾相接（a=[2,5], b=[5,8]）不得合并成一个块，
  // 否则 b 的 clipId/名字/把手全部消失，视觉上像「两段视频合并」。
  const blocks = buildSourceBlocks([manualClip("a", 2, 3), manualClip("b", 5, 3)], 10);
  const clips = blocks.filter((b) => b.clipId !== undefined);
  assert.deepEqual(clips.map((b) => b.clipId), ["a", "b"]);
  assert.deepEqual(clips.map((b) => b.start), [2, 5]);
  assert.deepEqual(clips.map((b) => b.duration), [3, 3]);
  // 仍完整覆盖 [0,10]、无重叠、无缝隙
  assert.equal(blocks[0].start, 0);
  const last = blocks[blocks.length - 1];
  assert.ok(Math.abs(last.start + last.duration - 10) < 0.001);
  for (let i = 1; i < blocks.length; i += 1) {
    assert.ok(blocks[i].start >= blocks[i - 1].start + blocks[i - 1].duration - 0.001);
  }
});

test("0104：真正重叠的片段仍合并（不产生叠加块）", () => {
  const blocks = buildSourceBlocks([manualClip("a", 2, 3), manualClip("b", 4, 3)], 10);
  const clips = blocks.filter((b) => b.clipId !== undefined);
  assert.deepEqual(clips.map((b) => b.clipId), ["a"]);
});
