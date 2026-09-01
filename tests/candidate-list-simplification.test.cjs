const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");

test("候选区不再显示复核统计、筛选或回收区", () => {
  const candidateStart = app.indexOf('className="candidate-results"');
  const candidateSection = app.slice(candidateStart, app.indexOf("</section>}", candidateStart));
  assert.match(candidateSection, /进球候选/);
  assert.doesNotMatch(candidateSection, /待复核|筛选进球候选|回收区/);
  assert.doesNotMatch(app, /片段回收区|撤销删除|setRecycleOpen|clipFilter/);
});

test("删除后的候选保留在列表中，只可预览并可取消删除", () => {
  assert.match(app, /\$\{clip\.isDeleted \? "deleted" : ""\}/);
  assert.match(app, /已删除 · 仅可预览/);
  assert.match(app, /clip\.isDeleted \? <button className="restore"/);
  assert.match(app, /取消删除<\/button> : <button className="danger"/);
  assert.match(app, /selected: clip\.isDeleted \|\| clip\.reviewStatus === "false_positive" \? false/);
});

test("候选标题和操作固定，只有候选列表自身滚动", () => {
  assert.match(styles, /\.candidate-results\{display:flex;min-height:0;flex:1;flex-direction:column/);
  assert.match(styles, /\.candidate-results \.clip-list\{min-height:0;flex:1;overflow-y:auto/);
  assert.match(styles, /\.candidate-results \.clip-card\{flex:0 0 auto\}/);
  assert.match(styles, /\.left-panel\{display:flex;min-height:0;flex-direction:column;overflow:hidden\}/);
});
