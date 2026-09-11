const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createProjectState, saveProject, loadProject, listCurrentProjects, loadCurrentProject,
  compareVideoReferences, replaceProjectVideo, clearProjectVideo, mergeCandidateReviews, normalizeProjectState,
  migrateProjectOnLoad, candidateClipRange,
} = require("../electron/projects.cjs");
const { normalizeAutomaticCandidates, planClipRangeChange } = require("../electron/clip-rules.cjs");

test("项目恢复由核心服务显式执行 v2 惰性迁移", () => {
  const mainSource = fs.readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");
  const serviceSource = fs.readFileSync(path.join(__dirname, "..", "electron", "core-services.cjs"), "utf8");
  assert.match(mainSource, /createCoreServices/);
  assert.doesNotMatch(mainSource, /migrateProjectOnLoad/);
  assert.match(serviceSource, /const migrated = migrateProjectOnLoad\(project, video\);/);
});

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

test("没有项目文件时返回空项目列表和空当前项目", (context) => {
  const userData = temporaryUserData(context);
  assert.deepEqual(listCurrentProjects(userData), []);
  assert.equal(loadCurrentProject(userData), null);
});

test("schema v1 项目原子保存后能够完整读取", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.hoopRegion = { x: 0.4, y: 0.2, width: 0.1, height: 0.15 };
  project.regionConfirmed = true;
  project.ballMark = { time: 12, x: 0.5, y: 0.4, width: 0.02, height: 0.02 };
  project.setup = { activePanel: "results", ballValidation: { status: "valid", start: 10.75, end: 13.25, trackedFrames: 7, checkedAt: "2026-08-31T00:00:00.000Z" }, resultsStale: true };
  project.hoopCandidates = [{ id: "hoop-1", region: { x: 0.2, y: 0.2, width: 0.08, height: 0.1 }, confidence: 0.86, supportFrames: 5 }];
  project.clips = [{ id: 1, name: "进球候选 1", start: 4, duration: 11, confidence: "等待确认", selected: true, source: "automatic", eventTime: 12, aiStart: 4, aiDuration: 11, thumbnailTime: 12 }];
  project.detectionResult = { frames: [{ time: 12 }] };
  project.deletedClips = [{ id: 2, name: "已删除候选", start: 20, duration: 11, confidence: "等待确认", selected: false, source: "automatic", eventTime: 28, aiStart: 20, aiDuration: 11 }];
  project.activeClipId = 1;
  project.view.playheadSeconds = 12;
  project.view.committedPlaybackTime = 12;
  project.view.showFullTimeline = false;
  project.view.timelineVisibleSeconds = 3.5;
  project.export = { directory: "/tmp/exports", quality: "1080p", mode: "individual", includeAudio: false };
  const saved = saveProject(userData, project);
  const loaded = loadProject(userData, saved.id);
  assert.equal(loaded.schemaVersion, 1);
  assert.equal(loaded.sourceVideo.path, video().path);
  assert.deepEqual(loaded.hoopRegion, project.hoopRegion);
  assert.deepEqual(loaded.hoopCandidates, project.hoopCandidates);
  // Legacy recycle-bin entries are preserved as inline soft-deleted clips so
  // they remain previewable and can be restored from the candidate list.
  assert.equal(loaded.clips.length, 2);
  assert.equal(loaded.clips[0].aiStart, 4);
  assert.equal(loaded.clips[0].thumbnailTime, 12);
  assert.equal(loaded.clips.find((clip) => clip.id === 2).isDeleted, true);
  assert.equal(loaded.deletedClips.length, 0);
  assert.equal(loaded.activeClipId, 1);
  assert.deepEqual(loaded.export, project.export);
  assert.equal(loaded.setup.activePanel, "results");
  assert.equal(loaded.setup.ballValidation.trackedFrames, 7);
  assert.equal(loaded.setup.resultsStale, true);
  assert.equal(loaded.view.committedPlaybackTime, 12);
  assert.equal(loaded.view.showFullTimeline, false);
  assert.equal(loaded.view.timelineVisibleSeconds, 3.5);
  assert.equal(fs.readdirSync(path.join(userData, "projects")).some((name) => name.endsWith(".tmp")), false);
});

test("项目索引只保留唯一当前项目", (context) => {
  const userData = temporaryUserData(context);
  for (let index = 0; index < 12; index += 1) {
    const project = createProjectState(video({ path: `/tmp/video-${index}.mp4`, name: `video-${index}.mp4` }));
    saveProject(userData, project);
  }
  const recent = listCurrentProjects(userData);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].videoName, "video-11.mp4");
  assert.deepEqual(fs.readdirSync(path.join(userData, "projects")).filter((name) => name.endsWith(".json")).sort(), ["index.json", `${recent[0].id}.json`].sort());
});

test("当前项目会区分源视频存在和缺失状态", (context) => {
  const userData = temporaryUserData(context);
  const sourcePath = path.join(userData, "source.mp4");
  fs.writeFileSync(sourcePath, "video-placeholder");
  saveProject(userData, createProjectState(video({ path: sourcePath })));
  assert.equal(listCurrentProjects(userData)[0].sourceStatus, "available");
  fs.unlinkSync(sourcePath);
  assert.equal(listCurrentProjects(userData)[0].sourceStatus, "missing");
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

test("预估进球区间随项目保存恢复，旧项目缺失字段时回退单点", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.clips = [
    { id: 1, name: "进球候选 1", start: 4, duration: 4, confidence: "等待确认", selected: true, source: "automatic", eventTime: 7.1, aiStart: 4, aiDuration: 4, goalInterval: { start: 6.95, end: 7.55, method: "crossing-bracket-v1", uncertain: false } },
    { id: 2, name: "旧候选", start: 12, duration: 4, confidence: "等待确认", selected: true, source: "automatic", eventTime: 15, aiStart: 12, aiDuration: 4 },
  ];
  const saved = saveProject(userData, project);
  const loaded = loadProject(userData, saved.id);
  assert.deepEqual(loaded.clips[0].goalInterval, { start: 6.95, end: 7.55, method: "crossing-bracket-v1", uncertain: false });
  assert.equal(loaded.clips[1].goalInterval, undefined);
  assert.equal(loaded.clips[1].goalIntervalFailure, undefined);
});

test("损坏或越界的区间字段被丢弃且不影响项目加载，失败原因保留", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.clips = [
    { id: 1, name: "逆序区间", start: 4, duration: 4, confidence: "等待确认", selected: true, source: "automatic", eventTime: 7.1, aiStart: 4, aiDuration: 4, goalInterval: { start: 8, end: 7, method: "crossing-bracket-v1" } },
    { id: 2, name: "越界区间", start: 54, duration: 4, confidence: "等待确认", selected: true, source: "automatic", eventTime: 57, aiStart: 54, aiDuration: 4, goalInterval: { start: 56.5, end: 61, method: "crossing-bracket-v1" } },
    { id: 3, name: "失败原因", start: 20, duration: 4, confidence: "等待确认", selected: true, source: "automatic", eventTime: 23, aiStart: 20, aiDuration: 4, goalIntervalFailure: "穿筐轨迹观测不足" },
  ];
  const saved = saveProject(userData, project);
  const loaded = loadProject(userData, saved.id);
  assert.equal(loaded.clips.length, 3);
  assert.equal(loaded.clips[0].goalInterval, undefined);
  assert.equal(loaded.clips[1].goalInterval, undefined);
  assert.equal(loaded.clips[2].goalInterval, undefined);
  assert.equal(loaded.clips[2].goalIntervalFailure, "穿筐轨迹观测不足");
});

test("自动候选默认截取进球前 3 秒和后 1 秒并限制在视频边界", () => {
  assert.deepEqual(candidateClipRange(20, 60), { start: 17, duration: 4 });
  assert.deepEqual(candidateClipRange(3, 60), { start: 0, duration: 4 });
  assert.deepEqual(candidateClipRange(59, 60), { start: 56, duration: 4 });
});

test("新自动候选稳定排序、防重叠、允许首尾相接并合并一秒内重复", () => {
  const clips = normalizeAutomaticCandidates([
    { eventTime: 10, confidence: 0.4 }, { eventTime: 9.5, confidence: 0.7, trackEvidence: [1, 2] },
    { eventTime: 10.2, confidence: 0.9 }, { eventTime: 13.2, confidence: 0.5 }, { eventTime: 16.2, confidence: 0.5 },
  ], 30);
  assert.equal(clips.length, 3);
  assert.deepEqual(clips.map((clip) => [clip.eventTime, clip.start, clip.duration]), [[10.2, 7.2, 4], [13.2, 11.2, 3], [16.2, 14.2, 3]]);
  assert.equal(clips[0].start + clips[0].duration, clips[1].start);
});

test("有效候选重叠会从前一候选结束开始，误报候选不参与约束", () => {
  const clipped = normalizeAutomaticCandidates([{ eventTime: 10 }, { eventTime: 12 }], 30);
  assert.deepEqual(clipped.map((clip) => [clip.start, clip.duration]), [[7, 4], [11, 2]]);
  const reviewed = normalizeAutomaticCandidates([{ eventTime: 10 }, { eventTime: 12 }], 30, { reviews: [{ source: "automatic", eventTime: 10, status: "false_positive" }] });
  assert.deepEqual(reviewed.map((clip) => [clip.start, clip.duration]), [[7, 4], [9, 4]]);
});

test("手动范围调整需要确认，确认计划原子收缩相邻片段并保护进球点", () => {
  const clips = [
    { id: "a", name: "A", start: 0, duration: 4, eventTime: 3 },
    { id: "b", name: "B", start: 4, duration: 4, eventTime: 7 },
    { id: "c", name: "C", start: 8, duration: 4, eventTime: 11 },
  ];
  const right = planClipRangeChange(clips, "a", { start: 0, duration: 5 }, 30);
  assert.equal(right.status, "needs-confirmation");
  assert.deepEqual(right.clips.map((clip) => [clip.id, clip.start, clip.duration]), [["a", 0, 5], ["b", 5, 3], ["c", 8, 4]]);
  const left = planClipRangeChange(clips, "b", { start: 3.5, duration: 4.5 }, 30);
  assert.equal(left.status, "needs-confirmation");
  assert.equal(left.clips[0].duration, 3.5);
  assert.equal(planClipRangeChange(clips, "a", { start: 0, duration: 7.5 }, 30).status, "blocked");
  assert.equal(planClipRangeChange(clips, "b", { start: 2, duration: 6 }, 30).status, "blocked");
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

test("手动片段归一化保留 source:\"manual\" 且不补 confidence", () => {
  const state = createProjectState(video());
  state.clips = [{ id: 1, name: "手动片段 1", start: 10, duration: 3, source: "manual", selected: true }];
  const manual = normalizeProjectState(state).clips.find((clip) => clip.id === 1);
  assert.equal(manual.source, "manual");
  assert.equal(manual.confidence, undefined);
  assert.equal(manual.isDeleted, false);
});

test("自动识别候选归一化保留 confidence 枚举", () => {
  const state = createProjectState(video());
  state.clips = [{ id: 2, name: "自动候选", start: 20, duration: 4, source: "automatic", confidence: "等待确认", eventConfidence: 0.7, reviewStatus: "confirmed_goal", selected: true }];
  const automatic = normalizeProjectState(state).clips.find((clip) => clip.id === 2);
  assert.equal(automatic.source, "automatic");
  assert.equal(automatic.confidence, "等待确认");
});

// ---- 阻塞项 2：视频身份 v2 非破坏迁移 ----

test("migrateProjectOnLoad 为缺 v2 的旧项目惰性回填，保留旧指纹且不吸收复核", () => {
  const oldProject = createProjectState(video()); // video() 无 fingerprintV2/rotation，等同旧版项目
  const oldFingerprint = oldProject.sourceVideo.fingerprint;
  const legacyReviews = [{ videoPath: oldProject.sourceVideo.path, source: "automatic", status: "confirmed_goal", eventTime: 12 }];
  const probedVideo = {
    fingerprintV2: "v2-content-fingerprint", rotation: 90, sampleAspectRatio: "1:1", displayAspectRatio: "16:9",
  };
  const migrated = migrateProjectOnLoad({ ...oldProject, candidateReviews: legacyReviews }, probedVideo);
  assert.notEqual(migrated, oldProject, "缺字段时应返回新对象以便重新保存");
  assert.equal(migrated.sourceVideo.fingerprintV2, "v2-content-fingerprint");
  assert.equal(migrated.sourceVideo.fingerprintVersion, "v2");
  assert.equal(migrated.sourceVideo.rotation, 90);
  assert.equal(migrated.sourceVideo.sampleAspectRatio, "1:1");
  assert.equal(migrated.sourceVideo.displayAspectRatio, "16:9");
  // 旧指纹作为只读 alias 保留，绝不被删除
  assert.equal(migrated.sourceVideo.fingerprint, oldFingerprint);
  // 历史复核原样保留，绝不在此自动合并
  assert.deepEqual(migrated.candidateReviews, legacyReviews);
});

test("migrateProjectOnLoad 字段齐全时返回同一引用（不触发多余重写）", () => {
  const project = createProjectState(video({ fingerprintV2: "v2-x", rotation: 0, sampleAspectRatio: "1:1", displayAspectRatio: "16:9" }));
  const probedVideo = { fingerprintV2: "v2-x", rotation: 0, sampleAspectRatio: "1:1", displayAspectRatio: "16:9" };
  const migrated = migrateProjectOnLoad(project, probedVideo);
  assert.equal(migrated, project, "无需回填时应返回原对象，hydrateProject 据此跳过重写");
  // 字段缺失类型（视频探测异常）也应安全返回原对象
  assert.equal(migrateProjectOnLoad(project, {}), project);
});

test("新项目保存恢复后 v2 指纹与显示几何字段完整", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video({ fingerprintV2: "v2-content", rotation: 180, sampleAspectRatio: "4:3", displayAspectRatio: "16:9" }));
  const saved = saveProject(userData, project);
  const loaded = loadProject(userData, saved.id);
  assert.equal(loaded.sourceVideo.fingerprintV2, "v2-content");
  assert.equal(loaded.sourceVideo.fingerprintVersion, "v2");
  assert.equal(loaded.sourceVideo.rotation, 180);
  assert.equal(loaded.sourceVideo.sampleAspectRatio, "4:3");
  assert.equal(loaded.sourceVideo.displayAspectRatio, "16:9");
});

test("复制/移动源文件后 v2 指纹不变（基于内容、不含 mtimeMs/路径）", (context) => {
  const userData = temporaryUserData(context);
  const original = path.join(userData, "original.mp4");
  fs.writeFileSync(original, "same-content");
  const project = saveProject(userData, createProjectState(video({ path: original, fingerprintV2: "v2-content-based", fingerprint: "old-v1" })));
  const moved = path.join(userData, "moved.mp4");
  fs.writeFileSync(moved, "same-content"); // 内容相同，仅路径/文件名变化
  const reloaded = loadProject(userData, project.id);
  reloaded.sourceVideo.path = moved; // 模拟用户重新定位到复制后的文件
  const resaved = saveProject(userData, reloaded);
  const final = loadProject(userData, resaved.id);
  assert.equal(final.sourceVideo.fingerprintV2, "v2-content-based", "复制/移动后 v2 必须保持一致");
  assert.equal(final.sourceVideo.fingerprint, "old-v1");
});

// ---- 阻塞项 3：恢复项目不自动吸收历史复核 ----

test("loadProject 恢复项目时不会吸收外部 candidate-reviews.json", (context) => {
  const userData = temporaryUserData(context);
  // 项目自身 candidateReviews 为空
  const project = createProjectState(video());
  project.candidateReviews = [];
  const saved = saveProject(userData, project);
  // 在 userData 根目录放置一份“历史复核”文件（与 hydrateProject 曾经读取的位置一致）
  fs.writeFileSync(path.join(userData, "candidate-reviews.json"), JSON.stringify([
    { videoPath: project.sourceVideo.path, source: "automatic", status: "confirmed_goal", eventTime: 99 },
  ]));
  const loaded = loadProject(userData, saved.id);
  assert.deepEqual(loaded.candidateReviews, [], "恢复项目不应自动纳入外部历史复核文件");
});

test("mergeCandidateReviews 仍然存在但仅由显式导入使用，且按标识去重", () => {
  const projectReviews = [{ videoPath: "/a.mp4", source: "automatic", status: "confirmed_goal", eventTime: 1, updatedAt: "2026-01-01" }];
  const legacyReviews = [{ videoPath: "/a.mp4", source: "automatic", status: "false_positive", eventTime: 1, reason: "net_motion", updatedAt: "2026-02-01" }];
  const merged = mergeCandidateReviews(projectReviews, legacyReviews);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, "false_positive", "显式导入应按 updatedAt 取较新者，而非静默并入两条");
});

// ---- 阻塞项 5：手动漏检身份与副作用 ----

test("normalizeClip 保留手动片段的 feedbackIdentity", () => {
  const state = createProjectState(video());
  state.clips = [{ id: 1, name: "手动片段 1", start: 10, duration: 3, source: "manual", selected: true, feedbackIdentity: "manual-abc-123" }];
  const manual = normalizeProjectState(state).clips.find((clip) => clip.id === 1);
  assert.equal(manual.feedbackIdentity, "manual-abc-123");
});

test("自动候选稳定 ID 经项目保存与重开后保持不变", (context) => {
  const userData = temporaryUserData(context);
  const state = createProjectState(video({ fingerprint: "legacy-fp", fingerprintV2: "video-v2", fingerprintVersion: "v2" }));
  state.clips = normalizeAutomaticCandidates([{ eventTime: 9.625, trackId: 10, verifier: { score: 0.62 } }], 60, {
    videoIdentity: "video-v2",
  });
  const expected = "video-v2.automatic.9625.10";
  assert.equal(state.clips[0].candidateStableId, expected);
  const saved = saveProject(userData, state);
  assert.equal(loadProject(userData, saved.id).clips[0].candidateStableId, expected);
});

test("调整手动片段范围后 feedbackIdentity 不变（据此生成稳定快照 id）", () => {
  const state = createProjectState(video());
  state.clips = [{ id: 1, name: "手动片段 1", start: 10, duration: 3, source: "manual", selected: true, feedbackIdentity: "manual-identity-stable" }];
  const before = normalizeProjectState(state).clips.find((clip) => clip.id === 1);
  // 用户把范围从 10s 拖到 25s：identity 不应随 start/duration 变化
  state.clips[0].start = 25;
  state.clips[0].duration = 4;
  state.clips[0].time = "00:25";
  const after = normalizeProjectState(state).clips.find((clip) => clip.id === 1);
  assert.equal(after.feedbackIdentity, before.feedbackIdentity);
  assert.equal(after.feedbackIdentity, "manual-identity-stable");
});

test("标记漏检不得伪造高可信进球置信度", () => {
  const state = createProjectState(video());
  state.clips = [{ id: 1, name: "手动片段 1", start: 10, duration: 3, source: "manual", selected: true, feedbackIdentity: "manual-abc", missedGoal: true }];
  const manual = normalizeProjectState(state).clips.find((clip) => clip.id === 1);
  // 漏检语义只置 missedGoal，绝不伪造 confidence（高可信进球是自动候选的确认语义，手动片段不应拥有）
  assert.equal(manual.missedGoal, true);
  assert.equal(manual.confidence, undefined);
});

test("M4：项目保存恢复后 detectionResult 的批次身份与算法归属完整保留", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  const runId = "run-mts2y8iu-05dfce6b";
  project.detectionResult = {
    runId,
    model: {
      name: "Full-video motion tracker",
      algorithm: {
        detector: { kind: "motion-tracking", source: "rule", ruleVersion: "motion-scan-v1", modelVersion: null, modelSha256: null, status: "executed" },
        eventScorer: { kind: "event-scorer", source: "logistic-weights", modelVersion: null, status: "metadata_incomplete" },
        temporalScorer: { kind: "temporal-scorer", source: "onnx", modelVersion: "1.1.0", featureVersion: "motion-grid-v1", shadow: true, status: "executed" },
      },
    },
    frames: [],
    goalCandidates: [],
  };
  const saved = saveProject(userData, project);
  const restored = loadProject(userData, saved.id);
  assert.equal(restored.detectionResult.runId, runId, "批次身份必须随项目一起持久化");
  assert.equal(restored.detectionResult.model.algorithm.temporalScorer.modelVersion, "1.1.0");
  assert.equal(restored.detectionResult.model.algorithm.detector.ruleVersion, "motion-scan-v1");
  assert.equal(restored.detectionResult.model.algorithm.eventScorer.status, "metadata_incomplete", "元数据不全的状态也要原样保留，不能被改写成 executed");
});

test("M4：手动片段保存恢复后 feedbackIdentity 仍对应同一反馈快照", (context) => {
  const userData = temporaryUserData(context);
  const project = createProjectState(video());
  project.clips = [{ id: 1, name: "手动片段 1", start: 10, duration: 3, source: "manual", selected: true, feedbackIdentity: "manual-identity-xyz", missedGoal: true }];
  const saved = saveProject(userData, project);
  const restored = loadProject(userData, saved.id);
  const clip = restored.clips.find((item) => item.id === 1);
  assert.equal(clip.feedbackIdentity, "manual-identity-xyz");
  assert.equal(clip.missedGoal, true);
});
