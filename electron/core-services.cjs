const fs = require("node:fs");
const path = require("node:path");
const {
  createProjectState,
  saveProject,
  loadProject,
  loadCurrentProject,
  compareVideoReferences,
  replaceProjectVideo,
  clearProjectVideo,
  migrateProjectOnLoad,
} = require("./projects.cjs");
const { normalizeAutomaticCandidates, planClipRangeChange } = require("./clip-rules.cjs");
const { resolveFeedbackProvenance } = require("./provenance.cjs");
const { writeDetectionRecord, readDetectionRecord } = require("./detection-records.cjs");
const { writeFeedbackSnapshot, readFeedbackSnapshots, deleteFeedbackSnapshot } = require("./feedback-snapshots.cjs");
const { createTaskController } = require("./tasks.cjs");

function requireDataDirectory(dataDirectory) {
  if (typeof dataDirectory !== "string" || !path.isAbsolute(dataDirectory)) {
    throw new Error("核心服务需要绝对数据目录");
  }
  return path.resolve(dataDirectory);
}

function createCoreServices({ dataDirectory, createVideoFile, processControl, fileExists = fs.existsSync } = {}) {
  const root = requireDataDirectory(dataDirectory);
  if (typeof createVideoFile !== "function") throw new Error("核心服务需要视频解析能力");

  const detectionRecords = {
    read(projectId, runId) {
      return readDetectionRecord(root, projectId, runId);
    },
    write(projectId, record) {
      return writeDetectionRecord(root, projectId, record);
    },
  };

  const projects = {
    load(projectId) {
      return loadProject(root, projectId);
    },
    save(project) {
      return saveProject(root, project);
    },
    loadCurrent() {
      return loadCurrentProject(root);
    },
    async hydrate(project) {
      if (!project) return { project: null, video: null, sourceStatus: "empty" };
      if (!project.sourceVideo) return { project, video: null, sourceStatus: "empty" };
      const sourcePath = project.sourceVideo.path;
      if (!fileExists(sourcePath)) return { project, video: null, sourceStatus: "missing" };
      try {
        const video = await createVideoFile(sourcePath);
        if (!video) throw new Error("无法读取项目原视频");
        const migrated = migrateProjectOnLoad(project, video);
        const saved = migrated !== project ? saveProject(root, migrated) : project;
        return { project: saved, video, sourceStatus: "available" };
      } catch (error) {
        return { project, video: null, sourceStatus: "unreadable", error: error.message };
      }
    },
    async loadCurrentHydrated() {
      return projects.hydrate(loadCurrentProject(root));
    },
    async create(video) {
      return projects.hydrate(saveProject(root, createProjectState(video)));
    },
    compareReplacement(projectId, video) {
      const project = loadProject(root, projectId);
      if (!project.sourceVideo) throw new Error("当前项目没有需要重新定位的视频");
      return { project, comparison: compareVideoReferences(project.sourceVideo, video) };
    },
    replaceVideo(projectId, video, allowMismatch) {
      return replaceProjectVideo(root, projectId, video, Boolean(allowMismatch));
    },
    clearVideo(projectId) {
      return clearProjectVideo(root, projectId);
    },
  };

  const feedback = {
    submit(payload) {
      if (!payload || typeof payload.projectId !== "string") throw new Error("无效的反馈项目");
      const withProvenance = resolveFeedbackProvenance(payload, {
        findRecord: (runId) => detectionRecords.read(payload.projectId, runId),
      });
      return writeFeedbackSnapshot(root, payload.projectId, withProvenance);
    },
    list(projectId) {
      return typeof projectId === "string" ? readFeedbackSnapshots(root, projectId) : [];
    },
    delete(payload) {
      return typeof payload?.projectId === "string" && typeof payload?.id === "string"
        ? deleteFeedbackSnapshot(root, payload.projectId, payload.id)
        : false;
    },
  };

  const clips = {
    normalizeAutomatic(candidates, videoDuration, options) {
      return normalizeAutomaticCandidates(candidates, videoDuration, options);
    },
    planRangeChange(clipsInput, clipId, nextRange, videoDuration, options) {
      return planClipRangeChange(clipsInput, clipId, nextRange, videoDuration, options);
    },
  };

  return {
    dataDirectory: root,
    projects,
    feedback,
    clips,
    detectionRecords,
    tasks: createTaskController(root, { processControl }),
  };
}

module.exports = { createCoreServices, requireDataDirectory };
