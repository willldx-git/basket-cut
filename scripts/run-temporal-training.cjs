const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const candidates = [
  process.env.BASKETCUT_PYTHON,
  path.join(ROOT, "training", ".venv", "bin", "python3"),
  path.join(ROOT, "training", ".venv", "Scripts", "python.exe"),
  "python3",
  "python",
].filter(Boolean);

const python = candidates.find((candidate) => spawnSync(candidate, ["-c", "import numpy, PIL, onnx"], { stdio: "ignore" }).status === 0);
if (!python) {
  console.error("缺少时序训练环境。请运行：python3 -m venv training/.venv && training/.venv/bin/pip install -r training/requirements.txt");
  process.exitCode = 1;
} else {
  const result = spawnSync(python, [path.join(ROOT, "scripts", "train-temporal-verifier.py"), ...process.argv.slice(2)], { cwd: ROOT, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
