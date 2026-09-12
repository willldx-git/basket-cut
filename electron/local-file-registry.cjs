const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi"]);
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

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

function createLocalFileRegistry(options = {}) {
  const assetRoots = normalizeRoots(options.assetDirectories || [], "assetDirectories");
  const outputRoots = normalizeRoots(options.outputDirectories || [], "outputDirectories");
  const extensions = new Set(Array.from(options.videoExtensions || DEFAULT_VIDEO_EXTENSIONS, (value) => String(value).toLowerCase()));
  const knownAssets = new Map();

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
    return Array.from(knownAssets.values(), (entry) => ({
      id: entry.id,
      rootId: entry.rootId,
      name: entry.name,
      displayPath: entry.relativePath,
    })).sort((a, b) => a.displayPath.localeCompare(b.displayPath) || a.rootId.localeCompare(b.rootId));
  }

  function resolveAsset(id) {
    const asset = knownAssets.get(String(id || ""));
    if (!asset) return null;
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

  function listOutputDirectories() {
    return outputRoots.map(({ id, label }) => ({ id, label }));
  }

  function resolveOutputDirectory(id) {
    const output = outputRoots.find((entry) => entry.id === String(id || ""));
    if (!output) return null;
    try {
      const real = fs.realpathSync(output.path);
      if (real !== output.path || !fs.statSync(real).isDirectory()) return null;
      return { ...output, path: real };
    } catch {
      return null;
    }
  }

  return { refreshAssets, resolveAsset, listOutputDirectories, resolveOutputDirectory };
}

module.exports = { DEFAULT_VIDEO_EXTENSIONS, assetId, createLocalFileRegistry, inside, normalizeRoots };
