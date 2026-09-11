const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const LOOPBACK_HOST = "127.0.0.1";
const API_VERSION = "v1";
const SESSION_HEADER = "x-basketcut-session";

const MIME_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
]);

function requestId() {
  return crypto.randomBytes(12).toString("hex");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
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
  const token = options.sessionToken || crypto.randomBytes(32).toString("base64url");
  const fileRegistry = options.fileRegistry || null;
  const server = http.createServer((request, response) => {
    setSecurityHeaders(response);
    const id = requestId();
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

    if (url.pathname.startsWith("/api/")) {
      if (!safeEqual(request.headers[SESSION_HEADER], token)) {
        sendError(response, 401, "SESSION_REQUIRED", "本地会话无效或已结束", id);
        return;
      }
      if (url.pathname === `/api/${API_VERSION}/session`) {
        if (request.method !== "GET") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "该操作不支持此请求方法", id);
          return;
        }
        sendJson(response, 200, { active: true, apiVersion: API_VERSION }, id);
        return;
      }
      if (url.pathname === `/api/${API_VERSION}/assets`) {
        if (request.method !== "GET") {
          sendError(response, 405, "METHOD_NOT_ALLOWED", "该操作不支持此请求方法", id);
          return;
        }
        if (!fileRegistry) {
          sendError(response, 503, "FILE_REGISTRY_UNAVAILABLE", "本地素材目录尚未配置", id);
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
          sendError(response, 503, "FILE_REGISTRY_UNAVAILABLE", "本地导出目录尚未配置", id);
          return;
        }
        sendJson(response, 200, { outputDirectories: fileRegistry.listOutputDirectories() }, id);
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
    else fs.createReadStream(file).pipe(response);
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
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

module.exports = { API_VERSION, LOOPBACK_HOST, SESSION_HEADER, createLocalWebServer, isAllowedOrigin, resolveStaticFile, safeEqual };
