const crypto = require('node:crypto');
const fs = require('node:fs');
const { validateManualRange, isManualClip } = require('./manual-clip-rules.cjs');
const { createProjectState } = require('./projects.cjs');
const { publicTask } = require('./local-task-feed.cjs');
const { newRunId, isRunId, buildDetectionRecord, candidatesForDetectionRecord } = require('./provenance.cjs');
const { candidateDebug, debugFrames } = require('./local-debug-dto.cjs');
const REASONS = new Set(['missed_shot', 'ball_bounce', 'net_motion', 'player_motion', 'background_motion', 'wrong_track', 'not_ball', 'other']);
class ApiError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}
const fail = (status, code, message) => { throw new ApiError(status, code, message); };
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    fail(400, 'INVALID_FIELDS', '请求包含不支持的字段');
  }
}
const revision = project => crypto.createHash('sha256').update(JSON.stringify(project)).digest('hex');
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));

// This adapter exposes explicit commands, never the persisted project object.
function createLocalProjectApi({ services, fileRegistry, createVideoFile, detectionService, exportService, thumbnailService, previewService, ffmpegPath, now = Date.now }) {
  if (!services || !fileRegistry || typeof createVideoFile !== 'function') throw new Error('Project API dependencies required');
  let writing = false;
  let hoopJob = null;
  let ballJob = null;
  let detectionJob = null;
  let exportJob = null;
  let previewJob = null;
  const rangeConfirmations = new Map();
  const reimportConfirmations = new Map();
  const relocationConfirmations = new Map();
  const rangeSummary = clip => pick(clip, ['id', 'name', 'start', 'duration']);
  const liveJob = taskId => [previewJob, hoopJob, ballJob, detectionJob, exportJob].find(job => job?.id === taskId) || null;
  const jobAlive = job => services.tasks.get()?.id === job.id && ['running', 'paused'].includes(services.tasks.get()?.status);
  const jobRunning = job => services.tasks.get()?.id === job.id && services.tasks.get()?.status === 'running';
  const waitForJob = job => services.tasks.waitUntilRunning(job.id);
  function current(id) {
    const project = services.projects.loadCurrent();
    if (!project || (id !== 'current' && id !== project.id)) fail(404, 'PROJECT_NOT_FOUND', '当前项目不存在');
    return project;
  }
  function checkRevision(project, expected) {
    if (expected !== revision(project)) fail(409, 'PROJECT_CONFLICT', '项目已变化，请重新读取后操作');
  }
  function sourceAsset(project) {
    return fileRegistry.refreshAssets().map(item => fileRegistry.resolveAsset(item.id))
      .find(item => item && item.path === project.sourceVideo?.path) || null;
  }
  const currentRunFor = (project, clip) => clip.source === 'manual-ball'
    ? project.ballTrackingResult?.runId
    : clip.source === 'automatic' ? project.detectionResult?.runId : null;
  function dto(project) {
    if (!project) return null;
    const asset = sourceAsset(project);
    const preview = asset && previewService ? previewService.current(project.sourceVideo) : null;
    const previewAsset = preview?.previewPath && preview.previewPath !== asset?.path ? fileRegistry.registerSelectedAsset(preview.previewPath) : asset;
    const outputDirectory = fileRegistry.listOutputDirectories()
      .find(item => fileRegistry.resolveOutputDirectory(item.id)?.path === project.export.directory);
    const snapshots = services.feedback.list(project.id);
    const clips = project.clips.map(clip => {
      const identity = clip.source === 'manual' ? clip.feedbackIdentity : clip.candidateStableId;
      const runId = currentRunFor(project, clip);
      const snapshot = snapshots.find(item => item.candidateStableId === identity
        && (clip.source === 'manual' || (runId ? item.runId === runId : !item.runId)));
      return pick({
        ...clip,
        ...(snapshot?.status ? { reviewStatus: snapshot.status, reviewReason: snapshot.reason } : {}),
        ...(clip.source === 'manual' && snapshot?.missedGoal ? { missedGoal: true } : {}),
      }, ['id', 'name', 'start', 'duration', 'aiStart', 'aiDuration', 'source', 'selected', 'eventTime', 'thumbnailTime', 'confidence', 'eventConfidence', 'goalInterval', 'reviewStatus', 'reviewReason', 'missedGoal', 'isDeleted', 'needsReconfirmation']);
    });
    return {
      ...pick(project, ['id', 'name', 'createdAt', 'updatedAt']), revision: revision(project),
      sourceStatus: asset ? 'available' : 'unavailable',
      sourceVideo: project.sourceVideo ? { ...pick(project.sourceVideo, ['name', 'size', 'duration', 'width', 'height', 'fps', 'videoCodec', 'audioCodec', 'rotation', 'sampleAspectRatio', 'displayAspectRatio']), assetId: asset?.id ?? null,
        previewAssetId: previewAsset?.id ?? null, previewReady: preview?.previewReady ?? String(project.sourceVideo.videoCodec || '').toLowerCase() === 'h264', thumbnailUrl: preview?.thumbnailUrl ?? null } : null,
      hoopRegion: project.hoopRegion,
      hoopCandidates: project.regionConfirmed ? [] : (project.hoopCandidates || []).map(candidate => ({
        ...pick(candidate, ['id', 'confidence', 'supportFrames']),
        region: pick(candidate.region, ['x', 'y', 'width', 'height']),
      })),
      regionConfirmed: project.regionConfirmed,
      ballMark: project.ballMark,
      setup: { ...pick(project.setup, ['activePanel', 'resultsStale']), ballValidation: project.setup.ballValidation },
      clips,
      activeClipId: project.activeClipId,
      view: pick(project.view, ['committedPlaybackTime', 'timelineVisibleSeconds', 'rightPanelCollapsed', 'muted']),
      export: { ...pick(project.export, ['quality', 'mode', 'includeAudio']),
        outputDirectoryId: outputDirectory?.id ?? null,
        outputDirectoryLabel: outputDirectory?.label ?? null },
      settings: { performanceMode: project.settings?.performanceMode || '均衡' },
    };
  }
  function feedbackDto(item, project) {
    const clip = project.clips.find(candidate => {
      const identity = candidate.source === 'manual' ? candidate.feedbackIdentity : candidate.candidateStableId;
      const runId = currentRunFor(project, candidate);
      return identity === item.candidateStableId
        && (candidate.source === 'manual' || (runId ? item.runId === runId : !item.runId));
    });
    return pick({ ...item, clipId: clip?.id }, ['id', 'clipId', 'source', 'status', 'reason', 'missedGoal', 'eventTime', 'clipRange', 'runId', 'createdAt']);
  }
  async function mutate(action) {
    if (writing || hoopJob || ballJob || detectionJob || exportJob || ['running', 'paused'].includes(services.tasks.get()?.status)) fail(409, 'PROJECT_BUSY', '当前有任务或写入正在进行');
    writing = true;
    try { return await action(); } finally { writing = false; }
  }
  async function handle(method, pathname, body) {
    const taskControlRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/tasks\/([a-zA-Z0-9_-]+)\/(pause|resume)$/);
    if (taskControlRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '任务控制只支持 POST');
      const project = current(taskControlRoute[1]); fields(body, []);
      const task = services.tasks.get();
      if (!task || task.id !== taskControlRoute[2] || task.payload?.projectId !== project.id) fail(409, 'TASK_CONFLICT', '当前没有匹配的项目任务');
      if (taskControlRoute[3] === 'pause') {
        if (task.status !== 'running') fail(409, 'TASK_NOT_RUNNING', '当前任务不在运行中');
        const paused = services.tasks.pause();
        if (paused?.status !== 'paused') fail(409, 'PAUSE_UNAVAILABLE', '当前平台或任务阶段暂时无法安全暂停');
        return { status: 200, data: { task: publicTask(paused) } };
      }
      if (task.status !== 'paused') fail(409, 'TASK_NOT_PAUSED', '当前任务没有暂停');
      const resumed = services.tasks.resume({ allowWithoutProcess: Boolean(liveJob(task.id)) });
      if (resumed.restartRequired) fail(409, 'TASK_RECOVERY_REQUIRED', '本地服务已重启，需要从安全检查点重新执行任务');
      return { status: 200, data: { task: publicTask(resumed.task) } };
    }
    const clearSourceRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/source$/);
    if (clearSourceRoute) {
      if (method !== 'DELETE') fail(405, 'METHOD_NOT_ALLOWED', '移除视频只支持 DELETE');
      const project = current(clearSourceRoute[1]); fields(body, ['revision']); checkRevision(project, body.revision);
      const task = services.tasks.get();
      if (['running', 'paused'].includes(task?.status)) {
        if (task.payload?.projectId !== project.id) fail(409, 'PROJECT_BUSY', '当前有其他项目任务正在运行');
        services.tasks.cancel();
      } else if (writing) {
        fail(409, 'PROJECT_BUSY', '当前项目正在保存，请稍后重试');
      }
      const saved = services.projects.clearVideo(project.id);
      return { status: 200, data: { project: dto(saved) } };
    }
    const previewRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/preview(?:\/(cancel))?$/);
    if (previewRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '兼容预览只支持 POST');
      if (previewRoute[2] === 'cancel') {
        const project = current(previewRoute[1]); fields(body, ['taskId']);
        const task = services.tasks.get();
        if (!previewJob || previewJob.id !== body.taskId || task?.id !== body.taskId || task.payload?.projectId !== project.id) fail(409, 'TASK_CONFLICT', '当前没有匹配的预览任务');
        return { status: 200, data: { task: publicTask(services.tasks.cancel()) } };
      }
      return mutate(() => {
        const project = current(previewRoute[1]); fields(body, ['revision']); checkRevision(project, body.revision);
        const asset = sourceAsset(project); if (!asset) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        if (!previewService || typeof previewService.prepare !== 'function') fail(503, 'PREVIEW_UNAVAILABLE', '兼容预览暂时不可用');
        if (previewService.current(project.sourceVideo).complete) return { status: 200, data: { project: dto(project) } };
        const sourceStat = fs.statSync(asset.path);
        const sourceIdentity = JSON.stringify([asset.path, sourceStat.dev, sourceStat.ino, sourceStat.size, sourceStat.mtimeMs, sourceStat.ctimeMs]);
        const task = services.tasks.create('preview', { projectId: project.id, purpose: 'source-preview', revision: body.revision }, { progress: 2, message: '正在准备兼容预览' });
        const job = { id: task.id }; previewJob = job;
        job.done = Promise.resolve().then(async () => {
          try {
            await previewService.prepare({ ...project.sourceVideo, path: asset.path }, {
              isCancelled: () => !jobAlive(job),
              onProcess: process => {
                if (jobAlive(job)) services.tasks.attachProcess(process);
                else if (process) require('./platform-process-control.cjs').createDefaultProcessControl().terminate(process);
              },
              onProgress: progress => { if (jobRunning(job)) services.tasks.update({ progress: Math.max(2, Math.min(99, progress)), message: progress < 90 ? '正在生成兼容视频预览' : '正在生成素材缩略图' }); },
            });
            if (!await waitForJob(job)) return;
            const latest = current(project.id); checkRevision(latest, body.revision);
            const available = sourceAsset(latest); if (!available || available.path !== asset.path) throw new Error('预览期间素材发生变化');
            const nextStat = fs.statSync(available.path);
            if (JSON.stringify([available.path, nextStat.dev, nextStat.ino, nextStat.size, nextStat.mtimeMs, nextStat.ctimeMs]) !== sourceIdentity) throw new Error('预览期间素材发生变化');
            services.tasks.complete({ previewReady: true });
          } catch {
            if (jobAlive(job)) services.tasks.fail('兼容预览生成失败，请检查视频文件');
          } finally {
            if (services.tasks.get()?.id === job.id) services.tasks.detachProcess();
            if (previewJob === job) previewJob = null;
          }
        }).catch(() => {});
        return { status: 202, data: { task: publicTask(task) } };
      });
    }
    const thumbnailsRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/clips\/thumbnails$/);
    if (thumbnailsRoute) {
      if (method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', '候选缩略图只支持读取');
      const project = current(thumbnailsRoute[1]);
      const asset = sourceAsset(project);
      if (!asset) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
      if (typeof thumbnailService?.generate !== 'function') fail(503, 'THUMBNAILS_UNAVAILABLE', '候选缩略图暂时不可用');
      const thumbnails = await thumbnailService.generate(project, asset.path);
      if (!Array.isArray(thumbnails) || thumbnails.length !== project.clips.length
        || thumbnails.some((item, index) => item?.clipId !== project.clips[index].id
          || (item.thumbnailUrl !== null && (typeof item.thumbnailUrl !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(item.thumbnailUrl))))) {
        fail(500, 'THUMBNAILS_INVALID', '候选缩略图生成失败');
      }
      return { status: 200, data: { thumbnails } };
    }
    const hoopRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/hoop-location(?:\/(cancel))?$/);
    if (hoopRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '篮筐自动定位只支持 POST');
      if (hoopRoute[2] === 'cancel') {
        const project = current(hoopRoute[1]); fields(body, ['taskId']);
        const task = services.tasks.get();
        if (!hoopJob || hoopJob.id !== body.taskId || task?.id !== body.taskId || task.payload?.projectId !== project.id) fail(409, 'TASK_CONFLICT', '当前没有匹配的篮筐定位任务');
        return { status: 200, data: { task: publicTask(services.tasks.cancel()) } };
      }
      return mutate(async () => {
        const project = current(hoopRoute[1]); fields(body, ['revision']); checkRevision(project, body.revision);
        if (project.regionConfirmed) fail(409, 'HOOP_ALREADY_CONFIRMED', '篮筐已确认，如需调整请先重新标记');
        if (project.setup?.activePanel !== 'hoop-marking') fail(409, 'HOOP_PANEL_REQUIRED', '请先进入篮筐标记');
        const asset = sourceAsset(project);
        if (!asset) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        const runner = detectionService || require('./detection-service.cjs').createDetectionService();
        const executable = ffmpegPath || require('ffmpeg-static');
        if (typeof runner.locateHoops !== 'function' || !executable) fail(503, 'HOOP_LOCATION_UNAVAILABLE', '篮筐自动定位执行器不可用');
        const stamp = file => { const value = fs.statSync(file); return JSON.stringify([value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs]); };
        const sourceStamp = stamp(asset.path);
        const task = services.tasks.create('hoop-location', { projectId: project.id, purpose: 'setup-hoop-location', revision: body.revision }, { progress: 2, message: '正在准备篮筐自动定位' });
        const job = { id: task.id }; hoopJob = job;
        try {
          const result = await runner.locateHoops({
            ffmpegPath: executable, videoPath: asset.path, duration: project.sourceVideo.duration,
            isCancelled: () => !jobAlive(job),
            onProcess: process => {
              if (jobAlive(job)) services.tasks.attachProcess(process);
              else if (process) require('./platform-process-control.cjs').createDefaultProcessControl().terminate(process);
            },
            onProgress: value => {
              if (!jobRunning(job) || !Number.isFinite(value?.completed) || !Number.isFinite(value?.total) || value.total <= 0) return;
              services.tasks.update({ progress: Math.max(2, Math.min(96, 4 + value.completed / value.total * 92)) });
            },
          });
          if (!await waitForJob(job)) return { status: 200, data: { cancelled: true, task: publicTask(services.tasks.get()) } };
          const latest = current(project.id); checkRevision(latest, body.revision);
          const available = sourceAsset(latest);
          if (!available || available.path !== asset.path || stamp(available.path) !== sourceStamp) throw new Error('定位期间素材发生变化');
          const candidates = Array.isArray(result?.candidates) ? result.candidates : null;
          const validRegion = region => region && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(region[key]))
            && region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0 && region.x + region.width <= 1 && region.y + region.height <= 1;
          if (!candidates || candidates.length > 2 || !Number.isFinite(result?.representativeTime)
            || result.representativeTime < 0 || result.representativeTime > latest.sourceVideo.duration
            || candidates.some(candidate => typeof candidate?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(candidate.id)
              || !Number.isFinite(candidate.confidence) || candidate.confidence < 0 || candidate.confidence > 1
              || !Number.isInteger(candidate.supportFrames) || candidate.supportFrames < 1 || !validRegion(candidate.region))) {
            throw new Error('篮筐自动定位结果无效');
          }
          const saved = services.projects.save({ ...latest, hoopCandidates: candidates });
          services.tasks.complete({ candidateCount: candidates.length });
          return { status: 200, data: { project: dto(saved), localization: {
            candidates: dto(saved).hoopCandidates, representativeTime: result.representativeTime,
          } } };
        } catch (error) {
          if (!jobAlive(job)) return { status: 200, data: { cancelled: true, task: publicTask(services.tasks.get()) } };
          services.tasks.fail('篮筐自动定位失败，请改用手动框选');
          throw error;
        } finally {
          if (services.tasks.get()?.id === job.id) services.tasks.detachProcess();
          if (hoopJob === job) hoopJob = null;
        }
      });
    }
    const debugFramesRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/debug\/([a-zA-Z0-9._-]+)\/frames\/(current|all)\/(\d+)$/);
    if (debugFramesRoute) {
      if (method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', '调试证据只支持读取');
      const project = current(debugFramesRoute[1]); if (!sourceAsset(project)) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
      const offset = Number(debugFramesRoute[4]); if (!Number.isSafeInteger(offset) || offset > 1_000_000) fail(400, 'INVALID_CURSOR', '调试证据分页位置无效');
      const data = debugFrames(project, debugFramesRoute[2], debugFramesRoute[3], offset);
      if (!data) fail(404, 'DEBUG_CANDIDATE_NOT_FOUND', '候选调试证据不存在');
      return { status: 200, data: { evidence: data } };
    }
    const debugRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/debug\/([a-zA-Z0-9._-]+)$/);
    if (debugRoute) {
      if (method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', '调试信息只支持读取');
      const project = current(debugRoute[1]); if (!sourceAsset(project)) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
      const data = candidateDebug(project, debugRoute[2]); if (!data) fail(404, 'DEBUG_CANDIDATE_NOT_FOUND', '候选调试信息不存在');
      return { status: 200, data: { debug: data } };
    }
    const exportRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/export(?:\/(preflight|cancel))?$/);
    if (exportRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '导出操作只支持 POST');
      if (exportRoute[2] === 'cancel') {
        const project = current(exportRoute[1]); fields(body, ['taskId']);
        const task = services.tasks.get();
        if (!exportJob || exportJob.id !== body.taskId || task?.id !== body.taskId || task.payload?.projectId !== project.id) fail(409, 'TASK_CONFLICT', '当前没有匹配的导出任务');
        return { status: 200, data: { task: publicTask(services.tasks.cancel()) } };
      }
      return mutate(() => {
        const project = current(exportRoute[1]); fields(body, ['revision']); checkRevision(project, body.revision);
        const asset = sourceAsset(project); if (!asset) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        const output = fileRegistry.listOutputDirectories().map(item => fileRegistry.resolveOutputDirectory(item.id)).find(item => item?.path === project.export.directory);
        if (!output) fail(409, 'OUTPUT_UNAVAILABLE', '请先选择导出目录');
        const executable = ffmpegPath || require('ffmpeg-static');
        if (!exportService && !executable) fail(503, 'EXPORT_UNAVAILABLE', '导出执行器不可用');
        const runner = exportService || require('./local-export-service.cjs').createLocalExportService({ mediaService: require('./media-service.cjs').createMediaService({ ffmpegPath: executable, createMediaUrl: () => '' }) });
        let plan;
        try { plan = runner.plan({ project, sourcePath: asset.path, outputDirectory: output.path }); }
        catch { fail(409, 'EXPORT_INVALID', '没有可导出的有效片段，或片段范围需要调整'); }
        if (exportRoute[2] === 'preflight') return { status: 200, data: { export: plan.public } };
        const task = services.tasks.create('export', { projectId: project.id, purpose: 'local-export', revision: body.revision, filenames: plan.public.filenames }, { progress: 1, message: '正在准备导出' });
        const startedAt = now(); const job = { id: task.id }; exportJob = job;
        job.done = Promise.resolve().then(async () => {
          try {
            const result = await runner.run(plan, {
              isCancelled: () => !jobAlive(job),
              onProcess: process => { if (jobAlive(job)) services.tasks.attachProcess(process); else if (process) require('./platform-process-control.cjs').createDefaultProcessControl().terminate(process); },
              onProgress: value => {
                if (!jobRunning(job)) return;
                const base = value.phase === 'combine' ? 88 : 2 + (value.index / Math.max(1, value.total)) * 82;
                const span = value.phase === 'combine' ? 11 : 82 / Math.max(1, value.total);
                services.tasks.update({ progress: Math.min(99, base + Math.max(0, Math.min(100, Number(value.percent) || 0)) / 100 * span), elapsedSeconds: Math.max(0, (now() - startedAt) / 1000) });
              },
            });
            if (!await waitForJob(job)) return;
            if (!result || !Array.isArray(result.filenames) || result.filenames.length !== plan.public.filenames.length || result.filenames.some((name, index) => name !== plan.public.filenames[index])) throw new Error('导出结果无效');
            services.tasks.complete({ mode: result.mode, filenames: result.filenames, outputDirectoryId: fileRegistry.listOutputDirectories().find(item => fileRegistry.resolveOutputDirectory(item.id)?.path === output.path)?.id || null });
            services.tasks.update({ elapsedSeconds: Math.max(0, (now() - startedAt) / 1000) });
          } catch {
            if (jobAlive(job)) services.tasks.fail('导出失败，请检查目录空间或片段范围');
          } finally {
            if (services.tasks.get()?.id === job.id) services.tasks.detachProcess();
            if (exportJob === job) exportJob = null;
          }
        }).catch(() => {});
        return { status: 202, data: { task: publicTask(task), export: plan.public } };
      });
    }
    const detectionRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/detection(?:\/(cancel))?$/);
    if (detectionRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '整段识别只支持 POST');
      if (detectionRoute[2] === 'cancel') {
        const project = current(detectionRoute[1]);
        fields(body, ['taskId']);
        const task = services.tasks.get();
        if (!detectionJob || detectionJob.id !== body.taskId || task?.id !== body.taskId || task.payload?.projectId !== project.id) fail(409, 'TASK_CONFLICT', '当前没有匹配的整段识别任务');
        return { status: 200, data: { task: publicTask(services.tasks.cancel()) } };
      }
      return mutate(() => {
        const project = current(detectionRoute[1]);
        fields(body, ['revision']);
        checkRevision(project, body.revision);
        if (!project.regionConfirmed || !project.hoopRegion || !project.ballMark || project.setup.ballValidation?.status !== 'valid') fail(409, 'SETUP_INCOMPLETE', '请先完成篮筐和篮球基准校验');
        const asset = sourceAsset(project);
        if (!asset) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        const stamp = file => { const s = fs.statSync(file); return JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]); };
        const sourceStamp = stamp(asset.path);
        const runner = detectionService || require('./detection-service.cjs').createDetectionService();
        const executable = ffmpegPath || require('ffmpeg-static');
        if (typeof runner.runFullVideo !== 'function' || !executable) fail(503, 'DETECTION_UNAVAILABLE', '整段识别执行器不可用');
        const runId = newRunId(now());
        const performanceMode = project.settings?.performanceMode || '均衡';
        const task = services.tasks.create('detection', { projectId: project.id, purpose: 'full-detection', revision: body.revision, runId, performanceMode }, { progress: 2, message: '正在准备整段识别' });
        const startedAt = now();
        const job = { id: task.id, runId };
        detectionJob = job;
        job.done = Promise.resolve().then(async () => {
          try {
            if (!jobAlive(job)) return;
            const result = await runner.runFullVideo({
              ffmpegPath: executable, videoPath: asset.path, width: project.sourceVideo.width, height: project.sourceVideo.height,
              duration: project.sourceVideo.duration, hoopRegion: project.hoopRegion, performanceMode, runId,
              isCancelled: () => !jobAlive(job),
              onProcess: process => {
                if (jobAlive(job)) services.tasks.attachProcess(process);
                else if (process) require('./platform-process-control.cjs').createDefaultProcessControl().terminate(process);
              },
              onProgress: value => {
                if (!jobRunning(job)) return;
                const elapsed = Math.max(0, (now() - startedAt) / 1000);
                let progress = services.tasks.get()?.progress || 2;
                let processedVideoSeconds = 0;
                if (value?.phase === 'full-scan' && Number.isFinite(value.completed) && Number.isFinite(value.total) && value.total > 0) {
                  progress = Math.max(5, Math.min(83, 5 + value.completed / value.total * 78));
                  processedVideoSeconds = Math.max(0, Math.min(project.sourceVideo.duration, Number(value.time) || 0));
                } else if (value?.phase === 'tracking') progress = 84;
                else if (value?.phase === 'event-verifier') progress = 86;
                else if (value?.phase === 'visual-verifier' && Number.isFinite(value.completed) && Number.isFinite(value.total) && value.total > 0) progress = Math.max(88, Math.min(98, 88 + value.completed / value.total * 10));
                const speed = elapsed > 0 ? processedVideoSeconds / elapsed : 0;
                services.tasks.update({ progress, elapsedSeconds: elapsed, foundClips: 0, processedVideoSeconds, processingSpeed: speed, estimatedRemainingSeconds: speed > 0 ? Math.max(0, (project.sourceVideo.duration - processedVideoSeconds) / speed) : 0 });
              },
            });
            if (!await waitForJob(job)) return;
            const latest = current(project.id);
            checkRevision(latest, body.revision);
            const available = sourceAsset(latest);
            if (!available || available.path !== asset.path || stamp(available.path) !== sourceStamp) throw new Error('识别期间素材发生变化');
            if (!result || result.runId !== runId || !isRunId(result.runId) || !Array.isArray(result.goalCandidates) || !result.summary || !result.model?.algorithm) throw new Error('整段识别结果无效');
            if (result.goalCandidates.some(candidate => !Number.isFinite(candidate?.eventTime) || candidate.eventTime < 0 || candidate.eventTime > project.sourceVideo.duration)) throw new Error('整段识别候选无效');
            const videoIdentity = latest.sourceVideo.fingerprintV2 || latest.sourceVideo.fingerprint;
            if (!videoIdentity) throw new Error('视频身份缺失');
            const candidates = services.clips.normalizeAutomatic(result.goalCandidates, latest.sourceVideo.duration, { source: 'automatic', reviews: latest.candidateReviews || [], videoIdentity });
            const record = buildDetectionRecord({ runId, projectId: latest.id, videoIdentity, legacyVideoFingerprint: latest.sourceVideo.fingerprint || null,
              source: 'automatic', algorithm: result.model.algorithm,
              config: { performanceMode, video: { width: latest.sourceVideo.width, height: latest.sourceVideo.height, duration: latest.sourceVideo.duration, fps: latest.sourceVideo.fps }, hoopRegion: latest.hoopRegion, sampleFps: result.model.sampleFps ?? null },
              candidates: candidatesForDetectionRecord(result.goalCandidates, candidates), summary: result.summary, createdAt: new Date(now()).toISOString() });
            const clips = [...latest.clips.filter(clip => clip.source !== 'automatic'), ...candidates].sort((a, b) => a.start - b.start);
            services.projects.save({ ...latest, clips, detectionResult: result, activeClipId: candidates[0]?.id ?? null,
              setup: { ...latest.setup, activePanel: 'results', resultsStale: false } });
            try { services.detectionRecords.write(latest.id, record); } catch { /* Project remains usable; feedback reports missing provenance instead of inventing it. */ }
            services.tasks.complete({ runId, candidateCount: candidates.length });
            services.tasks.update({ foundClips: candidates.length, elapsedSeconds: Math.max(0, (now() - startedAt) / 1000) });
          } catch {
            if (jobAlive(job)) services.tasks.fail('整段识别失败，请检查素材或重新识别');
          } finally {
            if (services.tasks.get()?.id === job.id) services.tasks.detachProcess();
            if (detectionJob === job) detectionJob = null;
          }
        }).catch(() => { /* Never expose an unhandled task rejection. */ });
        return { status: 202, data: { task: publicTask(task) } };
      });
    }
    const validationRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/ball-validation(?:\/(cancel))?$/);
    if (validationRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '篮球校验只支持 POST');
      if (validationRoute[2] === 'cancel') {
        const project = current(validationRoute[1]);
        fields(body, ['taskId']);
        const task = services.tasks.get();
        if (!ballJob || ballJob.id !== body.taskId || task?.id !== body.taskId || task.payload?.projectId !== project.id) fail(409, 'TASK_CONFLICT', '当前没有匹配的局部校验任务');
        return { status: 200, data: { task: publicTask(services.tasks.cancel()) } };
      }
      return mutate(() => {
        const project = current(validationRoute[1]);
        fields(body, ['revision', 'ballMark']);
        checkRevision(project, body.revision);
        if (!project.regionConfirmed || !project.hoopRegion) fail(409, 'HOOP_REQUIRED', '请先确认篮筐');
        if (project.setup.activePanel !== 'ball-marking') fail(409, 'BALL_PANEL_REQUIRED', '请先进入篮球标记');
        fields(body.ballMark, ['x', 'y', 'width', 'height', 'time']);
        const mark = pick(body.ballMark, ['x', 'y', 'width', 'height', 'time']);
        if (Object.keys(mark).length !== 5 || !Object.values(mark).every(Number.isFinite) || mark.x < 0 || mark.y < 0 || mark.width <= 0 || mark.height <= 0 || mark.x + mark.width > 1 || mark.y + mark.height > 1 || mark.time < 0 || mark.time > project.sourceVideo.duration) fail(400, 'INVALID_BALL_MARK', '篮球标记位置或时间无效');
        const asset = sourceAsset(project);
        if (!asset) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        const stamp = file => { const s = fs.statSync(file); return JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]); };
        const sourceStamp = stamp(asset.path);
        const runner = detectionService || require('./detection-service.cjs').createDetectionService();
        const executable = ffmpegPath || require('ffmpeg-static');
        if (typeof runner.validateManualBall !== 'function' || !executable) fail(503, 'VALIDATION_UNAVAILABLE', '局部校验执行器不可用');
        const task = services.tasks.create('ball-tracking', { projectId: project.id, purpose: 'setup-validation', revision: body.revision, ballMark: mark }, { message: '正在校验篮球局部轨迹' });
        const startedAt = now();
        const job = { id: task.id };
        ballJob = job;
        // Keep the mutation lock until the cancelled runner has actually settled.
        // No fire-and-forget rejection or late completion may overwrite a newer job.
        job.done = Promise.resolve().then(async () => {
          try {
            if (!jobAlive(job)) return;
            const result = await runner.validateManualBall({
              ffmpegPath: executable, videoPath: asset.path, width: project.sourceVideo.width, height: project.sourceVideo.height,
              duration: project.sourceVideo.duration, hoopRegion: project.hoopRegion, ballMark: mark,
              isCancelled: () => !jobAlive(job),
              onProcess: process => {
                if (jobAlive(job)) services.tasks.attachProcess(process);
                else if (process) require('./platform-process-control.cjs').createDefaultProcessControl().terminate(process);
              },
              onProgress: value => {
                if (!jobRunning(job) || !Number.isFinite(value?.completed) || !Number.isFinite(value?.total) || value.total <= 0) return;
                services.tasks.update({ progress: Math.max(0, Math.min(99, value.completed / value.total * 99)), elapsedSeconds: Math.max(0, (now() - startedAt) / 1000) });
              },
            });
            if (!await waitForJob(job)) return;
            const latest = current(project.id);
            checkRevision(latest, body.revision);
            const available = sourceAsset(latest);
            if (!available || available.path !== asset.path || stamp(available.path) !== sourceStamp) throw new Error('校验期间素材发生变化');
            const count = result?.summary?.trackedFrames;
            if (!result || !Number.isFinite(result.start) || !Number.isFinite(result.end) || result.start < 0 || result.end < result.start || result.end - result.start > 2.501 || result.end > project.sourceVideo.duration + 0.001 || !Number.isInteger(count) || count < 0 || !Array.isArray(result.frames) || count > result.frames.length || !Array.isArray(result.goalCandidates) || result.goalCandidates.length !== 0) throw new Error('局部校验结果无效');
            const validation = { status: count > 0 ? 'valid' : 'invalid', start: result.start, end: result.end, trackedFrames: count, checkedAt: new Date(now()).toISOString() };
            services.projects.save({ ...latest, ballMark: mark, ballTrackingResult: result, activeClipId: null,
              setup: { ...latest.setup, activePanel: count > 0 ? 'source-preview' : 'ball-marking', ballValidation: validation,
                resultsStale: Boolean(latest.setup.resultsStale || latest.detectionResult || latest.clips.some(clip => clip.source === 'automatic')) } });
            services.tasks.complete({ validation });
          } catch {
            if (jobAlive(job)) services.tasks.fail('篮球局部校验失败，请重新标记或检查素材');
          } finally {
            if (services.tasks.get()?.id === job.id) services.tasks.detachProcess();
            if (ballJob === job) ballJob = null;
          }
        }).catch(() => { /* Storage failure may also prevent recording failure; never leak an unhandled runner rejection. */ });
        return { status: 202, data: { task: publicTask(task) } };
      });
    }
    const clipRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/clips$/);
    if (clipRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '片段操作只支持 POST');
      return mutate(() => {
        const project = current(clipRoute[1]);
        fields(body, ['revision', 'action', ...(body?.action === 'add-manual' ? ['start', 'duration', 'name'] : ['clipId'])]);
        checkRevision(project, body.revision);
        if (!sourceAsset(project)) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        if (body.action === 'add-manual') {
          if (!Number.isFinite(body.start) || !Number.isFinite(body.duration) || body.start < 0 || body.duration < 0.2 || body.start + body.duration > project.sourceVideo.duration) fail(400, 'INVALID_RANGE', '手动片段范围无效');
          if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 160)) fail(400, 'INVALID_NAME', '片段名称无效');
          const start = Number(body.start.toFixed(3)), end = Number((body.start + body.duration).toFixed(3));
          const duration = Number((end - start).toFixed(3));
          if (duration < 0.2 || end > project.sourceVideo.duration) fail(400, 'INVALID_RANGE', '手动片段范围无效');
          const validation = validateManualRange(start, end, project.clips, project.sourceVideo.duration);
          if (!validation.valid) fail(409, 'CLIP_RANGE_CONFLICT', validation.reason);
          const clip = { id: crypto.randomUUID(), feedbackIdentity: crypto.randomUUID(), name: body.name?.trim() || `手动片段 ${project.clips.length + 1}`, source: 'manual', start, duration, selected: true };
          project.clips = [...project.clips, clip].sort((a, b) => a.start - b.start);
          return { status: 201, data: { project: dto(services.projects.save(project)), clipId: clip.id } };
        }
        if (!['delete', 'restore'].includes(body.action)) fail(400, 'INVALID_CLIP_ACTION', '片段操作无效');
        const clip = project.clips.find(item => item.id === body.clipId);
        if (!clip) fail(404, 'CLIP_NOT_FOUND', '片段不存在');
        if (body.action === 'delete') {
          clip.isDeleted = true; clip.selected = false;
        } else {
          if (!clip.isDeleted) fail(409, 'CLIP_NOT_DELETED', '片段没有被删除');
          if (isManualClip(clip) || clip.reviewStatus !== 'false_positive') {
            const validation = validateManualRange(clip.start, clip.start + clip.duration, project.clips.filter(item => item.id !== clip.id), project.sourceVideo.duration);
            if (!validation.valid) fail(409, 'CLIP_RANGE_CONFLICT', '原范围已被占用或无效，不能恢复片段');
          }
          clip.isDeleted = false; clip.selected = false;
        }
        return { status: 200, data: { project: dto(services.projects.save(project)) } };
      });
    }
    const relocationRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/relocate\/(preview|commit|cancel)$/);
    if (relocationRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '重新定位只支持 POST');
      return mutate(async () => {
        const project = current(relocationRoute[1]);
        if (!project.sourceVideo) fail(409, 'SOURCE_REQUIRED', '当前项目没有需要重新定位的视频');
        for (const [token, pending] of relocationConfirmations) if (pending.expiresAt <= now()) relocationConfirmations.delete(token);
        if (relocationRoute[2] === 'cancel') {
          fields(body, ['confirmationToken']);
          if (relocationConfirmations.get(body.confirmationToken)?.projectId !== project.id) fail(409, 'CONFIRMATION_REQUIRED', '待确认操作不存在');
          relocationConfirmations.delete(body.confirmationToken);
          return { status: 200, data: { cancelled: true } };
        }
        const commit = relocationRoute[2] === 'commit';
        fields(body, ['revision', 'assetId', ...(commit ? ['confirmationToken'] : [])]);
        checkRevision(project, body.revision);
        const pending = commit ? relocationConfirmations.get(body.confirmationToken) : null;
        if (commit && (!pending || pending.projectId !== project.id || pending.revision !== body.revision || pending.assetId !== body.assetId)) fail(409, 'CONFIRMATION_REQUIRED', '请重新选择并确认替代视频');
        if (!commit && relocationConfirmations.size >= 32) fail(429, 'TOO_MANY_PREVIEWS', '待确认重新定位过多，请稍后重试');
        const asset = fileRegistry.resolveAsset(body.assetId);
        if (!asset) fail(404, 'ASSET_NOT_FOUND', '视频不存在或暂时不可用，请重新选择');
        const stamp = () => {
          if (fileRegistry.resolveAsset(body.assetId)?.path !== asset.path) fail(409, 'ASSET_CHANGED', '视频已变化，请重新选择');
          const stat = fs.statSync(asset.path);
          return JSON.stringify([asset.path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
        };
        const beforeStamp = stamp();
        if (commit && beforeStamp !== pending.stamp) fail(409, 'ASSET_CHANGED', '视频文件已变化，请重新选择');
        const probed = await createVideoFile(asset.path);
        const video = { ...probed, path: asset.path, name: asset.name };
        if (stamp() !== beforeStamp) fail(409, 'ASSET_CHANGED', '读取期间视频文件已变化');
        checkRevision(current(project.id), body.revision);
        if (commit && pending.expiresAt <= now()) fail(409, 'CONFIRMATION_REQUIRED', '确认已过期，请重新选择');
        const comparison = services.projects.compareReplacement(project.id, video).comparison;
        const videoIdentity = JSON.stringify(createProjectState(video).sourceVideo);
        if (commit && (videoIdentity !== pending.videoIdentity || JSON.stringify(comparison) !== pending.comparisonIdentity)) fail(409, 'ASSET_CHANGED', '视频信息已变化，请重新选择');
        if (!commit) {
          const confirmationToken = crypto.randomBytes(24).toString('hex'), expiresAt = now() + 300000;
          relocationConfirmations.set(confirmationToken, { projectId: project.id, revision: body.revision, assetId: body.assetId, stamp: beforeStamp, videoIdentity, comparisonIdentity: JSON.stringify(comparison), expiresAt });
          return { status: 200, data: { comparison, confirmationToken, expiresAt } };
        }
        const replaced = services.projects.replaceVideo(project.id, video, comparison.requiresConfirmation);
        if (!replaced.saved) fail(409, 'CONFIRMATION_REQUIRED', '替代视频差异需要再次确认');
        relocationConfirmations.delete(body.confirmationToken);
        return { status: 200, data: { project: dto(replaced.project) } };
      });
    }
    const reimportRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/reimport\/(preview|commit|cancel)$/);
    if (reimportRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '重新导入只支持 POST');
      return mutate(async () => {
        const project = current(reimportRoute[1]);
        for (const [token, pending] of reimportConfirmations) if (pending.expiresAt <= now()) reimportConfirmations.delete(token);
        if (reimportRoute[2] === 'cancel') {
          fields(body, ['confirmationToken']);
          if (reimportConfirmations.get(body.confirmationToken)?.projectId !== project.id) fail(409, 'CONFIRMATION_REQUIRED', '待确认操作不存在');
          reimportConfirmations.delete(body.confirmationToken);
          return { status: 200, data: { cancelled: true } };
        }
        const commit = reimportRoute[2] === 'commit';
        fields(body, ['revision', 'assetId', ...(commit ? ['confirmationToken'] : [])]);
        checkRevision(project, body.revision);
        const pending = commit ? reimportConfirmations.get(body.confirmationToken) : null;
        if (commit && (!pending || pending.projectId !== project.id || pending.revision !== body.revision || pending.assetId !== body.assetId)) fail(409, 'CONFIRMATION_REQUIRED', '请重新预览并确认要导入的视频');
        if (!commit && reimportConfirmations.size >= 32) fail(429, 'TOO_MANY_PREVIEWS', '待确认导入过多，请稍后重试');
        const asset = fileRegistry.resolveAsset(body.assetId);
        if (!asset) fail(404, 'ASSET_NOT_FOUND', '视频不存在或暂时不可用，请重新选择');
        const stamp = () => {
          if (fileRegistry.resolveAsset(body.assetId)?.path !== asset.path) fail(409, 'ASSET_CHANGED', '视频已变化，请重新选择');
          const stat = fs.statSync(asset.path);
          return JSON.stringify([asset.path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
        };
        const beforeStamp = stamp();
        if (commit && beforeStamp !== pending.stamp) fail(409, 'ASSET_CHANGED', '视频文件已变化，请重新预览');
        const video = await createVideoFile(asset.path);
        if (stamp() !== beforeStamp) fail(409, 'ASSET_CHANGED', '读取期间视频文件已变化');
        checkRevision(current(project.id), body.revision);
        if (commit && pending.expiresAt <= now()) fail(409, 'CONFIRMATION_REQUIRED', '确认已过期，请重新预览');
        if (['running', 'paused'].includes(services.tasks.get()?.status)) fail(409, 'PROJECT_BUSY', '读取期间已启动任务');
        const base = createProjectState({ ...video, path: asset.path, name: asset.name });
        const videoIdentity = JSON.stringify(base.sourceVideo);
        if (commit && videoIdentity !== pending.videoIdentity) fail(409, 'ASSET_CHANGED', '视频信息已变化，请重新预览');
        const impact = {
          removedAutomaticClips: project.clips.filter(clip => clip.source !== 'manual').map(rangeSummary),
          removedDeletedAutomaticClips: (project.deletedClips || []).filter(clip => clip.source !== 'manual').map(rangeSummary),
          removedManualClips: [...project.clips, ...(project.deletedClips || [])].filter(clip => clip.source === 'manual').map(rangeSummary),
          clearedReviewCount: project.candidateReviews.length,
          clearsMarkingsAndDetection: true, resetsProjectSettings: true, startsNewProject: true,
          sourceVideo: { assetId: asset.id, name: asset.name, duration: base.sourceVideo.duration },
        };
        if (!commit) {
          const confirmationToken = crypto.randomBytes(24).toString('hex'), expiresAt = now() + 300000;
          reimportConfirmations.set(confirmationToken, { projectId: project.id, revision: body.revision, assetId: body.assetId, stamp: beforeStamp, videoIdentity, expiresAt });
          return { status: 200, data: { impact, confirmationToken, expiresAt, revision: body.revision } };
        }
        // Start clean, including a fresh project ID. Historical immutable records
        // stay under the old ID and are never exposed as this project's feedback.
        const saved = services.projects.save(base);
        reimportConfirmations.clear(); relocationConfirmations.clear(); rangeConfirmations.clear();
        return { status: 200, data: { project: dto(saved) } };
      });
    }
    const setupRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/setup$/);
    if (setupRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '准备流程操作只支持 POST');
      return mutate(() => {
        const project = current(setupRoute[1]);
        fields(body, ['revision', 'action', ...(body?.action === 'confirm-hoop' ? ['region'] : [])]);
        checkRevision(project, body.revision);
        if (!sourceAsset(project)) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        const hasResults = Boolean(project.detectionResult || project.clips.some(clip => clip.source === 'automatic'));
        const stale = () => { project.setup.resultsStale = Boolean(project.setup.resultsStale || hasResults); };
        switch (body.action) {
          case 'open-hoop': project.setup.activePanel = 'hoop-marking'; break;
          case 'open-ball':
            if (!project.regionConfirmed || !project.hoopRegion) fail(409, 'HOOP_REQUIRED', '请先确认目标篮筐');
            project.setup.activePanel = 'ball-marking'; break;
          case 'source-preview': project.setup.activePanel = 'source-preview'; break;
          case 'confirm-hoop': {
            if (project.setup.activePanel !== 'hoop-marking') fail(409, 'HOOP_PANEL_REQUIRED', '请先主动进入篮筐标记');
            fields(body.region, ['x', 'y', 'width', 'height']);
            const { x, y, width, height } = body.region;
            if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 0.02 || height < 0.02 || x + width > 1 || y + height > 1) fail(400, 'INVALID_HOOP', '篮筐区域无效或超出画面');
            project.hoopRegion = { x, y, width, height };
            project.hoopCandidates = []; project.regionConfirmed = true;
            project.activeClipId = null; project.setup.activePanel = 'source-preview'; stale();
            break;
          }
          case 'clear-hoop':
            project.hoopRegion = null; project.hoopCandidates = []; project.regionConfirmed = false;
            // Clearing the hoop also invalidates the dependent basketball baseline.
            project.ballMark = null; project.ballTrackingResult = null; project.setup.ballValidation = null;
            project.setup.activePanel = 'source-preview'; stale(); break;
          case 'clear-ball':
            project.ballMark = null; project.ballTrackingResult = null; project.setup.ballValidation = null;
            project.setup.activePanel = 'source-preview'; stale(); break;
          default: fail(400, 'INVALID_SETUP_ACTION', '准备流程操作无效');
        }
        return { status: 200, data: { project: dto(services.projects.save(project)) } };
      });
    }
    const rangeRoute = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)\/clip-range\/(preview|commit|cancel)$/);
    if (rangeRoute) {
      if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '范围操作只支持 POST');
      return mutate(() => {
        const project = current(rangeRoute[1]);
        if (rangeRoute[2] === 'cancel') {
          fields(body, ['confirmationToken']);
          const pending = rangeConfirmations.get(body.confirmationToken);
          if (!pending || pending.projectId !== project.id) fail(409, 'CONFIRMATION_REQUIRED', '待确认操作不存在');
          rangeConfirmations.delete(body.confirmationToken);
          return { status: 200, data: { cancelled: true } };
        }
        const commit = rangeRoute[2] === 'commit';
        fields(body, ['revision', 'clipId', 'context', 'action', 'start', 'duration', ...(commit ? ['confirmationToken'] : [])]);
        checkRevision(project, body.revision);
        if (!['source', 'clip'].includes(body.context) || !['resize', 'restore-ai'].includes(body.action)) fail(400, 'INVALID_RANGE_ACTION', '范围操作或时间轴类型无效');
        const clip = project.clips.find(item => item.id === body.clipId && !item.isDeleted);
        if (!clip) fail(404, 'CLIP_NOT_FOUND', '片段不存在或已删除');
        if (!sourceAsset(project)) fail(409, 'SOURCE_UNAVAILABLE', '原视频暂时不可用，请重新选择视频');
        let nextRange;
        if (body.action === 'restore-ai') {
          if (body.start !== undefined || body.duration !== undefined) fail(400, 'INVALID_FIELDS', 'AI 范围只能从项目读取');
          if (!Number.isFinite(clip.aiStart) || !Number.isFinite(clip.aiDuration)) fail(409, 'AI_RANGE_MISSING', '片段没有 AI 推荐范围');
          nextRange = { start: clip.aiStart, duration: clip.aiDuration };
        } else {
          if (!Number.isFinite(body.start) || !Number.isFinite(body.duration)) fail(400, 'INVALID_RANGE', '范围必须使用有限数值');
          nextRange = { start: body.start, duration: body.duration };
        }
        const plan = services.clips.planRangeChange(project.clips, clip.id, nextRange, project.sourceVideo.duration, { allowNeighborShift: body.context === 'clip' });
        if (plan.status === 'blocked') fail(409, 'RANGE_BLOCKED', plan.message);
        const target = plan.clips.find(item => item.id === clip.id);
        const changes = [target, ...plan.affected].map(after => ({ before: rangeSummary(project.clips.find(item => item.id === after.id)), after: rangeSummary(after) }));
        const signature = JSON.stringify({ projectId: project.id, revision: body.revision, clipId: clip.id, context: body.context, action: body.action, nextRange, changes });
        for (const [key, item] of rangeConfirmations) if (item.expiresAt <= now()) rangeConfirmations.delete(key);
        if (!commit) {
          if (rangeConfirmations.size >= 64) fail(429, 'TOO_MANY_PREVIEWS', '待确认操作过多，请稍后重试');
          const confirmationToken = crypto.randomBytes(24).toString('hex');
          const expiresAt = now() + 5 * 60 * 1000;
          rangeConfirmations.set(confirmationToken, { signature, expiresAt, projectId: project.id });
          return { status: 200, data: { status: plan.status, changes, confirmationToken, expiresAt, revision: body.revision } };
        }
        const pending = rangeConfirmations.get(body.confirmationToken);
        if (!pending || pending.signature !== signature) fail(409, 'CONFIRMATION_REQUIRED', '请重新预览并确认本次范围调整');
        project.clips = plan.clips;
        if (body.context === 'clip') {
          const time = body.action === 'restore-ai' ? target.start : Math.max(target.start, Math.min(target.start + target.duration, project.view.committedPlaybackTime));
          project.view.committedPlaybackTime = time;
          project.view.playheadSeconds = time;
          if (body.action === 'restore-ai') project.view.timelineVisibleSeconds = Math.max(2, Math.min(6, target.duration));
        }
        const saved = services.projects.save(project);
        rangeConfirmations.delete(body.confirmationToken);
        return { status: 200, data: { project: dto(saved) } };
      });
    }
    if (pathname === '/api/v1/projects' && method === 'POST') return mutate(async () => {
      fields(body, ['assetId']);
      if (services.projects.loadCurrent()) fail(409, 'PROJECT_EXISTS', '已有当前项目；本接口不会覆盖，请先完成项目切换确认流程');
      const asset = fileRegistry.resolveAsset(body.assetId);
      if (!asset) fail(404, 'ASSET_NOT_FOUND', '视频不存在或暂时不可用，请重新选择');
      const video = await createVideoFile(asset.path);
      if (fileRegistry.resolveAsset(body.assetId)?.path !== asset.path) fail(409, 'ASSET_CHANGED', '视频已变化，请重新选择');
      if (services.projects.loadCurrent() || ['running', 'paused'].includes(services.tasks.get()?.status)) fail(409, 'PROJECT_CONFLICT', '解析期间项目或任务已变化，请重新操作');
      const project = services.projects.save(createProjectState({ ...video, path: asset.path, name: asset.name }));
      return { status: 201, data: { project: dto(project) } };
    });
    const match = pathname.match(/^\/api\/v1\/projects\/([a-zA-Z0-9-]+)(?:\/(feedback)(?:\/([a-zA-Z0-9._-]{1,128}))?)?$/);
    if (!match) fail(404, 'NOT_FOUND', '接口不存在');
    const [, projectId, feedback, feedbackId] = match;
    if (method === 'GET') {
      if (projectId === 'current' && !feedback) return { status: 200, data: { project: dto(services.projects.loadCurrent()) } };
      const project = current(projectId);
      if (feedbackId) fail(404, 'NOT_FOUND', '接口不存在');
      return { status: 200, data: feedback ? { feedback: services.feedback.list(project.id).map(item => feedbackDto(item, project)) } : { project: dto(project) } };
    }
    return mutate(() => {
      const project = current(projectId);
      if (!feedback && method === 'PATCH') {
        fields(body, ['revision', 'name', 'activeClipId', 'selections', 'view', 'export', 'settings']); checkRevision(project, body.revision);
        if (body.name !== undefined) {
          if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 160) fail(400, 'INVALID_NAME', '项目名无效');
          project.name = body.name;
        }
        if (body.selections !== undefined) {
          if (!Array.isArray(body.selections)) fail(400, 'INVALID_SELECTION', '片段选择无效');
          const seen = new Set();
          for (const item of body.selections) {
            fields(item, ['clipId', 'selected']);
            const clip = project.clips.find(clip => clip.id === item.clipId);
            if (!clip || seen.has(item.clipId) || typeof item.selected !== 'boolean' || (item.selected && (clip.isDeleted || clip.needsReconfirmation || clip.reviewStatus === 'false_positive'))) fail(400, 'INVALID_SELECTION', '片段选择无效');
            seen.add(item.clipId); clip.selected = item.selected;
          }
        }
        if (body.activeClipId !== undefined) {
          if (body.activeClipId !== null && !project.clips.some(clip => clip.id === body.activeClipId && !clip.isDeleted)) fail(400, 'INVALID_ACTIVE_CLIP', '当前片段无效');
          project.activeClipId = body.activeClipId;
        }
        if (body.view !== undefined) {
          fields(body.view, ['committedPlaybackTime', 'timelineVisibleSeconds', 'rightPanelCollapsed', 'muted']);
          const { committedPlaybackTime: time, timelineVisibleSeconds, rightPanelCollapsed, muted } = body.view;
          if (time !== undefined && (!Number.isFinite(time) || time < 0 || time > project.sourceVideo.duration)) fail(400, 'INVALID_TIME', '播放时间无效');
          if (timelineVisibleSeconds !== undefined && (!Number.isFinite(timelineVisibleSeconds) || timelineVisibleSeconds < 2 || timelineVisibleSeconds > 6)) fail(400, 'INVALID_VIEW', '时间轴缩放无效');
          if (rightPanelCollapsed !== undefined && typeof rightPanelCollapsed !== 'boolean') fail(400, 'INVALID_VIEW', '面板设置无效');
          if (muted !== undefined && typeof muted !== 'boolean') fail(400, 'INVALID_VIEW', '播放设置无效');
          Object.assign(project.view, body.view);
        }
        if (body.export !== undefined) {
          fields(body.export, ['outputDirectoryId', 'quality', 'mode', 'includeAudio']);
          const settings = body.export;
          if (settings.quality !== undefined && !['original', '1080p', '720p', '540p'].includes(settings.quality)) fail(400, 'INVALID_EXPORT', '导出质量无效');
          if (settings.mode !== undefined && !['combined', 'individual'].includes(settings.mode)) fail(400, 'INVALID_EXPORT', '导出方式无效');
          if (settings.includeAudio !== undefined && typeof settings.includeAudio !== 'boolean') fail(400, 'INVALID_EXPORT', '音频设置无效');
          if (settings.outputDirectoryId !== undefined) {
            const output = fileRegistry.resolveOutputDirectory(settings.outputDirectoryId);
            if (!output) fail(400, 'INVALID_OUTPUT', '导出目录暂时不可用，请重新选择');
            project.export.directory = output.path;
          }
          Object.assign(project.export, pick(settings, ['quality', 'mode', 'includeAudio']));
        }
        if (body.settings !== undefined) {
          fields(body.settings, ['performanceMode']);
          if (body.settings.performanceMode !== undefined && !['节能', '均衡', '高性能'].includes(body.settings.performanceMode)) fail(400, 'INVALID_SETTINGS', '性能模式无效');
          Object.assign(project.settings, pick(body.settings, ['performanceMode']));
        }
        return { status: 200, data: { project: dto(services.projects.save(project)) } };
      }
      if (feedback && !feedbackId && method === 'POST') {
        fields(body, ['revision', 'clipId', 'status', 'reason']); checkRevision(project, body.revision);
        if (project.setup?.resultsStale || !sourceAsset(project)) fail(409, 'FEEDBACK_UNAVAILABLE', '素材不可用或识别结果已过期');
        const clip = project.clips.find(item => item.id === body.clipId && !item.isDeleted && !item.needsReconfirmation);
        if (!clip) fail(404, 'CLIP_NOT_FOUND', '片段不存在或需要重新确认');
        if (!['confirmed_goal', 'false_positive'].includes(body.status) || (body.status === 'false_positive' && !REASONS.has(body.reason)) || (body.status === 'confirmed_goal' && body.reason !== undefined)) fail(400, 'INVALID_FEEDBACK', '反馈类型或原因无效');
        const manual = clip.source === 'manual';
        if (manual && body.status !== 'confirmed_goal') fail(400, 'INVALID_FEEDBACK', '手动片段仅支持漏检反馈');
        const identity = manual ? clip.feedbackIdentity : clip.candidateStableId;
        if (!identity) fail(409, 'IDENTITY_MISSING', '片段缺少稳定反馈身份');
        if (!manual && !Number.isFinite(clip.eventTime)) fail(409, 'EVENT_TIME_MISSING', '候选缺少进球时间，不能生成反馈');
        const result = clip.source === 'manual-ball' ? project.ballTrackingResult : project.detectionResult;
        const candidate = result?.goalCandidates?.find(item => item.candidateStableId === identity || (!item.candidateStableId && Number.isFinite(clip.eventTime) && item.eventTime === clip.eventTime));
        const trackId = candidate?.trackId;
        const algorithmTrack = !manual && trackId !== undefined ? (result?.frames || [])
          .filter(frame => frame.detections?.some(item => item.classKey === 'sports_ball' && item.trackId === trackId)) : [];
        const payload = { projectId: project.id, candidateStableId: identity, source: clip.source,
          videoFingerprint: project.sourceVideo.fingerprint, videoFingerprintV2: project.sourceVideo.fingerprintV2,
          runId: result?.runId, status: body.status, reason: body.reason, missedGoal: manual,
          hoopRegion: project.hoopRegion, algorithmTrack,
          ...(manual ? { clipRange: { start: clip.start, end: clip.start + clip.duration } } : { eventTime: clip.eventTime }),
        };
        // Snapshot provenance is resolved again by the core service from immutable records.
        let saved;
        try { saved = services.feedback.submit(payload); } catch (error) {
          if (error.message.includes('已存在')) fail(409, 'FEEDBACK_EXISTS', '反馈已提交，请先撤销');
          throw error;
        }
        return { status: 201, data: { feedback: feedbackDto(saved, project), project: dto(project) } };
      }
      if (feedbackId && method === 'DELETE') {
        fields(body, ['revision']); checkRevision(project, body.revision);
        if (!services.feedback.list(project.id).some(item => item.id === feedbackId)) fail(404, 'FEEDBACK_NOT_FOUND', '反馈不存在');
        const deleted = services.feedback.delete({ projectId: project.id, id: feedbackId });
        return { status: 200, data: { deleted, project: dto(project) } };
      }
      fail(405, 'METHOD_NOT_ALLOWED', '该接口不支持此操作');
    });
  }
  return { handle };
}

module.exports = { ApiError, createLocalProjectApi };
