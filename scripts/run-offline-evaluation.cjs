#!/usr/bin/env node
/**
 * M5 · 离线影子评估 CLI（只读、离线、不启用任何模型）。
 *
 * 用法：
 *   node scripts/run-offline-evaluation.cjs \
 *     --manifest   <manifest.json>        # 评估集清单（私有，必须放在 Git 外）
 *     --baseline   <records.json|dir>     # 基线检测记录（不可变）
 *     --candidate  <records.json|dir>     # 候选检测记录（不可变）
 *     [--feedback  <snapshots.json|dir>]  # 可选：反馈快照，仅用于排除统计
 *     [--out       <report.json>]         # 可选：报告输出路径
 *     [--json]                            # 只输出 JSON，不加人类可读摘要
 *
 * 三条硬边界：
 * 1. **所有输入路径必须显式传入**。本命令绝不读取 Electron 日常 userData、artifacts 或任何测试夹具 ——
 *    没有默认值可兜底，漏传就是报错。
 * 2. **不训练、不启用模型**。输出里的 modelEnabled / trainingExecuted 恒为 false，
 *    offline_pass 只表示离线评估达标。
 * 3. **只读**。不写模型文件、不改检测记录、不复制视频。
 */

const fs = require("node:fs");
const path = require("node:path");
const { validateManifest, MATCH_TOLERANCE_SECONDS } = require("../evaluation/manifest.cjs");
const { compareRuns } = require("../evaluation/compare.cjs");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

/** 解析输入路径 → 实际要读取的 .json 文件列表（显式传入，无任何默认目录兜底）。 */
function resolveRecordFiles(target, label) {
  if (typeof target !== "string" || !target) throw new Error(`缺少 --${label} 输入路径`);
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) throw new Error(`--${label} 路径不存在：${resolved}`);
  const stat = fs.statSync(resolved);
  const files = stat.isDirectory()
    ? fs.readdirSync(resolved).filter((name) => name.endsWith(".json")).map((name) => path.join(resolved, name))
    : [resolved];
  if (files.length === 0) throw new Error(`--${label} 目录下没有 .json 文件：${resolved}`);
  return files;
}

/** 从 JSON 文件或目录（目录内所有 .json）加载记录，返回数组。 */
function loadRecords(target, label) {
  return resolveRecordFiles(target, label).map((file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`--${label} 无法解析 ${file}：${error.message}`);
    }
  });
}

/**
 * 拒绝把报告写回任何输入文件。
 *
 * 没有这道检查时，`--out manifest.json` 会把私有评估集直接覆盖成一份评估报告 ——
 * 输入被自己的输出悄悄吃掉，且不可恢复。这里显式拦掉，而不是指望调用者小心。
 */
function assertOutNotOverwritingInput(outTarget, inputTargets) {
  if (typeof outTarget !== "string" || !outTarget) return;
  const resolvedOut = path.resolve(outTarget);
  // Outputs are create-only. lstat rejects dangling links too; wx below closes
  // the check/open race for final-component aliases (including hard links).
  try {
    fs.lstatSync(resolvedOut);
    throw new Error(`--out 已存在：拒绝覆盖，请使用新的报告文件名（${resolvedOut}）`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const input of inputTargets) {
    if (typeof input !== "string" || !input) continue;
    const resolvedInput = path.resolve(input);
    if (resolvedOut === resolvedInput) {
      throw new Error(`--out 与输入文件相同（${resolvedOut}）：拒绝用报告覆盖输入`);
    }
    // 输入是目录时，禁止把报告写进该目录内已存在的同名 .json（会覆盖被读取的记录）
    let stat = null;
    try {
      stat = fs.statSync(resolvedInput);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const inside = fs.readdirSync(resolvedInput).filter((name) => name.endsWith(".json")).map((name) => path.join(resolvedInput, name));
      if (inside.includes(resolvedOut)) {
        throw new Error(`--out 指向输入目录内已存在的记录文件（${resolvedOut}）：拒绝覆盖`);
      }
    }
  }
}

function indexByVideoIdentity(records) {
  const map = new Map();
  for (const record of records) {
    const identity = record?.videoIdentity;
    if (typeof identity === "string" && identity && !map.has(identity)) map.set(identity, record);
  }
  return map;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help || args.h) {
    process.stdout.write(
      [
        "用法：node scripts/run-offline-evaluation.cjs --manifest <m.json> --baseline <b.json|dir> --candidate <c.json|dir> [--feedback <f.json|dir>] [--out <report.json>] [--json]",
        "",
        "所有路径必须显式传入；命令不会读取 Electron 日常 userData 或任何默认目录。",
        "本命令只做离线评估，不训练、不启用模型。",
        "--out 仅允许新文件；已有报告、软链接、硬链接均拒绝覆盖。写入失败返回 2。",
        "",
        "退出码：0=offline_pass（达标）  1=offline_fail（未达标）  2=输入/参数错误（不产出指标）  3=insufficient_evidence（证据不足，不得当作通过）",
        "",
      ].join("\n"),
    );
    return 0;
  }

  let manifest;
  try {
    if (typeof args.manifest !== "string" || !args.manifest) throw new Error("缺少 --manifest 输入路径");
    const resolved = path.resolve(args.manifest);
    if (!fs.existsSync(resolved)) throw new Error(`--manifest 路径不存在：${resolved}`);
    manifest = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (error) {
    process.stderr.write(`[manifest 读取失败] ${error.message}\n`);
    return 2;
  }

  const validation = validateManifest(manifest);
  if (!validation.ok) {
    process.stderr.write("[manifest 校验失败] 拒绝继续评估：\n");
    for (const error of validation.errors) process.stderr.write(`  - ${error.code}: ${error.message}\n`);
    return 2;
  }
  if (validation.warnings.length) {
    for (const warning of validation.warnings) process.stderr.write(`[warn] ${warning.code}: ${warning.message}\n`);
  }

  // 先做输出路径安全检查再读输入：避免读了半天才发现 --out 会覆盖自己的输入文件。
  try {
    assertOutNotOverwritingInput(args.out, [args.manifest, args.baseline, args.candidate, args.feedback]);
  } catch (error) {
    process.stderr.write(`[输出路径非法] ${error.message}\n`);
    return 2;
  }

  let baselineRecords;
  let candidateRecords;
  let feedbackSnapshots = [];
  try {
    baselineRecords = indexByVideoIdentity(loadRecords(args.baseline, "baseline"));
    candidateRecords = indexByVideoIdentity(loadRecords(args.candidate, "candidate"));
    if (args.feedback && typeof args.feedback === "string") {
      feedbackSnapshots = loadRecords(args.feedback, "feedback");
    }
  } catch (error) {
    process.stderr.write(`[输入读取失败] ${error.message}\n`);
    return 2;
  }

  const report = compareRuns({ manifest, baselineRecords, candidateRecords, feedbackSnapshots });

  if (args.out && typeof args.out === "string") {
    // Exclusive creation prevents following a raced-in final link or overwriting any existing inode.
    try {
      fs.writeFileSync(path.resolve(args.out), JSON.stringify(report, null, 2), {encoding:'utf8',flag:'wx'});
    } catch (error) {
      process.stderr.write(`[报告写入失败] ${error.message}\n`);
      return 2;
    }
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    // 退出码必须把「证据不足」和「通过」分开（详见下方 JSON 分支同样处理）：
  // 任何 CI / 脚本都会用退出码判断结果，若 insufficient_evidence 也返回 0，
  // 「证据不足」就会被静默当成「通过」——这正是本系列反复强调的红线。
  // 0 = offline_pass，1 = offline_fail，2 = 输入/参数错误，3 = insufficient_evidence。
  if (report.verdict === "offline_fail") return 1;
  if (report.verdict === "insufficient_evidence") return 3;
  return 0;
  }

  const { baseline, candidate, delta } = report.summary;
  // 报告必须给全量绝对数，不能只给百分比：只报百分比会掩盖「1/1 = 100%」这类无统计意义的结论。
  const num = (metric) => (metric && metric.value !== null ? String(metric.value) : "不可报");
  const denom = (metric) => (metric && metric.denominator !== null ? String(metric.denominator) : "不可报");
  const signed = (value) => (value === null || value === undefined ? "不可报" : `${value >= 0 ? "+" : ""}${value}`);
  const lines = [
    "════════ M5 离线影子评估报告 ════════",
    `数据集        ${report.datasetId}  (split=${report.split})`,
    `匹配容差      ${report.toleranceSeconds}s（固定，不可调整）`,
    `纳入视频      ${report.exclusions.includedCount} / 排除 ${report.exclusions.excludedCount} / 单列 ${report.exclusions.sideChannelCount}`,
    "",
    "指标          基线              候选              变化",
    `TP(命中)      ${num(baseline.tp).padEnd(18)}${num(candidate.tp).padEnd(18)}${signed(delta.tpDelta)}`,
    `FP(误报)      ${num(baseline.fp).padEnd(18)}${num(candidate.fp).padEnd(18)}${signed(delta.fpDelta)}`,
    `FN(漏报)      ${num(baseline.fn).padEnd(18)}${num(candidate.fn).padEnd(18)}${signed(
      baseline.fn && candidate.fn && baseline.fn.value !== null && candidate.fn.value !== null
        ? candidate.fn.value - baseline.fn.value
        : null,
    )}`,
    `真值总数      ${denom(baseline.tp).padEnd(18)}${denom(candidate.tp).padEnd(18)}—`,
    `候选总数      ${denom(baseline.fp).padEnd(18)}${denom(candidate.fp).padEnd(18)}—`,
    `精确率        ${String(baseline.precisionPercent === null ? "n/a" : `${baseline.precisionPercent}%`).padEnd(18)}` +
      `${String(candidate.precisionPercent === null ? "n/a" : `${candidate.precisionPercent}%`).padEnd(18)}` +
      `${delta.precisionDeltaPp === null ? "n/a" : `${delta.precisionDeltaPp >= 0 ? "+" : ""}${delta.precisionDeltaPp}pp`}`,
    `召回率        ${String(baseline.recallPercent === null ? "不可报" : `${baseline.recallPercent}%`).padEnd(18)}` +
      `${String(candidate.recallPercent === null ? "不可报" : `${candidate.recallPercent}%`).padEnd(18)}` +
      `${delta.recallDeltaPp === null ? "不可报" : `${delta.recallDeltaPp >= 0 ? "+" : ""}${delta.recallDeltaPp}pp`}`,
    "",
    `结论          ${report.verdict}`,
    `原有命中丢失  ${report.hitChanges.lost.length} / 新增命中 ${report.hitChanges.gained.length}`,
  ];
  for (const kind of ['lost','gained']) for (const hit of report.hitChanges[kind]) lines.push(`  ${kind}: ${hit.videoId} @ ${hit.truthTime}s`);
  if (!baseline.recallReportable || !candidate.recallReportable) {
    lines.push("  ⚠️ 真值不完整：FN 与召回率不可报，本结论不得宣称整段召回表现");
  }
  for (const reason of report.reasons) lines.push(`  · ${reason}`);
  lines.push("");
  lines.push(`模型已启用    ${report.modelEnabled}（启用需独立授权）`);
  lines.push(`已执行训练    ${report.trainingExecuted}`);
  if (report.exclusions.excludedCount > 0) {
    lines.push("");
    lines.push("排除明细：");
    for (const item of report.exclusions.excluded) lines.push(`  - ${item.videoId}: [${item.category}] ${item.reason}`);
  }
  if (report.exclusions.sideChannelCount > 0) {
    lines.push("");
    lines.push("单列（禁止计算召回率）：");
    for (const item of report.exclusions.sideChannel) lines.push(`  - ${item.videoId}: ${item.reason}`);
  }
  if (report.feedback.total > 0) {
    lines.push("");
    lines.push(
      `反馈快照      共 ${report.feedback.total} 份，纳入 ${report.feedback.includedCount}，` +
        `排除 ${report.feedback.excludedCount}，获得训练资格 ${report.feedback.trainingEligibleCount}（默认不取得）`,
    );
  }
  if (Array.isArray(report.admissionWarnings) && report.admissionWarnings.length > 0) {
    lines.push("");
    lines.push("准入警告（允许参与，但版本信息不完整，必须单列注明）：");
    for (const warning of report.admissionWarnings) {
      lines.push(`  - ${warning.videoId} [${warning.side}/${warning.source}]: ${warning.detail}（仅参与：${warning.allowedFor}）`);
    }
  }
  lines.push("══════════════════════════════════");
  process.stdout.write(`${lines.join("\n")}\n`);

  // 退出码必须把「证据不足」和「通过」分开（详见下方 JSON 分支同样处理）：
  // 任何 CI / 脚本都会用退出码判断结果，若 insufficient_evidence 也返回 0，
  // 「证据不足」就会被静默当成「通过」——这正是本系列反复强调的红线。
  // 0 = offline_pass，1 = offline_fail，2 = 输入/参数错误，3 = insufficient_evidence。
  if (report.verdict === "offline_fail") return 1;
  if (report.verdict === "insufficient_evidence") return 3;
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { main, parseArgs, loadRecords, indexByVideoIdentity };
