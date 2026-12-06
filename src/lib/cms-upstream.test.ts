import { describe, expect, it, vi } from 'vitest';
import { UpstreamSemaphore, errorMessage, sourcesCacheKey } from './cms-upstream';
import type { SourceConfig } from './types';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await new Promise((r) => setTimeout(r, 0));
}

describe('UpstreamSemaphore', () => {
  it('同时运行的任务数不超过上限，后面的排队', async () => {
    const sem = new UpstreamSemaphore(2);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let running = 0;
    let peak = 0;
    const jobs = gates.map((g, i) =>
      sem.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await g.promise;
        running--;
        return i;
      })
    );
    await flush();
    expect(sem.activeCount).toBe(2);
    expect(sem.pendingCount).toBe(2);
    gates[0].resolve();
    await flush();
    // 槽位直接移交给排队者：active 不变、队列变短
    expect(sem.activeCount).toBe(2);
    expect(sem.pendingCount).toBe(1);
    gates[1].resolve();
    gates[2].resolve();
    gates[3].resolve();
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3]);
    expect(peak).toBe(2);
    expect(sem.activeCount).toBe(0);
    expect(sem.pendingCount).toBe(0);
  });

  it('排队中 signal 中止 → 立即以中止原因拒绝，不占槽位', async () => {
    const sem = new UpstreamSemaphore(1);
    const gate = deferred();
    const running = sem.run(() => gate.promise);
    const controller = new AbortController();
    const queued = sem.run(async () => 'never', controller.signal);
    expect(sem.pendingCount).toBe(1);
    controller.abort(new DOMException('请求超时', 'TimeoutError'));
    await expect(queued).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(sem.pendingCount).toBe(0);
    gate.resolve();
    expect(await running).toBeUndefined();
    expect(sem.activeCount).toBe(0);
  });

  it('已中止的 signal 不排队直接拒绝；任务同步抛错也会释放槽位', async () => {
    const sem = new UpstreamSemaphore(1);
    const controller = new AbortController();
    controller.abort();
    await expect(sem.run(async () => 1, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });

    const boom = vi.fn(() => {
      throw new Error('sync boom');
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(sem.run(boom as any)).rejects.toThrow('sync boom');
    expect(sem.activeCount).toBe(0);
    expect(await sem.run(async () => 'ok')).toBe('ok');
  });

  it('非法上限按 1 处理', () => {
    expect(new UpstreamSemaphore(0).limitValue).toBe(1);
    expect(new UpstreamSemaphore(Number.NaN).limitValue).toBe(1);
  });
});

describe('errorMessage / sourcesCacheKey', () => {
  it('超时与中止统一成「请求超时」', () => {
    expect(errorMessage(new DOMException('x', 'TimeoutError'))).toBe('请求超时');
    const inner = new DOMException('x', 'TimeoutError');
    expect(errorMessage(new Error('wrap', { cause: inner }))).toBe('请求超时');
    expect(errorMessage(new Error('HTTP 502'))).toBe('HTTP 502');
    expect(errorMessage('str')).toBe('请求失败');
    expect(errorMessage(undefined)).toBe('请求失败');
  });

  it('sourcesCacheKey 与源顺序、末尾斜杠无关', () => {
    const a: SourceConfig = { key: 'a', name: 'A', url: 'https://x.example.com/api.php/provide/vod/' };
    const b: SourceConfig = { key: 'b', name: 'B', url: 'https://y.example.com/api.php/provide/vod' };
    expect(sourcesCacheKey([a, b])).toBe(sourcesCacheKey([b, a]));
    expect(sourcesCacheKey([a, b])).toContain('https://x.example.com/api.php/provide/vod|');
  });
});
