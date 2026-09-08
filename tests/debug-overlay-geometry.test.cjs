const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  TRACK_GAP_SECONDS,
  normalizeRotation,
  parseAspectRatio,
  effectiveDisplayAspect,
  contentBoxFor,
  rotateRect,
  rotatePoint,
  rectToBoxPercent,
  pointToBoxPercent,
  trackSegments,
  groupTrackSegments,
} = require("../src/debug-overlay-geometry.ts");

const close = (a, b, eps = 0.0001, message) => assert.ok(Math.abs(a - b) <= eps, message ?? `期望 ${a} ≈ ${b}`);

test("normalizeRotation 归并到四档，异常角度按 0 处理", () => {
  assert.equal(normalizeRotation(0), 0);
  assert.equal(normalizeRotation(360), 0);
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation(450), 90);
  assert.equal(normalizeRotation(undefined), 0);
  assert.equal(normalizeRotation(null), 0);
  assert.equal(normalizeRotation("90"), 90);
  assert.equal(normalizeRotation(NaN), 0);
  assert.equal(normalizeRotation(45), 90); // 落在 45 边界归入 90
  assert.equal(normalizeRotation(315), 0);
});

test("parseAspectRatio 支持冒号与小数两种写法", () => {
  close(parseAspectRatio("16:9"), 16 / 9);
  close(parseAspectRatio("4:3"), 4 / 3);
  close(parseAspectRatio("1.7778"), 1.7778);
  assert.equal(parseAspectRatio(""), null);
  assert.equal(parseAspectRatio("abc"), null);
  assert.equal(parseAspectRatio("0:9"), null);
  assert.equal(parseAspectRatio(undefined), null);
});

test("effectiveDisplayAspect：DAR 优先于 SAR，rotation 90/270 互换宽高", () => {
  const base = { videoWidth: 1920, videoHeight: 1080 };
  close(effectiveDisplayAspect(base), 1920 / 1080);
  // DAR 覆盖编码宽高
  close(effectiveDisplayAspect({ ...base, displayAspectRatio: "4:3" }), 4 / 3);
  // 无 DAR 时用 SAR 修正：1920 宽、SAR 2:1 → 显示宽视作 3840
  close(effectiveDisplayAspect({ ...base, sampleAspectRatio: "2:1" }), (1920 * 2) / 1080);
  // DAR 优先于 SAR
  close(effectiveDisplayAspect({ ...base, displayAspectRatio: "4:3", sampleAspectRatio: "2:1" }), 4 / 3);
  // 竖屏录制：rotation 90 后显示宽高比取倒数
  close(effectiveDisplayAspect({ videoWidth: 1080, videoHeight: 1920, rotation: 90 }), 1920 / 1080);
  close(effectiveDisplayAspect({ ...base, rotation: 90 }), 1080 / 1920);
  close(effectiveDisplayAspect({ ...base, rotation: 180 }), 1920 / 1080);
  // 尺寸非法
  assert.equal(effectiveDisplayAspect({ videoWidth: 0, videoHeight: 1080 }), null);
  assert.equal(effectiveDisplayAspect({ videoWidth: 1920 }), null);
});

test("contentBoxFor 按 contain 计算，rotation 改变内容框形状", () => {
  const wide = contentBoxFor({ containerWidth: 1000, containerHeight: 600, videoWidth: 1920, videoHeight: 1080 });
  close(wide.width, 1000);
  close(wide.height, 1000 / (1920 / 1080));
  close(wide.left, 0);
  close(wide.top, (600 - wide.height) / 2);

  // 竖屏容器：上下留边变成左右留边
  const tall = contentBoxFor({ containerWidth: 600, containerHeight: 1000, videoWidth: 1920, videoHeight: 1080 });
  close(tall.height, 600 / (1920 / 1080));
  close(tall.width, 600);
  close(tall.left, 0);

  // rotation 90：有效宽高比取倒数，内容框从「宽」变「窄高」
  const rotated = contentBoxFor({ containerWidth: 1000, containerHeight: 600, videoWidth: 1920, videoHeight: 1080, rotation: 90 });
  close(rotated.width, 600 * (1080 / 1920));
  close(rotated.height, 600);
  close(rotated.left, (1000 - rotated.width) / 2);

  // 容器或视频尺寸非法时不猜，直接返回 null 让调用方不渲染
  assert.equal(contentBoxFor({ containerWidth: 0, containerHeight: 600, videoWidth: 1920, videoHeight: 1080 }), null);
  assert.equal(contentBoxFor({ containerWidth: 1000, containerHeight: 600, videoWidth: 0, videoHeight: 0 }), null);
});

test("rotateRect 三种角度的包围盒正确，且四次旋转回到原位", () => {
  const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
  // 用近似比较：1 - 0.2 - 0.4 这类十进制运算有浮点尾数，不能 deepEqual
  const turned90 = rotateRect(rect, 90);
  close(turned90.x, 0.2); close(turned90.y, 0.6);
  close(turned90.width, 0.4); close(turned90.height, 0.3);
  const turned180 = rotateRect(rect, 180);
  close(turned180.x, 0.6); close(turned180.y, 0.4);
  close(turned180.width, 0.3); close(turned180.height, 0.4);
  const turned270 = rotateRect(rect, 270);
  close(turned270.x, 0.4); close(turned270.y, 0.1);
  close(turned270.width, 0.4); close(turned270.height, 0.3);
  // 旋转后仍完整落在画面内
  for (const turned of [turned90, turned180, turned270]) {
    assert.ok(turned.x >= -1e-9 && turned.y >= -1e-9 && turned.x + turned.width <= 1 + 1e-9 && turned.y + turned.height <= 1 + 1e-9);
  }

  // 两次 90 等同于一次 180
  const twice = rotateRect(rotateRect(rect, 90), 90);
  close(twice.x, turned180.x); close(twice.y, turned180.y);
  close(twice.width, turned180.width); close(twice.height, turned180.height);
  // 四次 90 回到原样
  const quad = rotateRect(rotateRect(rotateRect(rotateRect(rect, 90), 90), 90), 90);
  close(quad.x, rect.x); close(quad.y, rect.y);
  close(quad.width, rect.width); close(quad.height, rect.height);
  // 90 与 270 互为逆
  const roundTrip = rotateRect(rotateRect(rect, 90), 270);
  close(roundTrip.x, rect.x); close(roundTrip.y, rect.y);
  assert.equal(rotateRect(rect, 0).x, rect.x);
});

test("rotatePoint 与 rotateRect 同向，退化矩形结果一致", () => {
  const point = { x: 0.25, y: 0.75 };
  for (const rotation of [0, 90, 180, 270]) {
    const asPoint = rotatePoint(point, rotation);
    const asRect = rotateRect({ x: point.x, y: point.y, width: 0, height: 0 }, rotation);
    close(asPoint.x, asRect.x, 0.0001, `rotation=${rotation}`);
    close(asPoint.y, asRect.y, 0.0001, `rotation=${rotation}`);
  }
  assert.deepEqual(rotatePoint({ x: 0.25, y: 0.75 }, 90), { x: 0.75, y: 0.75 });
});

test("rectToBoxPercent 输出百分比，非法矩形返回 null", () => {
  const percent = rectToBoxPercent({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 });
  assert.deepEqual(percent, { left: 10, top: 20, width: 30, height: 40 });
  const rotated = rectToBoxPercent({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, 90);
  close(rotated.left, 20); close(rotated.top, 60);
  close(rotated.width, 40); close(rotated.height, 30);
  // 绝不把 NaN / 零尺寸写进 style
  assert.equal(rectToBoxPercent({ x: NaN, y: 0.2, width: 0.3, height: 0.4 }), null);
  assert.equal(rectToBoxPercent({ x: 0.1, y: 0.2, width: 0, height: 0.4 }), null);
  assert.equal(rectToBoxPercent(null), null);
  const point = pointToBoxPercent({ x: 0.5, y: 0.25 });
  close(point.x, 50); close(point.y, 25);
  assert.equal(pointToBoxPercent({ x: NaN, y: 0.25 }), null);
});

test("trackSegments 只取指定轨道的球心，且按时间升序", () => {
  const frames = [
    { time: 0.2, detections: [{ classKey: "sports_ball", x: 0.2, y: 0.2, width: 0.02, height: 0.02, trackId: 1 }] },
    { time: 0.0, detections: [{ classKey: "sports_ball", x: 0.1, y: 0.1, width: 0.02, height: 0.02, trackId: 1 }] },
    { time: 0.1, detections: [{ classKey: "sports_ball", x: 0.9, y: 0.9, width: 0.02, height: 0.02, trackId: 2 }] },
  ];
  const segments = trackSegments(frames, 1);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].length, 2);
  close(segments[0][0].x, 0.11); // 球心 = x + width/2
  close(segments[0][1].x, 0.21); // 按 time 升序，与输入顺序无关
  // 传入 null/undefined 不炸
  assert.deepEqual(trackSegments(null, 1), []);
  assert.deepEqual(trackSegments(undefined), []);
});

test("trackSegments 不插值补点，跨空洞必须断段", () => {
  const frames = [
    { time: 0.0, detections: [{ classKey: "sports_ball", x: 0.1, y: 0.1, width: 0.02, height: 0.02, trackId: 1 }] },
    { time: 0.1, detections: [{ classKey: "sports_ball", x: 0.2, y: 0.2, width: 0.02, height: 0.02, trackId: 1 }] },
    // 中间 1.9 秒没有任何证据帧：绝不能连成一条直线糊过去
    { time: 2.0, detections: [{ classKey: "sports_ball", x: 0.8, y: 0.8, width: 0.02, height: 0.02, trackId: 1 }] },
  ];
  const segments = trackSegments(frames, 1);
  assert.equal(segments.length, 2, "时间跨度超过阈值必须断段");
  assert.equal(segments[0].length, 2);
  assert.equal(segments[1].length, 1);
  // 不插值：点数恒等于有真实证据的帧数
  const total = segments.reduce((sum, segment) => sum + segment.length, 0);
  assert.equal(total, 3);
  // 阈值可配置
  assert.equal(trackSegments(frames, 1, 5).length, 1);
  assert.equal(TRACK_GAP_SECONDS, 0.5);
});

test("trackSegments 忽略人物检测与坐标残缺的检测", () => {
  const frames = [
    { time: 0.0, detections: [{ classKey: "person", x: 0.1, y: 0.1, width: 0.2, height: 0.4, trackId: 3 }] },
    { time: 0.1, detections: [{ classKey: "sports_ball", x: NaN, y: 0.1, width: 0.02, height: 0.02, trackId: 1 }] },
    { time: 0.2, detections: [{ classKey: "sports_ball", x: 0.3, y: 0.3, width: 0.02, height: 0.02, trackId: 1 }] },
  ];
  const segments = trackSegments(frames, 1);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].length, 1, "只有坐标完整的球检测才算证据");
  close(segments[0][0].x, 0.31);
});

test("groupTrackSegments 按轨道分组，无轨道的球检测单独成组", () => {
  const frames = [
    { time: 0.0, detections: [{ classKey: "sports_ball", x: 0.1, y: 0.1, width: 0.02, height: 0.02, trackId: 2 }] },
    { time: 0.1, detections: [{ classKey: "sports_ball", x: 0.2, y: 0.2, width: 0.02, height: 0.02, trackId: 1 }] },
    { time: 0.2, detections: [{ classKey: "sports_ball", x: 0.3, y: 0.3, width: 0.02, height: 0.02 }] },
  ];
  const groups = groupTrackSegments(frames);
  assert.deepEqual(groups.map((group) => group.trackId), [1, 2, null]);
  groups.forEach((group) => assert.equal(group.segments.length, 1));
  assert.deepEqual(groupTrackSegments(null), []);
  assert.deepEqual(groupTrackSegments([{ time: 0, detections: [{ classKey: "person" }] }]), []);
});

test("端到端：竖屏视频的检测框经旋转后落进旋转后的内容框", () => {
  // 1080x1920 竖屏素材，display matrix rotation=90，播放器按矩阵旋转显示
  const box = contentBoxFor({ containerWidth: 800, containerHeight: 600, videoWidth: 1080, videoHeight: 1920, rotation: 90 });
  // 旋转后有效宽高比 1920/1080（横屏），容器 800x600 比它窄 → 宽度受限
  close(box.width, 800);
  close(box.height, 800 / (1920 / 1080));
  close(box.left, 0);
  close(box.top, (600 - box.height) / 2);
  // 编码坐标系里靠近左上角的框，经正 90 度 display matrix 后应跑到左下角
  const percent = rectToBoxPercent({ x: 0.05, y: 0.05, width: 0.1, height: 0.1 }, 90);
  close(percent.left, 5);
  close(percent.top, 85);
  assert.ok(percent.left + percent.width <= 100.0001, "旋转后的框不得超出内容框");
});

test("真实 rotation=90 素材：编码画面篮筐区域映射到 Chromium 显示位置", () => {
  // 2026-09-08 真机专项素材的编码帧中，目标篮筐位于横屏坐标 (0.38, 0.235)。
  // Chromium 应用 display matrix 后显示为竖屏，篮筐落在左侧、中下区域。
  const percent = rectToBoxPercent({ x: 0.38, y: 0.235, width: 0.083, height: 0.135 }, 90);
  close(percent.left, 23.5);
  close(percent.top, 53.7);
  close(percent.width, 13.5);
  close(percent.height, 8.3);
});

test("轨迹范围切换产生不同数据：当前候选只含其轨道，全部候选含所有轨道", () => {
  const frames = [
    { time: 0.0, detections: [{ classKey: "sports_ball", x: 0.1, y: 0.1, width: 0.02, height: 0.02, trackId: 1 }] },
    { time: 0.1, detections: [{ classKey: "sports_ball", x: 0.2, y: 0.2, width: 0.02, height: 0.02, trackId: 2 }] },
    { time: 0.2, detections: [{ classKey: "sports_ball", x: 0.3, y: 0.3, width: 0.02, height: 0.02, trackId: 1 }] },
  ];
  const current = trackSegments(frames, 1);
  const all = groupTrackSegments(frames);
  // 当前候选（trackId=1）只有 2 个点；全部候选有 3 个轨道点分属两条轨道
  const currentCount = current.reduce((sum, segment) => sum + segment.length, 0);
  const allCount = all.reduce((sum, group) => sum + group.segments.reduce((s, segment) => s + segment.length, 0), 0);
  assert.equal(currentCount, 2);
  assert.equal(allCount, 3);
  assert.equal(all.length, 2, "全部候选模式应暴露两条独立轨道，画面中轨迹数量与当前候选不同");
});

test("rectToBoxPercent 在 rotation 下把归一化框映射到显示内容框百分比", () => {
  const rotated = rectToBoxPercent({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, 90);
  assert.ok(rotated && rotated.left >= -1e-9 && rotated.top >= -1e-9 && rotated.left + rotated.width <= 100.0001 && rotated.top + rotated.height <= 100.0001, "旋转后框完全落在内容框内");
  // 不同 rotation 产出不同布局，证明叠加层随几何变化
  const noRotation = rectToBoxPercent({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, 0);
  assert.notDeepEqual(rotated, noRotation);
});

test("旋转窄框标签不逐字换行，真实轨迹线保持清晰可见", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");
  assert.match(css, /\.debug-hoop-region span \{[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.debug-track-line \{[^}]*stroke-width:\s*2;/s);
});
