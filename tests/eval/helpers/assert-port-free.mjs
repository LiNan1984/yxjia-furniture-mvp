// assert-port-free.mjs — 端口守卫（防假绿）
// 用法：import { assertPortFree } from './helpers/assert-port-free.mjs';
// 检测同端口是否已被其他进程占用；仅监听一次即释放。
export async function assertPortFree(port, timeoutMs = 800) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/products`, { signal: controller.signal });
    if (res.ok) {
      throw new Error(`端口 ${port} 已被占用，拒绝静默假绿！`);
    }
  } catch (err) {
    if (String(err && err.message || '').includes('拒绝静默假绿')) throw err;
    // fetch 失败（连接被拒绝/超时）视为端口空闲
  } finally {
    clearTimeout(t);
  }
}
