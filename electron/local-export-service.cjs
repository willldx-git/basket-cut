const fs = require('node:fs');
const path = require('node:path');
const { normalizeExportRequest, buildOutputPlan, estimateExportBytes, buildClipTranscodeArgs } = require('./exporter.cjs');
const { cleanExportTempDirectory } = require('./cache-manager.cjs');

const safeName = file => path.basename(file);
const concatLine = file => `file '${file.replaceAll("'", "'\\''")}'`;
const stamp = (fileSystem, target) => {
  const stat = fileSystem.statSync(target);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
};
const directoryStamp = (fileSystem, target) => {
  const stat = fileSystem.statSync(target);
  return `${stat.dev}:${stat.ino}`;
};

function createLocalExportService({ mediaService, fileSystem = fs } = {}) {
  if (typeof mediaService?.runFfmpeg !== 'function') throw new Error('导出服务需要媒体执行器');

  function plan({ project, sourcePath, outputDirectory }) {
    const clips = (project.clips || []).filter(clip => clip.selected && !clip.isDeleted && !clip.deleted && !clip.needsReconfirmation && clip.reviewStatus !== 'false_positive');
    const request = normalizeExportRequest({
      projectId: project.id, sourcePath, outputDirectory, clips,
      quality: project.export.quality, mode: project.export.mode,
      includeAudio: project.sourceVideo.audioCodec ? project.export.includeAudio : false,
      conflictPolicy: 'rename', baseName: project.name,
    }, project.sourceVideo.duration);
    if (fileSystem.realpathSync(sourcePath) !== sourcePath || fileSystem.realpathSync(outputDirectory) !== outputDirectory || !fileSystem.statSync(sourcePath).isFile() || !fileSystem.statSync(outputDirectory).isDirectory()) throw new Error('导出素材或目录不可用');
    const output = buildOutputPlan(request, fileSystem.existsSync);
    return {
      request, outputPaths: output.outputPaths, sourceStamp: stamp(fileSystem, sourcePath), outputStamp: directoryStamp(fileSystem, outputDirectory),
      public: {
        clipCount: request.clips.length,
        totalDuration: request.clips.reduce((sum, clip) => sum + clip.duration, 0),
        estimatedBytes: estimateExportBytes({ clips: request.clips, quality: request.quality, includeAudio: request.includeAudio, width: project.sourceVideo.width, height: project.sourceVideo.height, fps: project.sourceVideo.fps }),
        filenames: output.outputPaths.map(safeName), conflictsRenamed: output.conflicts.map(safeName),
      },
    };
  }

  async function run(planValue, { isCancelled, onProgress, onProcess } = {}) {
    const { request, outputPaths } = planValue;
    const validateIdentity = () => {
      if (fileSystem.realpathSync(request.sourcePath) !== request.sourcePath || fileSystem.realpathSync(request.outputDirectory) !== request.outputDirectory
        || stamp(fileSystem, request.sourcePath) !== planValue.sourceStamp || directoryStamp(fileSystem, request.outputDirectory) !== planValue.outputStamp) throw new Error('导出素材或目录已变化');
    };
    const publish = (temporary, target) => {
      validateIdentity();
      // Temp and destination share a directory/filesystem. link is atomic and refuses an existing target.
      fileSystem.linkSync(temporary, target);
      fileSystem.unlinkSync(temporary);
    };
    validateIdentity();
    const temporaryDirectory = fileSystem.mkdtempSync(path.join(request.outputDirectory, '.basketcut-export-'));
    const completed = [];
    try {
      const parts = [];
      for (let index = 0; index < request.clips.length; index += 1) {
        if (isCancelled?.()) throw new Error('任务已取消');
        validateIdentity();
        const part = path.join(temporaryDirectory, `part-${String(index + 1).padStart(3, '0')}.mp4`);
        const built = buildClipTranscodeArgs({ sourcePath: request.sourcePath, outputPath: part, clip: request.clips[index], quality: request.quality, includeAudio: request.includeAudio });
        await mediaService.runFfmpeg(built.args, { duration: built.duration, isCancelled, onProcess, onProgress: percent => onProgress?.({ phase: 'clip', index, total: request.clips.length, percent }) });
        if (isCancelled?.()) throw new Error('任务已取消');
        if (request.mode === 'individual') {
          publish(part, outputPaths[index]);
          completed.push(outputPaths[index]);
        } else parts.push(part);
      }
      if (request.mode === 'combined') {
        if (isCancelled?.()) throw new Error('任务已取消');
        const list = path.join(temporaryDirectory, 'concat.txt');
        fileSystem.writeFileSync(list, parts.map(concatLine).join('\n'), 'utf8');
        const ready = path.join(temporaryDirectory, 'combined-ready.mp4');
        await mediaService.runFfmpeg(['-y', '-hide_banner', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', ready], {
          duration: request.clips.reduce((sum, clip) => sum + clip.duration, 0), isCancelled, onProcess,
          onProgress: percent => onProgress?.({ phase: 'combine', index: request.clips.length, total: request.clips.length, percent }),
        });
        if (isCancelled?.()) throw new Error('任务已取消');
        publish(ready, outputPaths[0]);
        completed.push(outputPaths[0]);
      }
      return { mode: request.mode, outputPaths: completed, filenames: completed.map(safeName) };
    } finally {
      try {
        if (fileSystem.realpathSync(request.outputDirectory) === request.outputDirectory && directoryStamp(fileSystem, request.outputDirectory) === planValue.outputStamp) cleanExportTempDirectory(temporaryDirectory, request.outputDirectory);
      } catch { /* Directory identity changed: never follow a replacement link while cleaning. */ }
    }
  }

  return { plan, run };
}

module.exports = { createLocalExportService };
