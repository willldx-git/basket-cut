const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { CONTROL_HEADER, createLocalWebServer, parseByteRange, SESSION_COOKIE, SESSION_HEADER } = require("../electron/local-web-server.cjs");
const { createLocalFileRegistry } = require("../electron/local-file-registry.cjs");
const { ApiError } = require('../electron/local-project-api.cjs');

function request(origin, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, origin);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: options.method || "GET",
      headers: options.headers,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-server-"));
  const publicDirectory = path.join(root, "dist");
  fs.mkdirSync(path.join(publicDirectory, "assets"), { recursive: true });
  fs.writeFileSync(path.join(publicDirectory, "index.html"), "<main>BasketCut</main>");
  fs.writeFileSync(path.join(publicDirectory, "assets", "app.js"), "globalThis.ready=true;");
  const server = createLocalWebServer({ staticDirectory: publicDirectory, sessionToken: "fixed-test-session-00000000000000" });
  const address = await server.start(0);
  context.after(async () => {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, publicDirectory, server, ...address };
}

test("本地 Web 服务只绑定 127.0.0.1，并提供不泄露路径的版本化健康检查", async (context) => {
  const app = await fixture(context);
  assert.equal(app.host, "127.0.0.1");
  const response = await request(app.origin, "/api/v1/health");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true, service: "basketcut-local", apiVersion: "v1" });
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  assert.equal(response.headers["cross-origin-resource-policy"], "same-origin");
  assert.match(response.headers["content-security-policy"], /default-src 'self'/);
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.body.includes(app.root), false);
});

test("Host 与 Origin 必须精确匹配当前回环服务", async (context) => {
  const app = await fixture(context);
  const badHost = await request(app.origin, "/api/v1/health", { headers: { Host: `localhost:${app.port}` } });
  assert.equal(badHost.status, 403);
  assert.equal(JSON.parse(badHost.body).error.code, "INVALID_HOST");

  const badOrigin = await request(app.origin, "/api/v1/health", { headers: { Origin: "https://attacker.example" } });
  assert.equal(badOrigin.status, 403);
  assert.equal(JSON.parse(badOrigin.body).error.code, "INVALID_ORIGIN");

  const sameOrigin = await request(app.origin, "/api/v1/health", { headers: { Origin: app.origin } });
  assert.equal(sameOrigin.status, 200);
});

test("受保护 API 需要启动会话令牌且响应不回显令牌", async (context) => {
  const app = await fixture(context);
  const missing = await request(app.origin, "/api/v1/session");
  assert.equal(missing.status, 401);
  assert.equal(JSON.parse(missing.body).error.code, "SESSION_REQUIRED");

  const incorrect = await request(app.origin, "/api/v1/session", { headers: { [SESSION_HEADER]: "wrong" } });
  assert.equal(incorrect.status, 401);

  const accepted = await request(app.origin, "/api/v1/session", { headers: { [SESSION_HEADER]: app.server.sessionToken } });
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), { active: true, apiVersion: "v1" });
  assert.equal(accepted.body.includes(app.server.sessionToken), false);
  assert.match(accepted.headers["set-cookie"][0], new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(accepted.headers["set-cookie"][0], /HttpOnly/);
  assert.match(accepted.headers["set-cookie"][0], /SameSite=Strict/);
  assert.match(accepted.headers["set-cookie"][0], /Path=\/api\/v1/);

  const cookieAccepted = await request(app.origin, "/api/v1/session", { headers: { Cookie: accepted.headers["set-cookie"][0].split(";")[0] } });
  assert.equal(cookieAccepted.status, 200);

  const wrongMethod = await request(app.origin, "/api/v1/session", { method: "POST", headers: { [SESSION_HEADER]: app.server.sessionToken } });
  assert.equal(wrongMethod.status, 405);
  assert.equal(JSON.parse(wrongMethod.body).error.code, "METHOD_NOT_ALLOWED");
});

test("系统选择器在服务端登记对象，取消和错误均不暴露本机路径", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-picker-"));
  const publicDirectory = path.join(root, "dist");
  const output = path.join(root, "exports");
  const video = path.join(root, "game.mp4");
  fs.mkdirSync(publicDirectory); fs.mkdirSync(output); fs.writeFileSync(path.join(publicDirectory, "index.html"), "BasketCut"); fs.writeFileSync(video, "video");
  const registry = createLocalFileRegistry({ stateDirectory: root });
  let cancelOutput = false;
  const server = createLocalWebServer({
    staticDirectory: publicDirectory,
    sessionToken: "fixed-test-session-00000000000000",
    fileRegistry: registry,
    filePicker: {
      async selectVideo() { return video; },
      async selectOutputDirectory() { return cancelOutput ? null : output; },
    },
  });
  const address = await server.start(0);
  context.after(async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const headers = { [SESSION_HEADER]: server.sessionToken, Origin: address.origin };
  const selectedVideo = await request(address.origin, "/api/v1/system/select-video", { method: "POST", headers });
  assert.equal(selectedVideo.status, 200);
  const asset = JSON.parse(selectedVideo.body).asset;
  assert.match(asset.id, /^asset_[a-f0-9]{32}$/);
  assert.equal(asset.size, fs.statSync(video).size);
  assert.equal(selectedVideo.body.includes(root), false);
  const media = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers });
  assert.equal(media.status, 200);

  const selectedOutput = await request(address.origin, "/api/v1/system/select-output-directory", { method: "POST", headers });
  assert.equal(selectedOutput.status, 200);
  assert.match(JSON.parse(selectedOutput.body).outputDirectory.id, /^output_[a-f0-9]{32}$/);
  assert.equal(selectedOutput.body.includes(root), false);

  cancelOutput = true;
  const cancelled = await request(address.origin, "/api/v1/system/select-output-directory", { method: "POST", headers });
  assert.deepEqual(JSON.parse(cancelled.body), { cancelled: true });
});

test("系统选择器同一时间只允许一个请求", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-picker-busy-"));
  const publicDirectory = path.join(root, "dist");
  const video = path.join(root, "game.webm");
  fs.mkdirSync(publicDirectory); fs.writeFileSync(path.join(publicDirectory, "index.html"), "BasketCut"); fs.writeFileSync(video, "video");
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const server = createLocalWebServer({
    staticDirectory: publicDirectory,
    sessionToken: "fixed-test-session-00000000000000",
    fileRegistry: createLocalFileRegistry({ stateDirectory: root }),
    filePicker: { selectVideo: () => waiting.then(() => video), selectOutputDirectory: async () => root },
  });
  const address = await server.start(0);
  context.after(async () => { release(); await server.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const headers = { [SESSION_HEADER]: server.sessionToken, Origin: address.origin };
  const first = request(address.origin, "/api/v1/system/select-video", { method: "POST", headers });
  await new Promise(resolve => setImmediate(resolve));
  const blocked = await request(address.origin, "/api/v1/system/select-output-directory", { method: "POST", headers });
  assert.equal(blocked.status, 409);
  assert.equal(JSON.parse(blocked.body).error.code, "FILE_PICKER_BUSY");
  release();
  assert.equal((await first).status, 200);
});

test("显式注入的弱会话令牌会在启动前被拒绝", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-token-"));
  try {
    assert.throws(() => createLocalWebServer({ staticDirectory: root, sessionToken: "too-short" }), /至少需要 32 个字符/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("停止控制使用独立凭据，并在运行任务时明确拒绝", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-stop-"));
  fs.writeFileSync(path.join(root, "index.html"), "BasketCut");
  let active = true;
  let requested = 0;
  const server = createLocalWebServer({
    staticDirectory: root,
    controlToken: "fixed-control-token-0000000000000000",
    prepareStop() {
      if (active) throw new ApiError(409, "TASK_ACTIVE", "请先取消当前任务或等待任务完成");
    },
    onStopRequested() { requested += 1; },
  });
  const address = await server.start(0);
  context.after(async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const missing = await request(address.origin, '/api/v1/service/stop', { method: 'POST' });
  assert.equal(missing.status, 401);
  assert.equal(JSON.parse(missing.body).error.code, 'CONTROL_REQUIRED');
  const blocked = await request(address.origin, '/api/v1/service/stop', { method: 'POST', headers: { [CONTROL_HEADER]: "fixed-control-token-0000000000000000" } });
  assert.equal(blocked.status, 409);
  assert.equal(JSON.parse(blocked.body).error.code, 'TASK_ACTIVE');
  active = false;
  const accepted = await request(address.origin, '/api/v1/service/stop', { method: 'POST', headers: { [CONTROL_HEADER]: "fixed-control-token-0000000000000000" } });
  assert.equal(accepted.status, 202);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requested, 1);
});

test("静态构建支持 GET/HEAD 与正确 MIME，且不开放跨域", async (context) => {
  const app = await fixture(context);
  const page = await request(app.origin, "/");
  assert.equal(page.status, 200);
  assert.equal(page.body, "<main>BasketCut</main>");
  assert.match(page.headers["content-type"], /^text\/html/);

  const script = await request(app.origin, "/assets/app.js", { method: "HEAD" });
  assert.equal(script.status, 200);
  assert.equal(script.body, "");
  assert.match(script.headers["content-type"], /^text\/javascript/);
  assert.equal(script.headers["access-control-allow-origin"], undefined);
});

test("静态资源拒绝路径穿越、反斜杠和符号链接逃逸", async (context) => {
  const app = await fixture(context);
  const outside = path.join(app.root, "secret.txt");
  fs.writeFileSync(outside, "secret");
  fs.symlinkSync(outside, path.join(app.publicDirectory, "assets", "escape.txt"));

  for (const pathname of ["/%2e%2e/secret.txt", "/..%2fsecret.txt", "/assets%5cescape.txt", "/assets/escape.txt"]) {
    const response = await request(app.origin, pathname);
    assert.equal(response.status, 404, pathname);
    assert.equal(response.body.includes("secret"), false);
    assert.equal(response.body.includes(app.root), false);
  }
});

test("错误结构稳定且不包含内部堆栈、绝对路径或会话令牌", async (context) => {
  const app = await fixture(context);
  const response = await request(app.origin, "/api/v1/not-real", { headers: { [SESSION_HEADER]: app.server.sessionToken } });
  assert.equal(response.status, 404);
  const payload = JSON.parse(response.body);
  assert.deepEqual(Object.keys(payload.error).sort(), ["code", "message", "requestId"]);
  assert.equal(payload.error.code, "API_NOT_FOUND");
  assert.equal(response.body.includes(app.server.sessionToken), false);
  assert.equal(response.body.includes(app.root), false);
  assert.equal(response.body.includes("Error:"), false);

  const missingFiles = await request(app.origin, "/api/v1/assets", { headers: { [SESSION_HEADER]: app.server.sessionToken } });
  assert.equal(missingFiles.status, 503);
  assert.equal(JSON.parse(missingFiles.body).error.message, "尚未选择视频");
  assert.equal(missingFiles.body.includes("授权"), false);
});

test("服务不允许重复启动，停止后端口立即关闭", async (context) => {
  const app = await fixture(context);
  await assert.rejects(app.server.start(0), /已经启动/);
  await app.server.stop();
  await assert.rejects(request(app.origin, "/api/v1/health"));
});

test("素材与导出目录 API 只返回对象 id 和脱敏名称", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-files-"));
  const publicDirectory = path.join(root, "dist");
  const assets = path.join(root, "assets");
  const output = path.join(root, "output");
  fs.mkdirSync(publicDirectory);
  fs.mkdirSync(assets);
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(publicDirectory, "index.html"), "BasketCut");
  fs.writeFileSync(path.join(assets, "game.mp4"), "video");
  const registry = createLocalFileRegistry({
    assetDirectories: [{ id: "source", path: assets }],
    outputDirectories: [{ id: "exports", path: output, label: "导出目录" }],
  });
  const server = createLocalWebServer({ staticDirectory: publicDirectory, sessionToken: "fixed-test-session-00000000000000", fileRegistry: registry });
  const address = await server.start(0);
  context.after(async () => {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const headers = { [SESSION_HEADER]: server.sessionToken };
  const assetResponse = await request(address.origin, "/api/v1/assets", { headers });
  const outputResponse = await request(address.origin, "/api/v1/output-directories", { headers });
  assert.equal(assetResponse.status, 200);
  assert.equal(outputResponse.status, 200);
  assert.equal(JSON.parse(assetResponse.body).assets[0].name, "game.mp4");
  assert.deepEqual(JSON.parse(outputResponse.body).outputDirectories, [{ id: "exports", label: "导出目录" }]);
  assert.equal(`${assetResponse.body}${outputResponse.body}`.includes(root), false);
});

test("Range 解析支持完整、开区间与后缀范围并拒绝多范围", () => {
  assert.deepEqual(parseByteRange("bytes=2-5", 10), { start: 2, end: 5 });
  assert.deepEqual(parseByteRange("bytes=7-", 10), { start: 7, end: 9 });
  assert.deepEqual(parseByteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(parseByteRange("bytes=0-9999", 10), { start: 0, end: 9 });
  assert.equal(parseByteRange(undefined, 10), null);
  for (const value of ["bytes=", "bytes=10-12", "bytes=5-2", "bytes=0-1,4-5", "items=0-1"]) assert.equal(parseByteRange(value, 10), false);
});

test("媒体 API 仅凭已登记 assetId 提供 GET/HEAD/206/416，不接受路径查询", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-range-"));
  const publicDirectory = path.join(root, "dist");
  const assets = path.join(root, "assets");
  fs.mkdirSync(publicDirectory);
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(publicDirectory, "index.html"), "BasketCut");
  fs.writeFileSync(path.join(assets, "sample.mp4"), Buffer.from("0123456789"));
  const registry = createLocalFileRegistry({ assetDirectories: [{ id: "source", path: assets }] });
  const [asset] = registry.refreshAssets();
  const server = createLocalWebServer({ staticDirectory: publicDirectory, sessionToken: "fixed-test-session-00000000000000", fileRegistry: registry });
  const address = await server.start(0);
  context.after(async () => {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const auth = { [SESSION_HEADER]: server.sessionToken };
  const session = await request(address.origin, "/api/v1/session", { headers: auth });
  const cookie = session.headers["set-cookie"][0].split(";")[0];
  const full = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers: auth });
  assert.equal(full.status, 200);
  assert.equal(full.body, "0123456789");
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert.equal(full.headers["content-type"], "video/mp4");

  const partial = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers: { ...auth, Range: "bytes=2-5" } });
  assert.equal(partial.status, 206);
  assert.equal(partial.body, "2345");
  assert.equal(partial.headers["content-range"], "bytes 2-5/10");

  const mediaElementStyleRequest = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers: { Cookie: cookie, Range: "bytes=4-6" } });
  assert.equal(mediaElementStyleRequest.status, 206);
  assert.equal(mediaElementStyleRequest.body, "456");

  const clipped = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers: { ...auth, Range: "bytes=0-9999" } });
  assert.equal(clipped.status, 206);
  assert.equal(clipped.body, "0123456789");
  assert.equal(clipped.headers["content-range"], "bytes 0-9/10");

  const head = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { method: "HEAD", headers: auth });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers["content-length"], "10");

  const invalid = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers: { ...auth, Range: "bytes=99-" } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers["content-range"], "bytes */10");

  const arbitraryPath = await request(address.origin, "/api/v1/assets/not-an-id/media?path=/etc/passwd", { headers: auth });
  assert.equal(arbitraryPath.status, 404);
  assert.equal(arbitraryPath.body.includes("passwd"), false);

  fs.unlinkSync(path.join(assets, "sample.mp4"));
  const unavailable = await request(address.origin, `/api/v1/assets/${asset.id}/media`, { headers: auth });
  assert.equal(unavailable.status, 404);
  assert.equal(JSON.parse(unavailable.body).error.message, "视频不可用，请重新选择");
  assert.equal(unavailable.body.includes("授权"), false);
});
