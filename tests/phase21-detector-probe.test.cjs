const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const script = path.join(root, "scripts", "run-phase21-detector-probe.py");
const originCommit = "4eb004437919f3667dce3d0a95575a510d763485";

function fixture(overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-phase21-probe-"));
  const model = path.join(directory, "best.pt");
  const image = path.join(directory, "frame.jpg");
  const manifest = path.join(directory, "manifest.json");
  fs.writeFileSync(model, "fake-pinned-weight");
  fs.writeFileSync(image, "fake-frame-for-contract-only");
  const body = {
    schemaVersion: 1,
    datasetId: "phase21-fake-development-v1",
    videoIdentity: "f".repeat(64),
    frames: [{ id: "frame-001", path: image, timeSeconds: 1.25 }],
    ...overrides,
  };
  fs.writeFileSync(manifest, JSON.stringify(body));
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(model)).digest("hex");
  return { directory, model, image, manifest, sha256 };
}

function runProbe(item, extra = []) {
  return spawnSync("python3", [
    script,
    "--model", item.model,
    "--expected-sha256", item.sha256,
    "--model-origin-commit", originCommit,
    "--manifest", item.manifest,
    "--device", "cpu",
    "--input-size", "1280",
    "--confidence", "0.05",
    "--iou", "0.7",
    "--batch", "4",
    ...extra,
  ], { encoding: "utf8" });
}

test("Phase 21 探针 validate-only 校验固定模型身份且不暴露帧路径", () => {
  const item = fixture();
  try {
    const result = runProbe(item, ["--validate-only"]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.valid, true);
    assert.equal(output.frameCount, 1);
    assert.equal(output.modelSha256, item.sha256);
    assert.equal(result.stdout.includes(item.image), false);
  } finally {
    fs.rmSync(item.directory, { recursive: true, force: true });
  }
});

test("Phase 21 探针拒绝错误模型哈希，不能加载未固定权重", () => {
  const item = fixture();
  try {
    item.sha256 = "0".repeat(64);
    const result = runProbe(item, ["--validate-only"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /模型 SHA256 不匹配/);
    assert.match(result.stderr, /expected=/);
    assert.match(result.stderr, /actual=/);
  } finally {
    fs.rmSync(item.directory, { recursive: true, force: true });
  }
});

test("Phase 21 探针拒绝重复帧身份与非法 crop", () => {
  const duplicate = fixture();
  try {
    const body = JSON.parse(fs.readFileSync(duplicate.manifest, "utf8"));
    body.frames.push({ ...body.frames[0] });
    fs.writeFileSync(duplicate.manifest, JSON.stringify(body));
    const result = runProbe(duplicate, ["--validate-only"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /帧 id 重复/);
  } finally {
    fs.rmSync(duplicate.directory, { recursive: true, force: true });
  }

  const invalidCrop = fixture();
  try {
    const body = JSON.parse(fs.readFileSync(invalidCrop.manifest, "utf8"));
    body.frames[0].crop = { x: 0, y: 0, width: 100.5, height: 100 };
    fs.writeFileSync(invalidCrop.manifest, JSON.stringify(body));
    const result = runProbe(invalidCrop, ["--validate-only"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /坐标与宽高必须是整数/);
  } finally {
    fs.rmSync(invalidCrop.directory, { recursive: true, force: true });
  }
});

test("Phase 21 探针拒绝可泄露路径的 datasetId 与非 SHA256 视频身份", () => {
  const invalidDataset = fixture({ datasetId: "/private/source/video" });
  try {
    const result = runProbe(invalidDataset, ["--validate-only"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /datasetId 仅允许/);
  } finally {
    fs.rmSync(invalidDataset.directory, { recursive: true, force: true });
  }

  const invalidIdentity = fixture({ videoIdentity: "not-a-video-sha" });
  try {
    const result = runProbe(invalidIdentity, ["--validate-only"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /videoIdentity 必须是 64 位十六进制 SHA256/);
  } finally {
    fs.rmSync(invalidIdentity.directory, { recursive: true, force: true });
  }
});

test("Phase 21 探针在导入推理依赖前拒绝覆盖已有报告", () => {
  const item = fixture();
  try {
    const output = path.join(item.directory, "report.json");
    fs.writeFileSync(output, "keep-me");
    const result = runProbe(item, ["--output", output]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /输出已存在，拒绝覆盖/);
    assert.equal(fs.readFileSync(output, "utf8"), "keep-me");
    assert.equal(result.stderr.includes("ultralytics"), false);
  } finally {
    fs.rmSync(item.directory, { recursive: true, force: true });
  }
});

test("Phase 21 探针帮助明确只做离线检测，不下载、不训练、不启用", () => {
  const result = spawnSync("python3", [script, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /不下载、不训练、不启用产品模型/);
  assert.match(result.stdout, /--expected-sha256/);
  assert.match(result.stdout, /--model-origin-commit/);
  assert.match(result.stdout, /--validate-only/);
});

test("Phase 21 探针将 Ultralytics 配置限制在自动清理的临时目录", () => {
  const source = fs.readFileSync(script, "utf8");
  assert.match(source, /TemporaryDirectory\(prefix="basketcut-phase21-ultralytics-"\)/);
  assert.match(source, /os\.environ\["YOLO_CONFIG_DIR"\] = runtime_dir/);
  assert.match(source, /os\.environ\.pop\("YOLO_CONFIG_DIR", None\)/);
});

test("Phase 21 探针显式固定颜色转换、letterbox、NMS 与原图坐标契约", () => {
  const source = fs.readFileSync(script, "utf8");
  assert.match(source, /agnostic_nms=False/);
  assert.match(source, /max_det=300/);
  assert.match(source, /"decodedArray": "BGR uint8"/);
  assert.match(source, /"modelColor": "RGB \(Ultralytics internal conversion\)"/);
  assert.match(source, /"resize": "Ultralytics letterbox"/);
  assert.match(source, /"outputCoordinates": "original source pixels xyxy"/);
});
