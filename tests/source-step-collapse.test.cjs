const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "..", "src", "empty-states.css"), "utf8");

test("导入步骤与素材详情合并且默认折叠", () => {
  assert.match(app, /const \[sourceDetailsExpanded, setSourceDetailsExpanded\] = useState\(false\)/);
  assert.match(app, /className=\{`setup-source-group/);
  assert.match(app, /aria-expanded=\{sourceDetailsExpanded\}/);
  assert.match(app, /aria-controls="source-video-details"/);
  assert.match(app, /\{sourceDetailsExpanded && <div id="source-video-details" className="source-video-details">/);
  assert.match(app, /\{sourceDetailsExpanded \? "收起" : "展开"\}/);
});

test("展开内容属于同一卡片且通过分隔线区分", () => {
  assert.match(styles, /\.setup-source-group \{[^}]+overflow: hidden;[^}]+border: 1px solid #2b3442;/s);
  assert.match(styles, /\.setup-source-group \.setup-source-step \{[^}]+border: 0;/s);
  assert.match(styles, /\.source-video-details \{ border-top: 1px solid #2b3442; \}/);
  assert.match(styles, /\.setup-source-group \.source-card \{[^}]+margin: 0;[^}]+border: 0;/s);
});
