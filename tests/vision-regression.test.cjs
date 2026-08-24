const test = require("node:test");
const assert = require("node:assert/strict");
const { detectGoalEvents, linkBallTracks, personSuppression } = require("../electron/vision/yolox.cjs");

const hoop = { x: 0.36, y: 0.18, width: 0.12, height: 0.24 };

function ball(trackId, centerX, centerY, confidence = 0.2) {
  return {
    classKey: "sports_ball", confidence,
    x: centerX - 0.01, y: centerY - 0.01, width: 0.02, height: 0.02,
    trackId, trackStable: true, trackMoving: true,
  };
}

test("向下穿过篮圈会生成一个待确认事件", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.28)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.45)] },
  ];
  const events = detectGoalEvents(frames, hoop, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0].trackId, 1);
  assert.equal(events[0].duration, 6.5);
});

test("反向上升轨迹不会误判为进球", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.45)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.28)] },
  ];
  assert.equal(detectGoalEvents(frames, hoop, 10).length, 0);
});

test("只在篮圈上方下落但没有穿过篮圈平面不会判为进球", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.23)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.28)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.33)] },
  ];
  assert.equal(detectGoalEvents(frames, hoop, 10).length, 0);
});

test("篮筐水平范围之外的下落轨迹不会判为进球", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.25, 0.28)] },
    { time: 7.1, detections: [ball(1, 0.25, 0.36)] },
    { time: 7.4, detections: [ball(1, 0.25, 0.45)] },
  ];
  assert.equal(detectGoalEvents(frames, hoop, 10).length, 0);
});

test("同一次穿筐的相邻运动分量只生成一个事件", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.43, 0.28, 0.22), ball(2, 0.45, 0.29, 0.18)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36, 0.22), ball(2, 0.46, 0.37, 0.18)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.45, 0.22), ball(2, 0.47, 0.46, 0.18)] },
  ];
  const events = detectGoalEvents(frames, hoop, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0].trackId, 1);
});

test("固定篮球候选保持稳定但不会标记为移动", () => {
  const frames = [0, 0.25, 0.5, 0.75].map((time) => ({
    time,
    detections: [{ classKey: "sports_ball", confidence: 0.03, x: 0.75, y: 0.49, width: 0.02, height: 0.03 }],
  }));
  const summary = linkBallTracks(frames);
  assert.equal(summary.stableTrackCount, 1);
  assert.equal(summary.movingTrackCount, 0);
  assert.equal(frames[0].detections[0].trackMoving, false);
});

test("同一球员的包含框会合并，独立球员会保留", () => {
  const detections = [
    { confidence: 0.9, x1: 100, y1: 100, x2: 180, y2: 300 },
    { confidence: 0.7, x1: 112, y1: 125, x2: 170, y2: 285 },
    { confidence: 0.8, x1: 300, y1: 110, x2: 380, y2: 305 },
  ];
  const kept = personSuppression(detections);
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map((item) => item.confidence), [0.9, 0.8]);
});
