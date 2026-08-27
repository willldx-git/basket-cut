const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EVENT_FEATURE_NAMES, cleanEventFeatures } = require("../electron/vision/candidate-features.cjs");

const ROOT = path.resolve(__dirname, "..");

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function mergeEventFeatures(current, exact) {
  if (!current?.valid || !exact?.valid || !Array.isArray(current.items) || !Array.isArray(exact.items)) throw new Error("新旧独立复核清单无效");
  if (current.items.length !== exact.items.length) throw new Error(`候选数量不一致：${current.items.length}/${exact.items.length}`);
  const exactMap = new Map(exact.items.map((item) => [item.id, item]));
  const items = current.items.map((item) => {
    const source = exactMap.get(item.id);
    if (!source) throw new Error(`精确扫描缺少候选：${item.id}`);
    if (Math.abs(Number(source.eventTime) - Number(item.eventTime)) > 1e-9) throw new Error(`候选时间不一致：${item.id}`);
    if (!source.eventFeatures || EVENT_FEATURE_NAMES.some((name) => !Number.isFinite(Number(source.eventFeatures[name])))) throw new Error(`候选精确事件字段不完整：${item.id}`);
    return { ...item, eventFeatures: cleanEventFeatures(source.eventFeatures) };
  });
  if (exact.items.some((item) => !current.items.some((currentItem) => currentItem.id === item.id))) throw new Error("精确扫描含有新增候选");
  return {
    ...current,
    eventFeatures: { version: 1, source: "exact_isolated_rescan", names: EVENT_FEATURE_NAMES },
    items,
  };
}

function sourceArgument(argv) {
  const argument = argv.find((item) => item.startsWith("--source="));
  if (!argument?.slice("--source=".length).trim()) throw new Error("必须提供 --source=<隔离扫描manifest路径>");
  return path.resolve(argument.slice("--source=".length).trim());
}

function main() {
  const sourcePath = sourceArgument(process.argv.slice(2));
  const targetPath = path.join(ROOT, "artifacts", "independent-review", "manifest.json");
  const reviewsPath = path.join(ROOT, "artifacts", "independent-review", "reviews.json");
  const reviewsBefore = sha256(reviewsPath);
  const current = JSON.parse(fs.readFileSync(targetPath, "utf8"));
  const exact = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  const merged = mergeEventFeatures(current, exact);
  const temporaryPath = `${targetPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  fs.renameSync(temporaryPath, targetPath);
  const reviewsAfter = sha256(reviewsPath);
  if (reviewsBefore !== reviewsAfter) throw new Error("人工复核文件发生意外变化");
  console.log(JSON.stringify({ merged: merged.items.length, eventFeatureCount: EVENT_FEATURE_NAMES.length, reviewsUnchanged: true, source: sourcePath }, null, 2));
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.stack || error.message); process.exitCode = 1; }
}

module.exports = { mergeEventFeatures, sourceArgument };
