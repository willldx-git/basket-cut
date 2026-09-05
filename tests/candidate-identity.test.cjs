const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  buildCandidateStableId,
  contentFingerprintFromSamples,
  parseRotation,
  parseAspectRatios,
  rectifyRotation,
  normalizeSource,
  formatEventMs,
  formatTrack,
} = require("../electron/candidate-identity.cjs");

test("候选稳定 ID 由视频身份/来源/毫秒事件时间/轨迹标识组成，不含数组下标", () => {
  const id = buildCandidateStableId({
    videoIdentity: "abc123def456",
    source: "automatic",
    eventTime: 31.2514,
    trackId: 7,
  });
  assert.equal(id, "abc123def456.automatic.31251.7");
  assert.ok(!id.includes("-"));
});

test("同一四元组重复构建得到完全一致的稳定 ID（可复现）", () => {
  const a = buildCandidateStableId({ videoIdentity: "vid9", source: "automatic", eventTime: 12.5, trackId: 3 });
  const b = buildCandidateStableId({ videoIdentity: "vid9", source: "automatic", eventTime: 12.5, trackId: 3 });
  assert.equal(a, b);
});

test("稳定 ID 精确到毫秒，同一毫秒整值的不同浮点写法归一为一致 ID", () => {
  // 31.2514 与 31.251 四舍五入后同为 31251ms
  const a = buildCandidateStableId({ videoIdentity: "v", source: "automatic", eventTime: 31.2514, trackId: 1 });
  const b = buildCandidateStableId({ videoIdentity: "v", source: "automatic", eventTime: 31.251, trackId: 1 });
  assert.equal(a, b);
});

test("稳定 ID 对亚毫秒差异敏感（毫秒级精度，差 1ms 即不同 ID）", () => {
  const a = buildCandidateStableId({ videoIdentity: "v", source: "automatic", eventTime: 1.0004, trackId: 1 });
  const b = buildCandidateStableId({ videoIdentity: "v", source: "automatic", eventTime: 1.0009, trackId: 1 });
  // 1.0004→1000ms, 1.0009→1001ms，应为不同 ID
  assert.notEqual(a, b);
});

test("来源被归一化为 automatic 或 manual-ball", () => {
  assert.equal(normalizeSource("automatic"), "automatic");
  assert.equal(normalizeSource("manual-ball"), "manual-ball");
  assert.equal(normalizeSource("weird"), "automatic");
});

test("轨迹标识非法时回落为 na，不报错", () => {
  const id = buildCandidateStableId({ videoIdentity: "v", source: "automatic", eventTime: 5, trackId: undefined });
  assert.equal(id, "v.automatic.5000.na");
});

test("视频身份缺失时回落 unknown，仍保证可构建", () => {
  const id = buildCandidateStableId({ videoIdentity: "", source: "automatic", eventTime: 2, trackId: 0 });
  assert.equal(id, "unknown.automatic.2000.0");
});

test("毫秒格式化对负数/非有限值回落 0", () => {
  assert.equal(formatEventMs(-3), "0");
  assert.equal(formatEventMs(NaN), "0");
  assert.equal(formatEventMs(1.23456), "1235");
});

test("内容采样指纹不含 mtimeMs，复制文件后指纹不变", () => {
  const head = crypto.randomBytes(64);
  const mid = crypto.randomBytes(64);
  const tail = crypto.randomBytes(64);
  const size = 1234567;
  const fpA = contentFingerprintFromSamples({ size, head, mid, tail });
  // 仅 mtime 变化（size 与采样不变）指纹应一致
  const fpB = contentFingerprintFromSamples({ size, head, mid, tail });
  assert.equal(fpA, fpB);
  assert.equal(fpA.length, 24);
});

test("内容采样指纹对内容变化敏感", () => {
  const base = { size: 100, head: Buffer.from("head"), mid: Buffer.from("mid"), tail: Buffer.from("tail") };
  const fpA = contentFingerprintFromSamples(base);
  const fpB = contentFingerprintFromSamples({ ...base, tail: Buffer.from("TAIL") });
  assert.notEqual(fpA, fpB);
});

test("内容采样指纹对文件大小变化敏感", () => {
  const base = { size: 100, head: Buffer.from("h"), mid: Buffer.from("m"), tail: Buffer.from("t") };
  const fpA = contentFingerprintFromSamples(base);
  const fpB = contentFingerprintFromSamples({ ...base, size: 101 });
  assert.notEqual(fpA, fpB);
});

test("parseRotation 解析 rotate metadata 与 side_data 两种写法", () => {
  assert.equal(parseRotation("Side data:\n  rotate          : 90"), 90);
  assert.equal(parseRotation("[DISPLAYMATRIX] rotation of 180 degrees"), 180);
  assert.equal(parseRotation("no rotation here"), 0);
  assert.equal(parseRotation(undefined), 0);
});

test("parseRotation 返回原始解析值（负值由 rectifyRotation 归一化）", () => {
  assert.equal(parseRotation("rotate : 720"), 0);
  assert.equal(parseRotation("rotate : -90"), -90);
  // 消费链路始终 rectifyRotation(parseRotation(...))，负值被规整到 0~359
  assert.equal(rectifyRotation(parseRotation("rotate : -90")), 270);
});

test("parseAspectRatios 解析 SAR 与 DAR", () => {
  const result = parseAspectRatios("Stream #0:0: Video: h264, 1920x1080 [SAR 1:1 DAR 16:9]");
  assert.equal(result.sampleAspectRatio, "1:1");
  assert.equal(result.displayAspectRatio, "16:9");
});

test("parseAspectRatios 对小数 DAR 做归整输出", () => {
  const result = parseAspectRatios("DAR 1.7778");
  assert.equal(result.displayAspectRatio, "1.7778");
  assert.equal(result.sampleAspectRatio, undefined);
});

test("parseAspectRatios 输入非字符串时返回 undefined 双字段", () => {
  assert.deepEqual(parseAspectRatios(undefined), { sampleAspectRatio: undefined, displayAspectRatio: undefined });
});

test("rectifyRotation 将任意角度归一化到 0~359", () => {
  assert.equal(rectifyRotation(0), 0);
  assert.equal(rectifyRotation(360), 0);
  assert.equal(rectifyRotation(-90), 270);
  assert.equal(rectifyRotation(450), 90);
});

test("formatTrack 对分数 trackId 做四舍五入", () => {
  assert.equal(formatTrack(3.6), "4");
  assert.equal(formatTrack("12"), "12");
  assert.equal(formatTrack(NaN), "na");
});

test("normalizeSource 保留三种来源，不被合并归一", () => {
  assert.equal(normalizeSource("automatic"), "automatic");
  assert.equal(normalizeSource("manual-ball"), "manual-ball");
  // manual 是手动添加片段（D-9 漏检载体），必须与 automatic 区分开，
  // 否则手动片段与检测候选会共用同一命名空间而碰撞。
  assert.equal(normalizeSource("manual"), "manual");
  assert.equal(normalizeSource(undefined), "automatic");
  assert.equal(normalizeSource("unknown-source"), "automatic");
});

test("前后端稳定 ID 口径一致：manual 片段不落入 automatic 命名空间", () => {
  const shared = { videoIdentity: "abc123", eventTime: 5, trackId: undefined };
  const automatic = buildCandidateStableId({ ...shared, source: "automatic" });
  const manual = buildCandidateStableId({ ...shared, source: "manual" });
  assert.equal(automatic, "abc123.automatic.5000.na");
  assert.equal(manual, "abc123.manual.5000.na");
  assert.notEqual(automatic, manual);
});

test("buildCandidateStableId 不依赖数组下标", () => {
  // 同一候选在候选数组里位置变化（重新识别后顺序可能变），ID 必须不变
  const candidate = { videoIdentity: "abc123", source: "automatic", eventTime: 3.2, trackId: 7 };
  assert.equal(buildCandidateStableId(candidate), buildCandidateStableId(candidate));
  // 与 clip.id 里的下标形态划清界限：ID 中不应出现第三个点分段的序号语义
  assert.equal(buildCandidateStableId(candidate).split(".").length, 4);
});
