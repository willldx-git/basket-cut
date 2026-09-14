const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"]);
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SELECTIONS_FILE = "local-file-selections.json";

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function normalizeRoots(entries, kind) {
  if (!Array.isArray(entries)) throw new Error(`${kind} 必须是数组`);
  const ids = new Set();
  const paths = new Set();
  return entries.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some((key) => !["id", "label", "path"].includes(key))) throw new Error(`${kind} 配置字段无效`);
    const id = String(entry?.id || "");
    if (!SAFE_ID.test(id) || ids.has(id)) throw new Error(`${kind} id 无效或重复`);
    if (!path.isAbsolute(entry?.path || "")) throw new Error(`${kind} 必须使用绝对目录`);
    const realPath = fs.realpathSync(entry.path);
    if (!fs.statSync(realPath).isDirectory()) throw new Error(`${kind} 必须指向目录`);
    if (paths.has(realPath)) throw new Error(`${kind} 真实目录重复`);
    const label = String(entry.label || path.basename(realPath) || id).trim();
    if (!label || label.length > 80 || /[\\/\x00-\x1f\x7f]/.test(label)) throw new Error(`${kind} label 无效`);
    ids.add(id);
    paths.add(realPath);
    return { id, path: realPath, label };
  });
}

function assetId(rootId, relativePath) {
  return `asset_${crypto.createHash("sha256").update(`basketcut-asset-v1\0${rootId}\0${relativePath}`).digest("hex").slice(0, 32)}`;
}

function selectedId(prefix) {
  return `${prefix}_${crypto.randomBytes(16).toString("hex")}`;
}

function fileIdentity(stat) {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function sameIdentity(left, right, directory = false) {
  return left?.dev === right.dev && left?.ino === right.ino
    && (directory || (left?.size === right.size && left?.mtimeMs === right.mtimeMs && left?.ctimeMs === right.ctimeMs));
}

function validIdentity(value) {
  return value && [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].every(Number.isFinite);
}

function createLocalFileRegistry(options = {}) {
  const assetRoots = normalizeRoots(options.assetDirectories || [], "assetDirectories");
  const outputRoots = normalizeRoots(options.outputDirectories || [], "outputDirectories");
  const extensions = new Set(Array.from(options.videoExtensions || DEFAULT_VIDEO_EXTENSIONS, (value) => String(value).toLowerCase()));
  const knownAssets = new Map();
  const selectedAssets = new Map();
  const selectedOutputs = new Map();
  const selectionsPath = options.stateDirectory ? path.join(path.resolve(options.stateDirectory), SELECTIONS_FILE) : null;

  function loadSelections() {
    if (!selectionsPath || !fs.existsSync(selectionsPath)) return;
    try {
      const value = JSON.parse(fs.readFileSync(selectionsPath, "utf8"));
      if (value?.schemaVersion !== 1 || !Array.isArray(value.assets) || !Array.isArray(value.outputs)) return;
      for (const entry of value.assets) {
        if (/^asset_[a-f0-9]{32}$/.test(entry?.id) && path.isAbsolute(entry?.path || "") && validIdentity(entry?.identity)) {
          selectedAssets.set(entry.id, { id: entry.id, path: entry.path, name: path.basename(entry.path), identity: entry.identity });
        }
      }
      for (const entry of value.outputs) {
        if (/^output_[a-f0-9]{32}$/.test(entry?.id) && path.isAbsolute(entry?.path || "") && validIdentity(entry?.identity)) {
          selectedOutputs.set(entry.id, { id: entry.id, path: entry.path, label: path.basename(entry.path) || "导出目录", identity: entry.identity });
        }
      }
    } catch {}
  }

  function persistSelections() {
    if (!selectionsPath) return;
    fs.mkdirSync(path.dirname(selectionsPath), { recursive: true, mode: 0o700 });
    const temporary = `${selectionsPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const payload = `${JSON.stringify({ schemaVersion: 1, assets: [...selectedAssets.values()], outputs: [...selectedOutputs.values()] })}\n`;
    try {
      fs.writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, selectionsPath);
      try { fs.chmodSync(selectionsPath, 0o600); } catch {}
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
    }
  }

  function resolveSelected(entry, kind) {
    if (!entry) return null;
    try {
      const real = fs.realpathSync(entry.path);
      const stat = fs.statSync(real);
      const validType = kind === "asset" ? stat.isFile() && extensions.has(path.extname(real).toLowerCase()) : stat.isDirectory();
      if (real !== entry.path || !validType || !sameIdentity(entry.identity, fileIdentity(stat), kind === "output")) return null;
      return { ...entry, path: real };
    } catch {
      return null;
    }
  }

  loadSelections();

  function visit(root, directory, relativeDirectory, visited) {
    const realDirectory = fs.realpathSync(directory);
    if (!inside(root.path, realDirectory) || visited.has(realDirectory)) return;
    visited.add(realDirectory);
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const absolute = path.join(directory, entry.name);
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      let real;
      try {
        real = fs.realpathSync(absolute);
      } catch {
        continue;
      }
      if (!inside(root.path, real)) continue;
      const stat = fs.statSync(real);
      if (stat.isDirectory()) visit(root, absolute, relative, visited);
      else if (stat.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        const id = assetId(root.id, relative);
        knownAssets.set(id, { id, rootId: root.id, relativePath: relative, name: entry.name, path: real });
      }
    }
  }

  function refreshAssets() {
    knownAssets.clear();
    for (const root of assetRoots) visit(root, root.path, "", new Set());
    const discovered = Array.from(knownAssets.values(), (entry) => ({
      id: entry.id,
      rootId: entry.rootId,
      name: entry.name,
      displayPath: entry.relativePath,
    }));
    const selected = Array.from(selectedAssets.values()).filter((entry) => resolveSelected(entry, "asset")).map((entry) => ({
      id: entry.id,
      name: entry.name,
      displayPath: entry.name,
      size: entry.identity.size,
    }));
    return [...discovered, ...selected].sort((a, b) => a.displayPath.localeCompare(b.displayPath) || String(a.rootId || "").localeCompare(String(b.rootId || "")));
  }

  function resolveAsset(id) {
    const asset = knownAssets.get(String(id || ""));
    if (!asset) return resolveSelected(selectedAssets.get(String(id || "")), "asset");
    const root = assetRoots.find((entry) => entry.id === asset.rootId);
    if (!root) return null;
    try {
      const real = fs.realpathSync(path.join(root.path, ...asset.relativePath.split("/")));
      if (!inside(root.path, real) || !fs.statSync(real).isFile() || real !== asset.path) return null;
      return { ...asset, path: real };
    } catch {
      return null;
    }
  }

  function registerSelectedAsset(filePath) {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) throw new Error("所选视频路径无效");
    const real = fs.realpathSync(filePath);
    const stat = fs.statSync(real);
    if (!stat.isFile() || !extensions.has(path.extname(real).toLowerCase())) throw new Error("请选择支持的视频文件");
    for (const entry of selectedAssets.values()) {
      if (entry.path === real && sameIdentity(entry.identity, fileIdentity(stat))) return { id: entry.id, name: entry.name, displayPath: entry.name, size: stat.size };
      if (entry.path === real) selectedAssets.delete(entry.id);
    }
    const entry = { id: selectedId("asset"), path: real, name: path.basename(real), identity: fileIdentity(stat) };
    selectedAssets.set(entry.id, entry);
    persistSelections();
    return { id: entry.id, name: entry.name, displayPath: entry.name, size: stat.size };
  }

  function listOutputDirectories() {
    const configured = outputRoots.map(({ id, label }) => ({ id, label }));
    const selected = Array.from(selectedOutputs.values()).filter((entry) => resolveSelected(entry, "output")).map(({ id, label }) => ({ id, label }));
    return [...configured, ...selected];
  }

  function resolveOutputDirectory(id) {
    const output = outputRoots.find((entry) => entry.id === String(id || ""));
    if (!output) return resolveSelected(selectedOutputs.get(String(id || "")), "output");
    try {
      const real = fs.realpathSync(output.path);
      if (real !== output.path || !fs.statSync(real).isDirectory()) return null;
      return { ...output, path: real };
    } catch {
      return null;
    }
  }

  function registerSelectedOutputDirectory(directoryPath) {
    if (typeof directoryPath !== "string" || !path.isAbsolute(directoryPath)) throw new Error("所选导出目录无效");
    const real = fs.realpathSync(directoryPath);
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) throw new Error("请选择有效的导出目录");
    for (const entry of selectedOutputs.values()) {
      if (entry.path === real && sameIdentity(entry.identity, fileIdentity(stat), true)) return { id: entry.id, label: entry.label };
      if (entry.path === real) selectedOutputs.delete(entry.id);
    }
    const entry = { id: selectedId("output"), path: real, label: path.basename(real) || "导出目录", identity: fileIdentity(stat) };
    selectedOutputs.set(entry.id, entry);
    persistSelections();
    return { id: entry.id, label: entry.label };
  }

  return { refreshAssets, resolveAsset, registerSelectedAsset, listOutputDirectories, resolveOutputDirectory, registerSelectedOutputDirectory };
}

module.exports = { DEFAULT_VIDEO_EXTENSIONS, SELECTIONS_FILE, assetId, createLocalFileRegistry, inside, normalizeRoots };
