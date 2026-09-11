const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { parseProbeOutput, sampleVideoChunks, createMediaService } = require("../electron/media-service.cjs");

const probeText = `
  Duration: 00:01:02.50, start: 0.000000, bitrate: 1200 kb/s
  Stream #0:0: Video: hevc (Main), yuv420p, 1920x1080 [SAR 1:1 DAR 16:9], 29.97 fps
  Stream #0:1: Audio: aac (LC), 48000 Hz, stereo
  displaymatrix: rotation of -90.00 degrees
`;

test("FFmpeg 探测输出解析保持时长、编码、显示几何和旋转口径", () => {
  const media = parseProbeOutput(probeText);
  assert.deepEqual(media, {
    duration: 62.5,
    width: 1920,
    height: 1080,
    fps: 29.97,
    videoCodec: "hevc",
    audioCodec: "aac",
    rotation: 270,
    sampleAspectRatio: "1:1",
    displayAspectRatio: "16:9",
  });
});

test("无法解析必要视频轨道时给出原有可理解错误", () => {
  assert.throws(() => parseProbeOutput("Duration: 00:00:01.00"), /无法读取视频轨道信息/);
});

test("内容指纹采样固定读取头、中、尾且短文件安全", (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-media-sample-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "sample.bin");
  fs.writeFileSync(filePath, Buffer.from("abcdefghij"));
  const sampled = sampleVideoChunks(filePath, 10, 4);
  assert.equal(sampled.head.toString(), "abcd");
  assert.equal(sampled.mid.toString(), "defg");
  assert.equal(sampled.tail.toString(), "ghij");
});

test("媒体服务通过注入的 FFmpeg 与 URL 适配器创建视频引用", async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-media-service-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "game.mov");
  fs.writeFileSync(filePath, Buffer.alloc(32, 7));
  const calls = [];
  const spawnProcess = (binary, args, options) => {
    calls.push({ binary, args, options });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stderr.emit("data", Buffer.from(probeText));
      child.emit("close", 1);
    });
    return child;
  };
  const service = createMediaService({
    ffmpegPath: "/opt/ffmpeg",
    spawnProcess,
    createMediaUrl: (source) => `local://${path.basename(source)}`,
  });
  const video = await service.createVideoFile(filePath);
  assert.equal(video.url, "local://game.mov");
  assert.equal(video.previewUrl, video.url);
  assert.equal(video.previewReady, false);
  assert.equal(video.rotation, 270);
  assert.equal(video.fingerprintV2.length, 24);
  assert.deepEqual(calls[0], { binary: "/opt/ffmpeg", args: ["-hide_banner", "-i", filePath], options: { windowsHide: true } });
});

test("媒体服务拒绝目录、缺失文件和未支持扩展名", async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-media-invalid-"));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const service = createMediaService({ ffmpegPath: "/ffmpeg", spawnProcess: () => { throw new Error("不应启动"); }, createMediaUrl: String });
  assert.equal(await service.createVideoFile(directory), null);
  assert.equal(await service.createVideoFile(path.join(directory, "missing.mp4")), null);
  const textPath = path.join(directory, "note.txt");
  fs.writeFileSync(textPath, "x");
  assert.equal(await service.createVideoFile(textPath), null);
});
