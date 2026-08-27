const fs = require("node:fs");
const path = require("node:path");

const CACHE_CATEGORIES = new Set(["previews", "thumbnails", "candidate-thumbnails", "export-previews"]);

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function cleanManagedCache(userDataPath, { now = Date.now(), maxAgeMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const cacheRoot = path.join(userDataPath, "cache");
  const result = { removedFiles: 0, removedBytes: 0, errors: [] };
  for (const category of CACHE_CATEGORIES) {
    const directory = path.join(cacheRoot, category);
    if (!fs.existsSync(directory)) continue;
    const entries = fs.readdirSync(directory, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const parentPath = entry.parentPath || entry.path;
      const filePath = path.join(parentPath, entry.name);
      try {
        if (!isInside(cacheRoot, filePath)) continue;
        const stat = fs.statSync(filePath);
        if (now - stat.mtimeMs < maxAgeMs) continue;
        fs.rmSync(filePath, { force: true });
        result.removedFiles += 1;
        result.removedBytes += stat.size;
      } catch (error) {
        result.errors.push({ path: filePath, message: String(error?.message || error) });
      }
    }
    const directories = fs.readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(entry.parentPath || entry.path, entry.name))
      .sort((left, right) => right.length - left.length);
    for (const childDirectory of directories) {
      try {
        if (isInside(cacheRoot, childDirectory) && fs.readdirSync(childDirectory).length === 0) fs.rmdirSync(childDirectory);
      } catch { /* another operation may have reused the directory */ }
    }
  }
  return result;
}

function managedCacheSummary(userDataPath) {
  const cacheRoot = path.join(userDataPath, "cache");
  const categories = [];
  for (const category of CACHE_CATEGORIES) {
    const directory = path.join(cacheRoot, category);
    let files = 0;
    let bytes = 0;
    if (fs.existsSync(directory)) {
      for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          const stat = fs.statSync(path.join(entry.parentPath || entry.path, entry.name));
          files += 1; bytes += stat.size;
        } catch { /* file may disappear while summarizing */ }
      }
    }
    categories.push({ category, files, bytes });
  }
  return { root: cacheRoot, categories, totalFiles: categories.reduce((sum, item) => sum + item.files, 0), totalBytes: categories.reduce((sum, item) => sum + item.bytes, 0) };
}

function cleanExportTempDirectory(tempDirectory, outputDirectory) {
  if (!tempDirectory || !outputDirectory) return false;
  const resolved = path.resolve(tempDirectory);
  if (!isInside(outputDirectory, resolved) || !path.basename(resolved).startsWith(".basketcut-export-")) return false;
  fs.rmSync(resolved, { recursive: true, force: true });
  return true;
}

module.exports = { CACHE_CATEGORIES, isInside, cleanManagedCache, managedCacheSummary, cleanExportTempDirectory };
