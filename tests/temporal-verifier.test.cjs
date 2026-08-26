const test = require("node:test");
const assert = require("node:assert/strict");
const metadata = require("../electron/vision/models/goal-temporal-motion.json");
const { FRAME_WIDTH, FRAME_HEIGHT, FRAME_COUNT, extractTemporalFeatures, scoreTemporalFeatures, temporalVerifierMetadata } = require("../electron/vision/temporal-verifier.cjs");

test("视觉时序特征从 24 帧灰度画面稳定生成", () => {
  const buffer = Buffer.alloc(FRAME_COUNT * FRAME_WIDTH * FRAME_HEIGHT, 80);
  for (let frame = 8; frame < 16; frame += 1) {
    const y = 60 + (frame - 8) * 8;
    for (let row = y; row < y + 12; row += 1) for (let x = 100; x < 124; x += 1) buffer[frame * FRAME_WIDTH * FRAME_HEIGHT + row * FRAME_WIDTH + x] = 220;
  }
  const features = extractTemporalFeatures(buffer);
  assert.equal(features.length, 163);
  assert.ok(features.some((value) => value > 0));
  assert.deepEqual(Array.from(extractTemporalFeatures(buffer)), Array.from(features));
});

test("ONNX 输出与训练脚本保存的校验样本一致", async () => {
  const result = await scoreTemporalFeatures(Float32Array.from(metadata.parityFixture.features));
  assert.ok(Math.abs(result.score - metadata.parityFixture.score) < 0.0002);
  assert.equal(result.mode, "shadow");
});

test("视觉时序模型元数据明确保持影子模式", () => {
  const model = temporalVerifierMetadata();
  assert.equal(model.mode, "shadow");
  assert.equal(model.modelType, "visual-temporal-motion-logistic");
  assert.ok(model.validationRecall >= 0.9);
  assert.ok(model.validationPrecision < 0.75);
});
