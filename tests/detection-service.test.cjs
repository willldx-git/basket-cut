const test = require("node:test");
const assert = require("node:assert/strict");
const { createDetectionService } = require("../electron/detection-service.cjs");

test("检测服务把三类执行器作为显式依赖并原样传递参数与结果", async () => {
  const calls = [];
  const service = createDetectionService({
    fullVideo: async (options) => { calls.push(["full", options]); return { kind: "full" }; },
    manualBall: async (options) => { calls.push(["ball", options]); return { kind: "ball" }; },
    hoopLocation: async (options) => { calls.push(["hoop", options]); return { kind: "hoop" }; },
  });
  const fullOptions = { videoPath: "/video.mp4", runId: "run-a" };
  const ballOptions = { startTime: 3 };
  const hoopOptions = { duration: 10 };
  assert.deepEqual(await service.runFullVideo(fullOptions), { kind: "full" });
  assert.deepEqual(await service.trackManualBall(ballOptions), { kind: "ball" });
  assert.deepEqual(await service.locateHoops(hoopOptions), { kind: "hoop" });
  assert.deepEqual(calls, [["full", fullOptions], ["ball", ballOptions], ["hoop", hoopOptions]]);
});

test("检测服务启动时拒绝缺失执行器", () => {
  assert.throws(() => createDetectionService({ fullVideo: null }), /整段检测/);
  assert.throws(() => createDetectionService({ manualBall: null }), /篮球局部校验/);
  assert.throws(() => createDetectionService({ hoopLocation: null }), /篮筐定位/);
});

test("准备流程强制仅校验模式，不能由调用参数关闭", async () => {
  let received;
  const service = createDetectionService({ manualBall: async options => { received = options; return { goalCandidates: [] }; } });
  const options = { validationOnly: false, ballMark: { time: 4 } };
  await service.validateManualBall(options);
  assert.equal(received.validationOnly, true);
  assert.equal(received.ballMark, options.ballMark);
  assert.equal(options.validationOnly, false);
});
