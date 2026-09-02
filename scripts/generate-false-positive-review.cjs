const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");

const ROOT = path.resolve(__dirname, "..");

function buildReviewItems(report, fixture) {
  const videos = new Map(fixture.videos.map((video) => [video.id, video]));
  return report.videos.flatMap((video) => {
    const source = videos.get(video.id);
    if (!source) throw new Error(`缺少 ${video.id}.mp4 的回归配置`);
    return video.falsePositives.map((eventTime, index) => ({
      id: `${video.id}-${String(index + 1).padStart(3, "0")}-${Math.round(eventTime * 1000)}`,
      videoId: video.id,
      eventTime,
      sourceVideo: source.video,
      clipPath: `clips/${video.id}-${String(index + 1).padStart(3, "0")}.mp4`,
    }));
  });
}

function createEvidenceClip(item, outputPath) {
  return new Promise((resolve, reject) => {
    const start = Math.max(0, item.eventTime - 1.5);
    const child = spawn(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-ss", String(start), "-i", path.join(ROOT, item.sourceVideo),
      "-t", "3", "-an", "-vf", "scale=640:-2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-movflags", "+faststart", "-y", outputPath,
    ], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `FFmpeg 退出码 ${code}`)));
  });
}

async function main() {
  const reportPath = path.join(ROOT, "artifacts", "real-regression", "latest.json");
  if (!fs.existsSync(reportPath)) throw new Error("缺少真实回归报告，请先运行 npm run test:real");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", "real-video-regression.json"), "utf8"));
  const outputDirectory = path.join(ROOT, "artifacts", "false-positive-review");
  const clipsDirectory = path.join(outputDirectory, "clips");
  fs.mkdirSync(clipsDirectory, { recursive: true });
  const items = buildReviewItems(report, fixture);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const outputPath = path.join(outputDirectory, item.clipPath);
    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1024) await createEvidenceClip(item, outputPath);
    process.stdout.write(`\r生成误报证据 ${index + 1}/${items.length}`);
  }
  process.stdout.write("\n");
  const manifest = {
    generatedAt: new Date().toISOString(),
    sourceReportGeneratedAt: report.generatedAt,
    total: items.length,
    baseline: report.summary,
    items,
  };
  fs.writeFileSync(path.join(outputDirectory, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  console.log(`误报复核队列已生成：${items.length} 条`);
}

if (require.main === module) main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });

module.exports = { buildReviewItems };
