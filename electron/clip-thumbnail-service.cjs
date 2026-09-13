const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function createClipThumbnailService({ dataDirectory, runFfmpeg, fileSystem = fs } = {}) {
  if (typeof dataDirectory !== 'string' || !path.isAbsolute(dataDirectory)) throw new Error('缩略图服务需要绝对数据目录');
  if (typeof runFfmpeg !== 'function') throw new Error('缩略图服务需要 FFmpeg 执行器');
  const cacheRoot = path.join(dataDirectory, 'cache', 'candidate-thumbnails');

  async function generate(project, sourcePath) {
    if (!project?.sourceVideo || !Array.isArray(project.clips)) throw new Error('缩略图项目数据无效');
    if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || !fileSystem.existsSync(sourcePath) || !fileSystem.statSync(sourcePath).isFile()) {
      return project.clips.map(clip => ({ clipId: clip.id, thumbnailUrl: null }));
    }
    const stat = fileSystem.statSync(sourcePath);
    const sourceIdentity = project.sourceVideo.fingerprintV2 || `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const sourceKey = crypto.createHash('sha256').update(String(sourceIdentity)).digest('hex').slice(0, 24);
    const directory = path.join(cacheRoot, sourceKey);
    fileSystem.mkdirSync(directory, { recursive: true });
    const results = [];
    for (const clip of project.clips) {
      const captureAt = Math.max(0, Math.min(project.sourceVideo.duration, clip.thumbnailTime ?? clip.eventTime ?? clip.start + Math.min(clip.duration / 2, 2)));
      const clipKey = crypto.createHash('sha256').update(`${String(clip.id)}:${captureAt.toFixed(3)}`).digest('hex').slice(0, 24);
      const outputPath = path.join(directory, `${clipKey}.jpg`);
      try {
        if (!fileSystem.existsSync(outputPath) || fileSystem.statSync(outputPath).size === 0) {
          await runFfmpeg(['-y', '-hide_banner', '-ss', String(captureAt), '-i', sourcePath, '-frames:v', '1', '-vf', 'scale=240:-2', '-q:v', '3', outputPath]);
        }
        results.push({ clipId: clip.id, thumbnailUrl: `data:image/jpeg;base64,${fileSystem.readFileSync(outputPath).toString('base64')}` });
      } catch {
        results.push({ clipId: clip.id, thumbnailUrl: null });
      }
    }
    return results;
  }

  return { generate };
}

module.exports = { createClipThumbnailService };
