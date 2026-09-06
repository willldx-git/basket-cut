const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, RFC4122_V4 } = require("../src/feedback-identity.ts");

test("randomUUID 在原生 API 可用时直接复用且符合 v4 形态", () => {
  const id = randomUUID();
  assert.match(id, RFC4122_V4, `期望 RFC 4122 v4 字符串形态，实际 ${id}`);
  assert.equal(id.length, 36);
  assert.equal(id[14], "4");
  assert.match(id[19] ?? "", /[89abAB]/);
});

test("randomUUID 唯一性：连续 1000 次无碰撞", () => {
  const set = new Set();
  for (let i = 0; i < 1000; i++) set.add(randomUUID());
  assert.equal(set.size, 1000, "随机源即便有损也应在 1000 次抽样内近似零碰撞");
});

test("randomUUID 在缺 randomUUID() 时降级 getRandomValues 输出 v4 字符串", () => {
  const original = globalThis.crypto;
  const fakeCrypto = {
    getRandomValues: (buf) => {
      const bytes = new Uint8Array([0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00]);
      buf.set(bytes);
    },
  };
  // 模拟老 Electron：只挂 getRandomValues，没有 randomUUID
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: fakeCrypto });
  try {
    const id = randomUUID();
    // 8-4-4-4-12，36 字符，整体形态合法
    assert.match(id, RFC4122_V4, `期望降级路径也输出 RFC 4122 v4 形态，实际 ${id}`);
    // 已知字节位：byte[6] = 0x99 => 高 4 位 1001，要落 (0x99 & 0x0f) | 0x40 = 0x09 | 0x40 = 0x49 → 第 14 字符应为 '4'
    assert.equal(id[14], "4", "v4 version 位 (byte[6]) 必须落到 4xxx");
    // byte[8] = 0x77 => 高 2 位 01，要落 (0x77 & 0x3f) | 0x80 = 0x37 | 0x80 = 0xb7 → 第 19 字符（索引 19）应为 8/9/a/b 之一
    assert.match(id[19] ?? "", /[89ab]/i, "RFC 4122 variant 位 (byte[8]) 必须落到 [89ab]");
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: original });
  }
});
