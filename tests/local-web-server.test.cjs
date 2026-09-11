const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createLocalWebServer, SESSION_HEADER } = require("../electron/local-web-server.cjs");
const { createLocalFileRegistry } = require("../electron/local-file-registry.cjs");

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

  const wrongMethod = await request(app.origin, "/api/v1/session", { method: "POST", headers: { [SESSION_HEADER]: app.server.sessionToken } });
  assert.equal(wrongMethod.status, 405);
  assert.equal(JSON.parse(wrongMethod.body).error.code, "METHOD_NOT_ALLOWED");
});

test("显式注入的弱会话令牌会在启动前被拒绝", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "basketcut-web-token-"));
  try {
    assert.throws(() => createLocalWebServer({ staticDirectory: root, sessionToken: "too-short" }), /至少需要 32 个字符/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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
