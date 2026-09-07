const test = require("node:test");
const assert = require("node:assert/strict");
const { detectGoalEvents, manualTrackingWindow, linkBallTracks, personSuppression, MVP_CANDIDATE_TRACKING_OPTIONS } = require("../electron/vision/yolox.cjs");

test("手动篮球校验在视频尾部保留一帧余量，避免向容器末尾请求空帧", () => {
  const window = manualTrackingWindow(10.052993, 7.625, 8);
  assert.equal(window.start, 5.125);
  assert.equal(window.end, 9.927993);
  assert.ok(window.end < 10.052993);
});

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

test("同一进球在两秒内形成的延迟运动分量会合并", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.43, 0.28, 0.22)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36, 0.22)] },
    { time: 7.4, detections: [ball(1, 0.45, 0.45, 0.22)] },
    { time: 8.2, detections: [ball(2, 0.43, 0.28, 0.18)] },
    { time: 8.5, detections: [ball(2, 0.44, 0.36, 0.18)] },
    { time: 8.8, detections: [ball(2, 0.45, 0.45, 0.18)] },
  ];
  const events = detectGoalEvents(frames, hoop, 12);
  assert.equal(events.length, 1);
  assert.equal(events[0].trackId, 1);
});

test("同一条长轨迹相隔两秒以上的两次穿框会分别生成事件", () => {
  const frames = [
    { time: 1.0, detections: [ball(1, 0.44, 0.28, 0.22)] },
    { time: 1.3, detections: [ball(1, 0.44, 0.36, 0.22)] },
    { time: 1.6, detections: [ball(1, 0.45, 0.45, 0.22)] },
    { time: 5.0, detections: [ball(1, 0.44, 0.28, 0.22)] },
    { time: 5.3, detections: [ball(1, 0.44, 0.36, 0.22)] },
    { time: 5.6, detections: [ball(1, 0.45, 0.45, 0.22)] },
  ];
  const events = detectGoalEvents(frames, hoop, 8);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.eventTime), [1.3, 5.3]);
});

test("稀疏轨迹只有在篮圈中心形成可信穿越时才会保留", () => {
  const validFrames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.28, 0.22)] },
    { time: 7.4, detections: [ball(1, 0.44, 0.37, 0.22)] },
    { time: 8.0, detections: [ball(1, 0.44, 0.45, 0.22)] },
  ];
  const missedShotLikeFrames = [
    { time: 6.8, detections: [ball(2, 0.455, 0.28, 0.22)] },
    { time: 7.4, detections: [ball(2, 0.455, 0.37, 0.22)] },
    { time: 8.0, detections: [ball(2, 0.455, 0.45, 0.22)] },
  ];
  assert.equal(detectGoalEvents(validFrames, hoop, 10).length, 1);
  assert.equal(detectGoalEvents(missedShotLikeFrames, hoop, 10).length, 0);
});

test("低置信度运动分量不会作为自动进球候选", () => {
  const frames = [
    { time: 6.8, detections: [ball(1, 0.44, 0.28, 0.1)] },
    { time: 7.1, detections: [ball(1, 0.44, 0.36, 0.1)] },
    { time: 7.4, detections: [ball(1, 0.44, 0.45, 0.1)] },
  ];
  assert.equal(detectGoalEvents(frames, hoop, 10).length, 0);
});

test("篮球连续下落进入篮圈后被篮网遮挡仍会保留候选", () => {
  const frames = [
    { time: 7.0, detections: [ball(1, 0.42, 0.35, 0.22)] },
    { time: 7.125, detections: [ball(1, 0.425, 0.358, 0.22)] },
    { time: 7.25, detections: [ball(1, 0.43, 0.365, 0.22)] },
    { time: 7.375, detections: [ball(1, 0.435, 0.373, 0.22)] },
    { time: 7.5, detections: [ball(1, 0.44, 0.381, 0.22)] },
  ];
  for (const frame of frames) frame.detections[0].trackMoving = false;
  const events = detectGoalEvents(frames, hoop, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0].occludedAtRim, true);
  assert.match(events[0].evidence, /遮挡区域消失/);
});

test("投篮碰框反弹形成的上下摆动不会作为遮挡进球候选", () => {
  const frames = [
    { time: 7.0, detections: [ball(1, 0.42, 0.35, 0.22)] },
    { time: 7.125, detections: [ball(1, 0.43, 0.365, 0.22)] },
    { time: 7.25, detections: [ball(1, 0.44, 0.355, 0.22)] },
    { time: 7.375, detections: [ball(1, 0.45, 0.373, 0.22)] },
    { time: 7.5, detections: [ball(1, 0.46, 0.381, 0.22)] },
  ];
  for (const frame of frames) frame.detections[0].trackMoving = false;
  assert.equal(detectGoalEvents(frames, hoop, 10).length, 0);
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

test("篮球轨迹不会跳接到相邻球员或背景运动点", () => {
  const frames = [
    { time: 0, detections: [ball(undefined, 0.54, 0.40)] },
    { time: 0.125, detections: [ball(undefined, 0.55, 0.42)] },
    { time: 0.25, detections: [ball(undefined, 0.56, 0.44), ball(undefined, 0.61, 0.445)] },
    { time: 0.375, detections: [ball(undefined, 0.57, 0.46), ball(undefined, 0.62, 0.45)] },
  ];
  linkBallTracks(frames);
  const realTrackId = frames[0].detections[0].trackId;
  assert.equal(frames[2].detections[0].trackId, realTrackId);
  assert.equal(frames[3].detections[0].trackId, realTrackId);
  assert.notEqual(frames[2].detections[1].trackId, realTrackId);
  assert.notEqual(frames[3].detections[1].trackId, realTrackId);
});

test("密集分析中断超过两帧后不会继续拼接旧篮球轨迹", () => {
  const frames = [
    { time: 0, detections: [ball(undefined, 0.55, 0.42)] },
    { time: 0.125, detections: [ball(undefined, 0.56, 0.44)] },
    { time: 0.5, detections: [ball(undefined, 0.57, 0.47)] },
  ];
  linkBallTracks(frames);
  assert.notEqual(frames[0].detections[0].trackId, frames[2].detections[0].trackId);
});

test("轨迹关联参数可以在首版回归实验中显式放宽且默认行为不变", () => {
  const strictFrames = [
    { time: 0, detections: [ball(undefined, 0.40, 0.30)] },
    { time: 0.125, detections: [ball(undefined, 0.48, 0.38)] },
  ];
  linkBallTracks(strictFrames);
  assert.notEqual(strictFrames[0].detections[0].trackId, strictFrames[1].detections[0].trackId);

  const recallFrames = structuredClone(strictFrames).map((frame) => ({
    ...frame,
    detections: frame.detections.map(({ trackId, trackStable, trackMoving, trackLength, trackConfidence, trackMotion, ...detection }) => detection),
  }));
  linkBallTracks(recallFrames, MVP_CANDIDATE_TRACKING_OPTIONS);
  assert.equal(recallFrames[0].detections[0].trackId, recallFrames[1].detections[0].trackId);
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
