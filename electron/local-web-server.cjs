const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createLocalTaskFeed } = require('./local-task-feed.cjs');
const { ApiError } = require('./local-project-api.cjs');

function readJsonBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    return Promise.reject(new ApiError(415, 'JSON_REQUIRED', '请使用 JSON 请求'));
  }
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const timer = setTimeout(() => finish(new ApiError(408, 'BODY_TIMEOUT', '请求读取超时')), 10000);
    function finish(error, value) {
      clearTimeout(timer);
      request.off('data', data); request.off('end', end); request.off('aborted', aborted); request.off('error', aborted);
      if (error) { request.resume(); reject(error); } else resolve(value);
    }
    function data(chunk) {
      size += chunk.length;
      if (size > 65536) finish(new ApiError(413, 'BODY_TOO_LARGE', '请求体过大'));
      else chunks.push(chunk);
    }
    function end() {
      try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { finish(new ApiError(400, 'INVALID_JSON', 'JSON 格式无效')); }
    }
    function aborted() { finish(new ApiError(400, 'REQUEST_ABORTED', '请求已中断')); }
    request.on('data', data); request.once('end', end); request.once('aborted', aborted); request.once('error', aborted);
  });
}

const LOOPBACK_HOST = "127.0.0.1";
const API_VERSION = "v1";
const SESSION_HEADER = "x-basketcut-session";
const CONTROL_HEADER = "x-basketcut-control";
const SESSION_COOKIE = "basketcut_local_session";

const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".m4v", "video/x-m4v"],
  [".mkv", "video/x-matroska"],
  [".mov", "video/quicktime"],
  [".mp4", "video/mp4"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".avi", "video/x-msvideo"],
  [".webm", "video/webm"],
]);

function parseByteRange(value, size) {
  if (!value) return null;
  if (!Number.isSafeInteger(size) || size <= 0 || !/^bytes=\d*-\d*$/.test(value) || value.includes(",")) return false;
  const [startText, endText] = value.slice(6).split("-");
  if (!startText && !endText) return false;
  let start;
  let end;
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return false;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function requestId() {
  return crypto.randomBytes(12).toString("hex");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieValue(header, name) {
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return "";
}

function setSecurityHeaders(response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
}

function sendJson(response, status, payload, id) {
  const body = Buffer.from(JSON.stringify(payload));
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", String(body.length));
  response.setHeader("X-Request-Id", id);
  response.end(body);
}

function sendError(response, status, code, message, id) {
  sendJson(response, status, { error: { code, message, requestId: id } }, id);
}

function normalizedAuthority(value) {
  const authority = String(value || "").trim().toLowerCase();
  if (!authority || authority.includes("/") || authority.includes("@")) return null;
  return authority;
}

function isAllowedOrigin(origin, authority) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && parsed.host.toLowerCase() === authority && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

function resolveStaticFile(staticRoot, requestPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  if (!relative || relative.split("/").some((segment) => segment === "..")) return null;

  const candidate = path.resolve(staticRoot, relative);
  const boundary = `${staticRoot}${path.sep}`;
  if (candidate !== staticRoot && !candidate.startsWith(boundary)) return null;
  try {
    const real = fs.realpathSync(candidate);
    if (real !== staticRoot && !real.startsWith(boundary)) return null;
    if (!fs.statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function createLocalWebServer(options = {}) {
  if (!options.staticDirectory) throw new Error("staticDirectory 是必填项");
  const staticRoot = fs.realpathSync(options.staticDirectory);
  if (!fs.statSync(staticRoot).isDirectory()) throw new Error("staticDirectory 必须是目录");

  if (options.sessionToken !== undefined && (typeof options.sessionToken !== "string" || options.sessionToken.length < 32)) {
    throw new Error("sessionToken 至少需要 32 个字符");
  }
  if (options.controlToken !== undefined && (typeof options.controlToken !== "string" || options.controlToken.length < 32)) {
    throw new Error("controlToken 至少需要 32 个字符");
  }
  const token = options.sessionToken || crypto.randomBytes(32).toString("base64url");
  const fileRegistry = options.fileRegistry || null;
  const taskFeed = options.taskController ? createLocalTaskFeed(options.taskController, options.taskFeedOptions) : null;
  const eventClients = new Set();
  const connections = new Set();
  let pickerBusy = false;
  const server = http.createServer(async (request, response) => {
    setSecurityHeaders(response);
    const id = requestId();
    try {
    const address = server.address();
    const expectedAuthority = `${LOOPBACK_HOST}:${address && typeof address === "object" ? address.port : 0}`;
    const authority = normalizedAuthority(request.headers.host);

    if (authority !== expectedAuthority) {
      sendError(response, 403, "INVALID_HOST", "请求主机不受信任", id);
      return;
    }
    if (!isAllowedOrigin(request.headers.origin, expectedAuthority)) {
      sendError(response, 403, "INVALID_ORIGIN", "请求来源不受信任", id);
      return;
    }

    let url;
    try {
      url = new URL(request.url || "/", `http://${expectedAuthority}`);
    } catch {
      sendError(response, 400, "INVALID_REQUEST", "请求格式无效", id);
      return;
    }

    if (url.pathname === `/api/${API_VERSION}/health`) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendError(response, 405, "METHOD_NOT_ALLOWED", "该操作不支持此请求方法", id);
        return;
      }
      const payload = { ok: true, service: "basketcut-local", apiVersion: API_VERSION };
      if (request.method === "HEAD") {
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.setHeader("X-Request-Id", id);
        response.end();
      } else {
        sendJson(response, 200, payload, id);
      }
      return;
    }

    if (url.pathname === `/api/${API_VERSION}/service/stop`) {
      if (request.method !== "POST") {
        sendError(response, 405, "METHOD_NOT_ALLOWED", "停止服务只支持 POST", id);
        return;
      }
      if (!options.controlToken || !safeEqual(request.headers[CONTROL_HEADER], options.controlToken)) {
        sendError(response, 401, "CONTROL_REQUIRED", "停止凭据无效", id);
        return;
      }
      if (typeof options.prepareStop !== "function" || typeof options.onStopRequested !== "function") {
        sendError(response, 503, "STOP_UNAVAILABLE", "当前服务不能由命令停止", id);
        return;
      }
      await options.prepareStop();
      response.once("finish", () => {
        setImmediate(() => Promise.resolve(options.onStopRequested()).catch(() => {}));
      });
      sendJson(response, 202, { stopping: true }, id);
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      const presentedSession = request.headers[SESSION_HEADER] || cookieValue(request.headers.cookie, SESSION_COOKIE);
      if (!safeEqual(presentedSession, token)) {
        sendError(response, 401, "SESSION_REQUIRED", "本地会话无效或已结束", id);
        return;
      }
      if (url.pathname === `/api/${API_VERSION}/system/select-video` || url.pathname === `/api/${API_VERSION}/system/select-output-directory`) {
        if (request.method !== "POST") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "系统选择器只支持 POST", id);
          return;
        }
        if (!options.filePicker || !fileRegistry) {
          sendError(response, 503, "FILE_PICKER_UNAVAILABLE", "系统文件选择器暂时不可用", id);
          return;
        }
        if (pickerBusy) {
          sendError(response, 409, "FILE_PICKER_BUSY", "系统文件选择器正在使用中", id);
          return;
        }
        pickerBusy = true;
        try {
          if (url.pathname.endsWith("select-video")) {
            const selected = await options.filePicker.selectVideo();
            sendJson(response, 200, selected ? { cancelled: false, asset: fileRegistry.registerSelectedAsset(selected) } : { cancelled: true }, id);
          } else {
            const selected = await options.filePicker.selectOutputDirectory();
            sendJson(response, 200, selected ? { cancelled: false, outputDirectory: fileRegistry.registerSelectedOutputDirectory(selected) } : { cancelled: true }, id);
          }
        } catch {
          sendError(response, 409, "SELECTION_FAILED", url.pathname.endsWith("select-video") ? "无法读取所选视频，请重新选择" : "无法使用所选目录，请重新选择", id);
        } finally {
          pickerBusy = false;
        }
        return;
      }
      if (url.pathname === '/api/v1/projects' || url.pathname.startsWith('/api/v1/projects/')) {
        if (!options.projectApi) throw new ApiError(503, 'PROJECT_SERVICE_UNAVAILABLE', '项目服务尚未配置');
        const body = ['POST', 'PATCH', 'DELETE'].includes(request.method) ? await readJsonBody(request) : undefined;
        const result = await options.projectApi.handle(request.method, url.pathname, body);
        sendJson(response, result.status, result.data, id);
        return;
      }
      if (url.pathname.startsWith('/api/v1/tasks/')) {
        if (request.method !== 'GET') {
          sendError(response, 405, 'METHOD_NOT_ALLOWED', '任务查询只支持读取', id);
          return;
        }
        if (!taskFeed) {
          sendError(response, 503, 'TASK_SERVICE_UNAVAILABLE', '任务服务尚未配置', id);
          return;
        }
        const initial = taskFeed.snapshot();
        if (url.pathname === '/api/v1/tasks/events') {
          if (eventClients.size >= 16) {
            sendError(response, 429, 'TOO_MANY_SUBSCRIBERS', '任务订阅连接过多', id);
            return;
          }
          response.statusCode = 200;
          response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          response.setHeader('X-Request-Id', id);
          response.flushHeaders();
          let lastRevision = null, blocked = false, pending = null, closed = false;
          function writeSnapshot(value) {
            if (closed) return;
            if (!value) { response.destroy(); return; }
            if (blocked) { pending = value; return; }
            if (value.revision === lastRevision) return;
            lastRevision = value.revision;
            blocked = !response.write(`id: ${value.revision}\nevent: snapshot\ndata: ${JSON.stringify(value)}\n\n`);
          }
          const unsubscribe = taskFeed.subscribe(writeSnapshot);
          const heartbeat = setInterval(() => {
            if (!blocked && !closed) blocked = !response.write(': heartbeat\n\n');
          }, 15000);
          heartbeat.unref();
          function cleanup() {
            if (closed) return;
            closed = true;
            clearInterval(heartbeat);
            unsubscribe();
            eventClients.delete(response);
          }
          response.once('close', cleanup);
          response.once('error', cleanup);
          response.on('drain', () => {
            blocked = false;
            const next = pending;
            pending = null;
            if (next) writeSnapshot(next);
          });
          eventClients.add(response);
          // Last-Event-ID is intentionally not used for replay: every connection
          // starts with the authoritative current snapshot, including task:null.
          writeSnapshot(initial);
          return;
        }
        const taskId = url.pathname.slice('/api/v1/tasks/'.length);
        if (taskId !== 'current' && taskId !== initial.task?.id) {
          sendError(response, 404, 'TASK_NOT_FOUND', '该任务不在当前任务记录中', id);
          return;
        }
        sendJson(response, 200, initial, id);
        return;
      }
      if (url.pathname === `/api/${API_VERSION}/session`) {
        if (request.method !== "GET") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "该操作不支持此请求方法", id);
          return;
        }
        response.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api/${API_VERSION}`);
        sendJson(response, 200, { active: true, apiVersion: API_VERSION }, id);
        return;
      }
      if (url.pathname === `/api/${API_VERSION}/assets`) {
        if (request.method !== "GET") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "该操作不支持此请求方法", id);
          return;
        }
        if (!fileRegistry) {
          sendError(response, 503, "FILE_REGISTRY_UNAVAILABLE", "尚未选择视频", id);
          return;
        }
        sendJson(response, 200, { assets: fileRegistry.refreshAssets() }, id);
        return;
      }
      if (url.pathname === `/api/${API_VERSION}/output-directories`) {
        if (request.method !== "GET") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "该操作不支持此请求方法", id);
          return;
        }
        if (!fileRegistry) {
          sendError(response, 503, "FILE_REGISTRY_UNAVAILABLE", "尚未选择导出目录", id);
          return;
        }
        sendJson(response, 200, { outputDirectories: fileRegistry.listOutputDirectories() }, id);
        return;
      }
      const mediaMatch = url.pathname.match(new RegExp(`^/api/${API_VERSION}/assets/(asset_[a-f0-9]{32})/media$`));
      if (mediaMatch) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "媒体资源只支持读取", id);
          return;
        }
        const asset = fileRegistry?.resolveAsset(mediaMatch[1]);
        if (!asset) {
          sendError(response, 404, "ASSET_NOT_FOUND", "视频不可用，请重新选择", id);
          return;
        }
        const stat = fs.statSync(asset.path);
        const range = parseByteRange(request.headers.range, stat.size);
        if (range === false) {
          response.statusCode = 416;
          response.setHeader("Accept-Ranges", "bytes");
          response.setHeader("Content-Range", `bytes */${stat.size}`);
          response.setHeader("X-Request-Id", id);
          response.end();
          return;
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? Math.max(0, stat.size - 1);
        const length = stat.size === 0 ? 0 : end - start + 1;
        response.statusCode = range ? 206 : 200;
        response.setHeader("Accept-Ranges", "bytes");
        response.setHeader("Content-Type", MIME_TYPES.get(path.extname(asset.path).toLowerCase()) || "application/octet-stream");
        response.setHeader("Content-Length", String(length));
        response.setHeader("X-Request-Id", id);
        if (range) response.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
        if (request.method === "HEAD" || stat.size === 0) response.end();
        else {
          const stream = fs.createReadStream(asset.path, { start, end });
          response.on("close", () => stream.destroy());
          stream.on("error", () => response.destroy());
          stream.pipe(response);
        }
        return;
      }
      sendError(response, 404, "API_NOT_FOUND", "未找到该本地服务接口", id);
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      sendError(response, 405, "METHOD_NOT_ALLOWED", "静态资源只支持读取", id);
      return;
    }
    const file = resolveStaticFile(staticRoot, url.pathname);
    if (!file) {
      sendError(response, 404, "NOT_FOUND", "未找到请求的资源", id);
      return;
    }
    const stat = fs.statSync(file);
    response.statusCode = 200;
    response.setHeader("Content-Type", MIME_TYPES.get(path.extname(file).toLowerCase()) || "application/octet-stream");
    response.setHeader("Content-Length", String(stat.size));
    response.setHeader("X-Request-Id", id);
    if (request.method === "HEAD") response.end();
    else {
      const stream = fs.createReadStream(file);
      response.once('close', () => stream.destroy());
      stream.once('error', () => response.destroy());
      stream.pipe(response);
    }
    } catch (error) {
      if (response.headersSent) response.destroy();
      else if (error instanceof ApiError) sendError(response, error.status, error.code, error.message, id);
      else sendError(response, 500, 'SERVICE_ERROR', '本地服务暂时无法处理请求', id);
    }
  });

  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  return {
    host: LOOPBACK_HOST,
    apiVersion: API_VERSION,
    sessionHeader: SESSION_HEADER,
    sessionToken: token,
    async start(port = 0) {
      if (server.listening) throw new Error("本地服务已经启动");
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once("error", onError);
        server.listen(port, LOOPBACK_HOST, () => {
          server.off("error", onError);
          resolve();
        });
      });
      const address = server.address();
      return { host: LOOPBACK_HOST, port: address.port, origin: `http://${LOOPBACK_HOST}:${address.port}` };
    },
    async stop() {
      if (!server.listening) return;
      for (const response of eventClients) response.destroy();
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        for (const socket of connections) socket.destroy();
      });
    },
  };
}

module.exports = { API_VERSION, CONTROL_HEADER, LOOPBACK_HOST, SESSION_COOKIE, SESSION_HEADER, cookieValue, createLocalWebServer, isAllowedOrigin, parseByteRange, resolveStaticFile, safeEqual };
