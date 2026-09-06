/**
 * 调试模式漏检闭环（D-9）：手动片段创建时即时生成稳定反馈身份（UUID v4）。
 *
 * 优先用 `crypto.randomUUID()`（Node 19+ / Chromium 110+ / Electron 22+ 的稳定全局）；
 * 老 Electron 或 webview 渲染进程里方法可能还没挂上，此时降级到 `crypto.getRandomValues()`
 * 拼一个 RFC 4122 v4，避免手动添加在低端环境下直接抛 `crypto.randomUUID is not a function`。
 *
 * 纯函数，无 React 依赖；产物格式与 `crypto.randomUUID()` 完全一致（小写 hex + 4 个连字符）。
 */
export function randomUUID(): string {
  const c: Crypto | undefined = (typeof globalThis !== "undefined" && (globalThis as { crypto?: Crypto }).crypto) || undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    // 兜底再兜：仅在极老环境下（无 Web Crypto API）才会走到这里；用 Math.random 注入仍能拿到 v4 格式字符串。
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // RFC 4122 v4：byte[6] 高 4 位是 0100（版本），byte[8] 高 2 位是 10（变体）。
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10, 16).join(""),
  ].join("-");
}

/** RFC 4122 v4 字符串的形态校验（不含语义），用于单元测试断言与回流校验。 */
export const RFC4122_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
