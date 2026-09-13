const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function nonempty(filePath, fileSystem = fs) {
  try {
    const stat = fileSystem.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch { return false; }
}

function createLocalPreviewService({ dataDirectory, runFfmpeg, fileSystem = fs } = {}) {
  if (typeof dataDirectory !== 'string' || !path.isAbsolute(dataDirectory)) throw new Error('兼容预览需要绝对数据目录');
  if (typeof runFfmpeg !== 'function') throw new Error('兼容预览需要媒体执行器');
  const cacheDirectory = path.join(path.resolve(dataDirectory), 'cache', 'source-previews');

  function cachePaths(video) {
    const identity = video?.fingerprintV2 || video?.fingerprint || [video?.size, video?.mtimeMs, video?.duration, video?.width, video?.height].join(':');
    if (typeof video?.path !== 'string' || !path.isAbsolute(video.path) || !identity) throw new Error('视频预览信息无效');
    const key = crypto.createHash('sha256').update(`basketcut-preview-v1\0${identity}`).digest('hex').slice(0, 32);
    return { previewPath: path.join(cacheDirectory, `${key}.mp4`), thumbnailPath: path.join(cacheDirectory, `${key}.jpg`) };
  }

  function current(video) {
    const paths = cachePaths(video);
    const needsProxy = String(video.videoCodec || '').toLowerCase() !== 'h264';
    const previewPath = needsProxy ? (nonempty(paths.previewPath, fileSystem) ? paths.previewPath : null) : video.path;
    const thumbnailUrl = nonempty(paths.thumbnailPath, fileSystem)
      ? `data:image/jpeg;base64,${fileSystem.readFileSync(paths.thumbnailPath).toString('base64')}`
      : null;
    return { previewPath, thumbnailUrl, previewReady: Boolean(previewPath), complete: Boolean(previewPath && thumbnailUrl) };
  }

  async function prepare(video, { onProgress, onProcess, isCancelled = () => false } = {}) {
    const paths = cachePaths(video);
    fileSystem.mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 });
    const temporary = suffix => path.join(cacheDirectory, `.${path.basename(paths.previewPath, '.mp4')}-${process.pid}-${crypto.randomBytes(6).toString('hex')}${suffix}`);
    let previewTemporary = null;
    let thumbnailTemporary = null;
    try {
      if (String(video.videoCodec || '').toLowerCase() !== 'h264' && !nonempty(paths.previewPath, fileSystem)) {
        previewTemporary = temporary('.preview.mp4');
        await runFfmpeg([
          '-y', '-hide_banner', '-i', video.path, '-map', '0:v:0', '-map', '0:a:0?',
          '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', previewTemporary,
        ], { duration: video.duration, onProgress: value => onProgress?.(5 + value * 0.85), onProcess, isCancelled });
        if (isCancelled()) throw new Error('任务已取消');
        fileSystem.renameSync(previewTemporary, paths.previewPath); previewTemporary = null;
      }
      const previewPath = String(video.videoCodec || '').toLowerCase() === 'h264' ? video.path : paths.previewPath;
      if (!nonempty(paths.thumbnailPath, fileSystem)) {
        thumbnailTemporary = temporary('.thumbnail.jpg');
        const captureAt = Math.min(2, Math.max(0, Number(video.duration) / 3));
        await runFfmpeg([
          '-y', '-hide_banner', '-ss', String(captureAt), '-i', previewPath,
          '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '3', '-progress', 'pipe:1', '-nostats', thumbnailTemporary,
        ], { duration: 1, onProgress: value => onProgress?.(90 + value * 0.09), onProcess, isCancelled });
        if (isCancelled()) throw new Error('任务已取消');
        fileSystem.renameSync(thumbnailTemporary, paths.thumbnailPath); thumbnailTemporary = null;
      }
      const result = current(video);
      if (!result.complete) throw new Error('兼容预览生成失败');
      onProgress?.(100);
      return result;
    } finally {
      for (const filePath of [previewTemporary, thumbnailTemporary]) {
        if (filePath) { try { fileSystem.unlinkSync(filePath); } catch {} }
      }
    }
  }

  return { cachePaths, current, prepare };
}

module.exports = { createLocalPreviewService, nonempty };
