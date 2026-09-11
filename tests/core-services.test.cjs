const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCoreServices } = require("../electron/core-services.cjs");

function temporaryData(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-core-services-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function video(filePath, extra = {}) {
  return {
    path: filePath,
    name: path.basename(filePath),
    duration: 20,
    width: 1280,
    height: 720,
    fps: 30,
    fingerprint: "legacy",
    fingerprintV2: "content-v2",
    fingerprintVersion: "v2",
    rotation: 0,
    ...extra,
  };
}

test("核心服务要求显式注入绝对数据目录和视频解析能力", () => {
  assert.throws(() => createCoreServices({ dataDirectory: "relative", createVideoFile: async () => null }), /绝对数据目录/);
  assert.throws(() => createCoreServices({ dataDirectory: path.resolve("/tmp") }), /视频解析能力/);
});

test("项目服务通过注入的视频能力创建并恢复项目", async (context) => {
  const dataDirectory = temporaryData(context);
  const sourcePath = path.join(dataDirectory, "game.mp4");
  fs.writeFileSync(sourcePath, "video");
  const calls = [];
  const services = createCoreServices({
    dataDirectory,
    createVideoFile: async (filePath) => { calls.push(filePath); return video(filePath); },
  });
  const created = await services.projects.create(video(sourcePath));
  assert.equal(created.sourceStatus, "available");
  assert.equal(created.project.sourceVideo.fingerprintV2, "content-v2");
  const restored = await services.projects.loadCurrentHydrated();
  assert.equal(restored.project.id, created.project.id);
  assert.deepEqual(calls, [sourcePath, sourcePath]);
});

test("项目恢复区分空项目、源文件缺失和不可读文件", async (context) => {
  const dataDirectory = temporaryData(context);
  const services = createCoreServices({ dataDirectory, createVideoFile: async () => { throw new Error("bad codec"); } });
  assert.equal((await services.projects.hydrate(null)).sourceStatus, "empty");
  const missing = await services.projects.hydrate({ id: "p", sourceVideo: video(path.join(dataDirectory, "missing.mp4")) });
  assert.equal(missing.sourceStatus, "missing");
  const sourcePath = path.join(dataDirectory, "bad.mp4");
  fs.writeFileSync(sourcePath, "bad");
  const unreadable = await services.projects.hydrate({ id: "p", sourceVideo: video(sourcePath) });
  assert.equal(unreadable.sourceStatus, "unreadable");
  assert.equal(unreadable.error, "bad codec");
});

test("核心服务统一候选范围与反馈归属存储入口", async (context) => {
  const dataDirectory = temporaryData(context);
  const services = createCoreServices({ dataDirectory, createVideoFile: async (filePath) => video(filePath) });
  const clips = services.clips.normalizeAutomatic([{ eventTime: 5, score: 0.8 }], 20, { videoIdentity: "video-a" });
  assert.equal(clips[0].start, 2);
  assert.equal(clips[0].duration, 4);
  const feedback = services.feedback.submit({
    projectId: "project-a",
    candidateStableId: clips[0].candidateStableId,
    runId: "run-test-12345678",
    eventTime: 5,
    source: "automatic",
    status: "confirmed_goal",
  });
  assert.equal(feedback.attribution.reason, "record_missing");
  assert.equal(services.feedback.list("project-a").length, 1);
  assert.equal(services.feedback.delete({ projectId: "project-a", id: feedback.id }), true);
  assert.equal(services.feedback.list("project-a").length, 0);
});

test("任务控制器与检测记录共用注入的数据目录", (context) => {
  const dataDirectory = temporaryData(context);
  const services = createCoreServices({ dataDirectory, createVideoFile: async () => null });
  services.tasks.create("detection", { projectId: "p" });
  assert.ok(services.tasks.filePath().startsWith(dataDirectory));
  const outcome = services.detectionRecords.write("p", {
    schemaVersion: 1,
    recordId: "dr-run-1",
    runId: "run-1",
    status: "complete",
    projectId: "p",
    createdAt: "2026-09-11T00:00:00.000Z",
    videoIdentity: "video-a",
    source: "automatic",
    algorithm: null,
    config: null,
    candidates: [],
    summary: null,
  });
  assert.equal(outcome.ok, true);
  assert.equal(services.detectionRecords.read("p", "run-1").runId, "run-1");
});
