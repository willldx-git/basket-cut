const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createProjectState, saveProject, loadProject, listRecentProjects, loadRecentProject,
  compareVideoReferences, replaceProjectVideo, clearProjectVideo, mergeCandidateReviews, normalizeProjectState,
  candidateClipRange,
} = require("../electron/projects.cjs");

function temporaryUserData(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-projects-test-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function video(overrides = {}) {
  return {
    path: "/tmp/basketcut-video.mp4", name: "basketcut-video.mp4", size: 1024,
    mtimeMs: 100, duration: 60, width: 1280, height: 720, fps: 25,
    videoCodec: "h264", audioCodec: "aac", ...overrides,
  };
}

test("没有项目文件时返回空项目列表和空最近项目", (context) => {
  const userData = temporaryUserData(context);
  assert.deepEqual(listRecentProjects(userData), []);
  assert.equal(loadRecentProject(userData), null);
});

test("schema v1 项目原子保存后能够完整读取", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.hoopRegion = { x: 0.4, y: 0.2, width: 0.1, height: 0.15 };
  project.regionConfirmed = true;
  project.hoopCandidates = [{ id: "hoop-1", region: { x: 0.2, y: 0.2, width: 0.08, height: 0.1 }, confidence: 0.86, supportFrames: 5 }];
  project.clips = [{ id: 1, name: "进球候选 1", start: 4, duration: 11, confidence: "等待确认", selected: true, source: "automatic", eventTime: 12, aiStart: 4, aiDuration: 11, thumbnailTime: 12 }];
  project.deletedClips = [{ id: 2, name: "已删除候选", start: 20, duration: 11, confidence: "等待确认", selected: false, source: "automatic", eventTime: 28, aiStart: 20, aiDuration: 11 }];
  project.activeClipId = 1;
  project.view.playheadSeconds = 12;
  project.export = { directory: "/tmp/exports", quality: "1080p", mode: "individual", includeAudio: false };
  const saved = saveProject(userData, project);
  const loaded = loadProject(userData, saved.id);
  assert.equal(loaded.schemaVersion, 1);
  assert.equal(loaded.sourceVideo.path, video().path);
  assert.deepEqual(loaded.hoopRegion, project.hoopRegion);
  assert.deepEqual(loaded.hoopCandidates, project.hoopCandidates);
  assert.equal(loaded.clips.length, 1);
  assert.equal(loaded.clips[0].aiStart, 4);
  assert.equal(loaded.clips[0].thumbnailTime, 12);
  assert.equal(loaded.deletedClips.length, 1);
  assert.equal(loaded.activeClipId, 1);
  assert.deepEqual(loaded.export, project.export);
  assert.equal(fs.readdirSync(path.join(userData, "projects")).some((name) => name.endsWith(".tmp")), false);
});

test("最近项目按更新时间排序并最多展示十项", (context) => {
  const userData = temporaryUserData(context);
  for (let index = 0; index < 12; index += 1) {
    const project = createProjectState(video({ path: `/tmp/video-${index}.mp4`, name: `video-${index}.mp4` }));
    saveProject(userData, project);
  }
  const recent = listRecentProjects(userData);
  assert.equal(recent.length, 10);
  assert.equal(recent[0].videoName, "video-11.mp4");
});

test("最近项目会区分源视频存在和缺失状态", (context) => {
  const userData = temporaryUserData(context);
  const sourcePath = path.join(userData, "source.mp4");
  fs.writeFileSync(sourcePath, "video-placeholder");
  saveProject(userData, createProjectState(video({ path: sourcePath })));
  assert.equal(listRecentProjects(userData)[0].sourceStatus, "available");
  fs.unlinkSync(sourcePath);
  assert.equal(listRecentProjects(userData)[0].sourceStatus, "missing");
});

test("损坏项目文件会报错且不会覆盖原内容", (context) => {
  const userData = temporaryUserData(context);
  const saved = saveProject(userData, createProjectState(video()));
  const filePath = path.join(userData, "projects", `${saved.id}.json`);
  fs.writeFileSync(filePath, "{broken", "utf8");
  assert.throws(() => loadProject(userData, saved.id), /项目文件已损坏/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "{broken");
});

test("视频指纹比较会识别时长分辨率和大小差异", () => {
  assert.deepEqual(compareVideoReferences(video(), video({ path: "/tmp/moved.mp4" })), { differences: [], requiresConfirmation: false });
  const comparison = compareVideoReferences(video(), video({ path: "/tmp/changed.mp4", duration: 64, width: 1920, height: 1080, size: 2048 }));
  assert.equal(comparison.requiresConfirmation, true);
  assert.deepEqual(comparison.differences.map((item) => item.field), ["duration", "resolution", "size"]);
});

test("不匹配视频需要确认，确认后修正片段并清除旧检测结果", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.clips = [{ id: 1, name: "片段", start: 50, duration: 10, confidence: "等待确认", selected: true, source: "automatic" }];
  project.activeClipId = 1;
  project.detectionResult = { frames: [{ time: 1 }] };
  project.ballTrackingResult = { frames: [{ time: 1 }] };
  const saved = saveProject(userData, project);
  const replacement = video({ path: "/tmp/shorter.mp4", duration: 30, size: 2048 });
  const pending = replaceProjectVideo(userData, saved.id, replacement, false);
  assert.equal(pending.saved, false);
  const relocated = replaceProjectVideo(userData, saved.id, replacement, true).project;
  assert.equal(relocated.sourceVideo.path, replacement.path);
  assert.equal(relocated.clips[0].start, 29.8);
  assert.equal(relocated.clips[0].duration, 0.2);
  assert.equal(relocated.detectionResult, null);
  assert.equal(relocated.ballTrackingResult, null);
});

test("只改变路径的匹配视频直接恢复并保留检测结果", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.detectionResult = { frames: [{ time: 1 }] };
  const saved = saveProject(userData, project);
  const relocated = replaceProjectVideo(userData, saved.id, video({ path: "/tmp/moved-video.mp4" }), false);
  assert.equal(relocated.saved, true);
  assert.equal(relocated.project.sourceVideo.path, "/tmp/moved-video.mp4");
  assert.deepEqual(relocated.project.detectionResult, project.detectionResult);
});

test("移除项目视频会保留项目文件但清空视频编辑状态", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.hoopRegion = { x: 0.4, y: 0.2, width: 0.1, height: 0.15 };
  project.regionConfirmed = true;
  project.hoopCandidates = [{ id: "hoop-1", region: { x: 0.2, y: 0.2, width: 0.08, height: 0.1 }, confidence: 0.86, supportFrames: 5 }];
  project.clips = [{ id: 1, name: "片段", start: 5, duration: 4, confidence: "等待确认", selected: true }];
  project.deletedClips = [{ id: 2, name: "已删除片段", start: 10, duration: 4, confidence: "等待确认", selected: false }];
  const saved = saveProject(userData, project);
  const cleared = clearProjectVideo(userData, saved.id);
  assert.equal(cleared.sourceVideo, null);
  assert.equal(cleared.hoopRegion, null);
  assert.deepEqual(cleared.hoopCandidates, []);
  assert.deepEqual(cleared.clips, []);
  assert.deepEqual(cleared.deletedClips, []);
  assert.equal(loadProject(userData, saved.id).sourceVideo, null);
});

test("自动候选默认截取进球前 8 秒和后 3 秒并限制在视频边界", () => {
  assert.deepEqual(candidateClipRange(20, 60), { start: 12, duration: 11 });
  assert.deepEqual(candidateClipRange(3, 60), { start: 0, duration: 6 });
  assert.deepEqual(candidateClipRange(59, 60), { start: 51, duration: 9 });
});

test("项目复核快照与旧存储按更新时间合并", () => {
  const older = { videoPath: "/tmp/a.mp4", eventTime: 10, source: "automatic", status: "confirmed_goal", updatedAt: "2026-01-01T00:00:00.000Z" };
  const newer = { ...older, status: "false_positive", reason: "missed_shot", updatedAt: "2026-02-01T00:00:00.000Z" };
  const merged = mergeCandidateReviews([older], [newer]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, "false_positive");
});

test("非法项目 ID、相对视频路径、越界区域和越界片段会被拒绝", () => {
  const project = createProjectState(video());
  assert.throws(() => normalizeProjectState({ ...project, id: "../escape" }), /项目 ID/);
  assert.throws(() => createProjectState(video({ path: "relative.mp4" })), /绝对路径/);
  assert.throws(() => normalizeProjectState({ ...project, hoopRegion: { x: 0.9, y: 0.2, width: 0.2, height: 0.2 } }), /超出/);
  assert.throws(() => normalizeProjectState({ ...project, clips: [{ id: 1, start: 58, duration: 5 }] }), /超出视频时长/);
});
