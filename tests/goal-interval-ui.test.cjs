const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");

test("旧项目缺少轨迹帧数组时不阻断含区间候选的界面加载", () => {
  assert.match(app, /detectionResult\?\.frames\?\.reduce/);
  assert.match(app, /detectionResult\?\.dense\?\.frames\?\.reduce/);
  assert.match(app, /ballTrackingResult\?\.frames\?\.reduce/);
});
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
const emptyStates = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");

test("时间轴按展示模式渲染区间带或预估进球点", () => {
  assert.match(app, /import \{ resolveGoalMarker \} from "\.\/goal-interval-display"/);
  assert.match(app, /const goalMarker = previewClip \? resolveGoalMarker\(previewClip\) : null/);
  assert.match(app, /goalMarker\?\.mode === "interval" && goalMarker\.interval/);
  assert.match(app, /className=\{`goal-interval-band \$\{goalMarker\.uncertain \? "uncertain" : ""\}`\}/);
  assert.match(app, /aria-label=\{`预估进球区间 \$\{formatTime\(goalMarker\.interval\.start\)\} 至 \$\{formatTime\(goalMarker\.interval\.end\)\}`\}/);
  assert.match(app, /goalMarker\?\.mode === "point" && activeGoalPosition !== null/);
});

test("区间越界警告保留真实时间，视窗裁切只影响绘制", () => {
  assert.match(app, /预估进球区间未完整保留 · 真实区间/);
  assert.match(app, /goalMarker\?\.mode !== "interval" && activeGoalExcluded/);
  assert.match(app, /const goalIntervalLeft = goalIntervalRawLeft === null \? null : clamp\(goalIntervalRawLeft, 0, 100\)/);
  assert.match(app, /const goalIntervalVisible = goalIntervalLeft !== null && goalIntervalRight !== null && goalIntervalRight > goalIntervalLeft/);
});

test("悬停区间带显示起止与长度，证据不足时提示不确定", () => {
  assert.match(app, /const \[goalMarkerHover, setGoalMarkerHover\] = useState\(false\)/);
  assert.match(app, /setGoalMarkerHover\(isGoalMarkerHoverTime\(time\)\)/);
  assert.match(app, /goalMarker\.mode === "interval" && goalMarker\.interval\) return time >= goalMarker\.interval\.start && time <= goalMarker\.interval\.end/);
  assert.match(app, /className="goal-interval-tooltip"/);
  assert.match(app, /时间定位不确定，请结合画面确认/);
  assert.match(app, /setGoalMarkerHover\(false\)/);
});

test("区间带分层在片段之上、播放轴之下，不抢占把手操作", () => {
  assert.match(styles, /\.goal-interval-band\{[^}]*z-index:3[^}]*pointer-events:none/);
  assert.match(styles, /\.goal-interval-band\.uncertain\{[^}]*border-style:dashed/);
  assert.match(styles, /\.goal-interval-tooltip\{[^}]*pointer-events:none/);
  assert.match(styles, /\.goal-event-marker\{[^}]*z-index:5[^}]*pointer-events:none/);
  assert.match(emptyStates, /\.timeline-content \.playhead \{[^}]*z-index: 4/);
  assert.match(emptyStates, /\.trim-handle \{[^}]*z-index: 10/);
});
