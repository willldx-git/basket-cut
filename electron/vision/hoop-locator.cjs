const { spawn } = require("node:child_process");

const FRAME_WIDTH = 640;
const FRAME_HEIGHT = 360;

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function isRimColor(red, green, blue) {
  return red >= 78 && red - blue >= 20 && red >= green * 1.13 && green >= blue * 0.82;
}

function componentCandidates(buffer, width, height) {
  if (!Buffer.isBuffer(buffer) || buffer.length !== width * height * 3) throw new Error("篮筐定位画面数据不完整");
  const searchHeight = Math.floor(height * 0.64);
  const mask = new Uint8Array(width * searchHeight);
  for (let y = Math.floor(height * 0.08); y < searchHeight; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      if (isRimColor(buffer[offset], buffer[offset + 1], buffer[offset + 2])) mask[y * width + x] = 1;
    }
  }
  const visited = new Uint8Array(mask.length);
  const components = [];
  for (let y = 0; y < searchHeight; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const first = y * width + x;
      if (!mask[first] || visited[first]) continue;
      const stack = [first];
      visited[first] = 1;
      let pixels = 0;
      let minX = x; let maxX = x; let minY = y; let maxY = y;
      while (stack.length) {
        const position = stack.pop();
        const currentY = Math.floor(position / width);
        const currentX = position % width;
        pixels += 1;
        minX = Math.min(minX, currentX); maxX = Math.max(maxX, currentX);
        minY = Math.min(minY, currentY); maxY = Math.max(maxY, currentY);
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const nextX = currentX + dx; const nextY = currentY + dy;
            if (nextX < 0 || nextX >= width || nextY < 0 || nextY >= searchHeight) continue;
            const next = nextY * width + nextX;
            if (mask[next] && !visited[next]) { visited[next] = 1; stack.push(next); }
          }
        }
      }
      const componentWidth = maxX - minX + 1;
      const componentHeight = maxY - minY + 1;
      const aspect = componentWidth / Math.max(1, componentHeight);
      if (pixels < 6 || pixels > 420 || componentWidth < 6 || componentWidth > width * 0.14 || componentHeight > height * 0.04 || aspect < 1.45) continue;
      components.push({ pixels, minX, maxX, minY, maxY, width: componentWidth, height: componentHeight });
    }
  }
  return components;
}

function localStructureScore(buffer, width, height, component) {
  const centerX = (component.minX + component.maxX) / 2;
  const centerY = (component.minY + component.maxY) / 2;
  const x0 = Math.max(1, Math.floor(centerX - Math.max(20, component.width * 2.2)));
  const x1 = Math.min(width - 2, Math.ceil(centerX + Math.max(20, component.width * 2.2)));
  const y0 = Math.max(1, Math.floor(centerY - Math.max(20, component.height * 6)));
  const y1 = Math.min(height - 2, Math.ceil(centerY + Math.max(14, component.height * 3)));
  let brightNeutral = 0;
  let strongEdges = 0;
  let sampled = 0;
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const offset = (y * width + x) * 3;
      const red = buffer[offset]; const green = buffer[offset + 1]; const blue = buffer[offset + 2];
      const maximum = Math.max(red, green, blue); const minimum = Math.min(red, green, blue);
      if (maximum > 145 && maximum - minimum < 42) brightNeutral += 1;
      const right = (y * width + x + 1) * 3;
      const below = ((y + 1) * width + x) * 3;
      const gray = (red + green + blue) / 3;
      const rightGray = (buffer[right] + buffer[right + 1] + buffer[right + 2]) / 3;
      const belowGray = (buffer[below] + buffer[below + 1] + buffer[below + 2]) / 3;
      if (Math.abs(gray - rightGray) > 34 || Math.abs(gray - belowGray) > 34) strongEdges += 1;
      sampled += 1;
    }
  }
  if (!sampled) return 0;
  return clamp((brightNeutral / sampled) * 1.8 + (strongEdges / sampled) * 1.4, 0, 1);
}

function detectHoopCandidatesInFrame(buffer, width = FRAME_WIDTH, height = FRAME_HEIGHT) {
  return componentCandidates(buffer, width, height).map((component) => {
    const centerX = (component.minX + component.maxX + 1) / 2 / width;
    const centerY = (component.minY + component.maxY + 1) / 2 / height;
    const structureScore = localStructureScore(buffer, width, height, component);
    const thinnessScore = clamp((component.width / Math.max(1, component.height) - 1.4) / 4, 0, 1);
    const sizeScore = clamp(component.pixels / 55, 0, 1);
    const frameScore = clamp(0.28 + structureScore * 0.36 + thinnessScore * 0.2 + sizeScore * 0.16, 0, 1);
    const regionWidth = clamp((component.width * 3) / width, 0.045, 0.105);
    const regionHeight = clamp((component.height * 8) / height, 0.075, 0.15);
    return {
      centerX, centerY, frameScore,
      region: {
        x: clamp(centerX - regionWidth / 2, 0, 1 - regionWidth),
        y: clamp(centerY - regionHeight * 0.38, 0, 1 - regionHeight),
        width: regionWidth,
        height: regionHeight,
      },
    };
  }).sort((a, b) => b.frameScore - a.frameScore).slice(0, 16);
}

function mergeFrameCandidates(frameCandidates, frameCount) {
  const clusters = [];
  for (let frameIndex = 0; frameIndex < frameCandidates.length; frameIndex += 1) {
    for (const item of frameCandidates[frameIndex]) {
      let cluster = clusters.find((candidate) => Math.hypot(candidate.centerX - item.centerX, candidate.centerY - item.centerY) < 0.045);
      if (!cluster) {
        cluster = { centerX: item.centerX, centerY: item.centerY, scoreSum: 0, hits: 0, frameIndexes: new Set(), regions: [] };
        clusters.push(cluster);
      }
      if (cluster.frameIndexes.has(frameIndex)) continue;
      cluster.frameIndexes.add(frameIndex);
      cluster.hits += 1;
      cluster.scoreSum += item.frameScore;
      cluster.centerX = (cluster.centerX * (cluster.hits - 1) + item.centerX) / cluster.hits;
      cluster.centerY = (cluster.centerY * (cluster.hits - 1) + item.centerY) / cluster.hits;
      cluster.regions.push(item.region);
    }
  }
  const minimumHits = Math.max(2, Math.ceil(frameCount * 0.4));
  const ranked = clusters.filter((cluster) => cluster.hits >= minimumHits && cluster.centerY <= 0.52 && cluster.centerX >= 0.015 && cluster.centerX <= 0.92).map((cluster) => {
    const region = cluster.regions.reduce((sum, item) => ({ x: sum.x + item.x, y: sum.y + item.y, width: sum.width + item.width, height: sum.height + item.height }), { x: 0, y: 0, width: 0, height: 0 });
    for (const key of ["x", "y", "width", "height"]) region[key] = Number((region[key] / cluster.regions.length).toFixed(5));
    const persistence = clamp(cluster.hits / frameCount, 0, 1);
    const upperFramePrior = clamp((0.62 - cluster.centerY) / 0.35, 0, 1);
    const confidence = clamp(0.25 + persistence * 0.36 + (cluster.scoreSum / cluster.hits) * 0.25 + upperFramePrior * 0.14, 0, 0.96);
    return { region, confidence: Number(confidence.toFixed(3)), supportFrames: Math.min(frameCount, cluster.hits), centerX: cluster.centerX, centerY: cluster.centerY };
  }).sort((a, b) => b.confidence - a.confidence);
  const selected = [];
  for (const candidate of ranked) {
    if (selected.some((item) => Math.abs(item.centerX - candidate.centerX) < 0.24)) continue;
    selected.push(candidate);
    if (selected.length === 2) break;
  }
  return selected.map(({ centerX: _x, centerY: _y, ...candidate }, index) => ({ id: `hoop-${index + 1}`, ...candidate }));
}

function extractRepresentativeFrame(ffmpegPath, videoPath, time, onProcess) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-ss", String(time), "-i", videoPath, "-frames:v", "1",
      "-vf", `scale=${FRAME_WIDTH}:${FRAME_HEIGHT}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ], { windowsHide: true });
    onProcess?.(process);
    const chunks = [];
    let errorOutput = "";
    process.stdout.on("data", (chunk) => chunks.push(chunk));
    process.stderr.on("data", (chunk) => { errorOutput += chunk.toString(); });
    process.on("error", reject);
    process.on("close", (code, signal) => {
      onProcess?.(null);
      if (code !== 0) return reject(new Error(signal ? "篮筐定位任务已取消" : errorOutput || `代表帧读取失败：${code}`));
      const buffer = Buffer.concat(chunks);
      if (buffer.length !== FRAME_WIDTH * FRAME_HEIGHT * 3) return reject(new Error("代表帧数据不完整"));
      resolve(buffer);
    });
  });
}

async function locateHoops({ ffmpegPath, videoPath, duration, onProgress, onProcess, isCancelled }) {
  const ratios = duration < 8 ? [0.2, 0.4, 0.6, 0.8] : [0.1, 0.3, 0.5, 0.7, 0.9];
  const times = ratios.map((ratio) => Number(Math.max(0, Math.min(duration - 0.05, duration * ratio)).toFixed(3)));
  const frames = [];
  for (let index = 0; index < times.length; index += 1) {
    if (isCancelled?.()) throw new Error("篮筐定位任务已取消");
    const buffer = await extractRepresentativeFrame(ffmpegPath, videoPath, times[index], onProcess);
    frames.push(detectHoopCandidatesInFrame(buffer));
    onProgress?.({ completed: index + 1, total: times.length, time: times[index] });
  }
  const candidates = mergeFrameCandidates(frames, times.length);
  return { candidates, sampledFrames: times.length, sampledTimes: times, representativeTime: times[Math.floor(times.length / 2)] || 0, method: "local-rim-structure-v1", manualFallback: candidates.length === 0 };
}

module.exports = { FRAME_WIDTH, FRAME_HEIGHT, isRimColor, detectHoopCandidatesInFrame, mergeFrameCandidates, locateHoops };
