const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

function evaluateIndependentReview(manifest, reviews, threshold = 0.35) {
  const relevant = reviews.filter((review) => review.reportKey === manifest.reportKey);
  const rows = manifest.items.map((item) => ({ ...item, review: relevant.find((review) => review.itemId === item.id) })).filter((item) => item.review);
  const counts = { reviewed: rows.length, total: manifest.items.length, truePositive: 0, falsePositive: 0, falseNegative: 0, trueNegative: 0 };
  for (const row of rows) {
    const actualGoal = row.review.status === "confirmed_goal";
    const likelyGoal = Number(row.visualScore) >= threshold;
    if (likelyGoal && actualGoal) counts.truePositive += 1;
    else if (likelyGoal) counts.falsePositive += 1;
    else if (actualGoal) counts.falseNegative += 1;
    else counts.trueNegative += 1;
  }
  return {
    ...counts,
    complete: counts.reviewed === counts.total,
    candidateRecall: counts.truePositive / Math.max(1, counts.truePositive + counts.falseNegative),
    candidatePrecision: counts.truePositive / Math.max(1, counts.truePositive + counts.falsePositive),
    warning: "这里只评估算法已产生候选中的分类表现；没有完整进球真值，不能代表整段视频召回率。",
  };
}

function main() {
  const manifestPath = path.join(ROOT, "artifacts", "independent-review", "manifest.json");
  const reviewsPath = path.join(ROOT, "artifacts", "independent-review", "reviews.json");
  if (!fs.existsSync(manifestPath)) throw new Error("缺少独立复核队列，请先运行 npm run review:independent");
  if (!fs.existsSync(reviewsPath)) throw new Error("尚无独立复核结果，请先在客户端完成复核");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.valid === false) throw new Error(`当前独立复核清单已作废：${manifest.invalidReason || "需要重新生成"}`);
  const result = evaluateIndependentReview(manifest, JSON.parse(fs.readFileSync(reviewsPath, "utf8")));
  console.log(JSON.stringify(result, null, 2));
  if (!result.complete) console.log(`仍有 ${result.total - result.reviewed} 条未复核，当前指标不能作为最终结果`);
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { evaluateIndependentReview };
