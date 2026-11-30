import { describe, it, expect } from 'vitest';
import { PacedRpcQueue } from './PacedRpcQueue';

const tick = (ms: number) => new Promise(res => setTimeout(res, ms));

describe('PacedRpcQueue', () => {
  it('runs tasks serially in FIFO order without overlap', async () => {
    const q = new PacedRpcQueue(5);
    const events: string[] = [];
    let running = 0;

    const task = (name: string) => async () => {
      expect(running).toBe(0);
      running++;
      await tick(10);
      running--;
      events.push(name);
      return name;
    };

    const [a, b, c] = await Promise.all([
      q.run({ task: task('a') }),
      q.run({ task: task('b') }),
      q.run({ task: task('c') }),
    ]);
    expect(events).toEqual(['a', 'b', 'c']);
    expect([a, b, c]).toEqual(['a', 'b', 'c']);
  });

  it('keeps a minimum gap between task starts', async () => {
    const q = new PacedRpcQueue(40);
    const starts: number[] = [];
    const task = () => async () => {
      starts.push(Date.now());
      return 1;
    };
    await Promise.all([q.run({ task: task() }), q.run({ task: task() })]);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(35);
  });

  it('gap is between STARTS — a slow task lets the next start immediately', async () => {
    const q = new PacedRpcQueue(40);
    const starts: number[] = [];
    const ends: number[] = [];
    const task = (slow: boolean) => async () => {
      starts.push(Date.now());
      if (slow) await tick(80);
      ends.push(Date.now());
      return 1;
    };
    await Promise.all([
      q.run({ task: task(true) }),
      q.run({ task: task(false) }),
    ]);
    // Second started right after the slow one finished (gap long elapsed).
    expect(starts[1] - ends[0]).toBeLessThan(30);
  });

  it('priority entries jump ahead of the queued backlog', async () => {
    const q = new PacedRpcQueue(10);
    const order: string[] = [];
    const task = (name: string) => async () => {
      order.push(name);
      return name;
    };
    const normal = q
      .run({ task: task('n1') })
      .then(() =>
        Promise.all([
          q.run({ task: task('n2') }),
          q.run({ task: task('n3') }),
          q.run({ priority: true, task: task('urgent') }),
        ])
      );
    await normal;
    expect(order).toEqual(['n1', 'urgent', 'n2', 'n3']);
  });

  it('dedupes identical concurrent keys into one shared promise', async () => {
    const q = new PacedRpcQueue(5);
    let runs = 0;
    const task = async () => {
      runs++;
      await tick(20);
      return 'result';
    };
    const [r1, r2] = await Promise.all([
      q.run({ key: 'k', task }),
      q.run({ key: 'k', task }),
    ]);
    expect(runs).toBe(1);
    expect(r1).toBe('result');
    expect(r2).toBe('result');
    // After settle the key is free again — a new call runs the task.
    await q.run({
      key: 'k',
      task: async () => {
        runs++;
        return 'second';
      },
    });
    expect(runs).toBe(2);
  });

  it('flush() rejects queued entries and frees their keys', async () => {
    const q = new PacedRpcQueue(500);
    const slow = new Promise<string>(res => setTimeout(() => res('slow'), 30));
    const first = q.run({ task: () => slow });
    const blocked = q.run({ key: 'k', task: async () => 'never' });
    await tick(10);
    q.flush(new Error('bye'));
    await expect(blocked).rejects.toThrow('bye');
    // The running task still settles normally.
    await expect(first).resolves.toBe('slow');
    // Flushed key no longer dedupes.
    await expect(q.run({ key: 'k', task: async () => 'fresh' })).resolves.toBe(
      'fresh'
    );
  });

  it('task errors propagate to the caller and unblock the queue', async () => {
    const q = new PacedRpcQueue(5);
    await expect(
      q.run({
        task: async () => {
          throw new Error('boom');
        },
      })
    ).rejects.toThrow('boom');
    await expect(q.run({ task: async () => 'ok' })).resolves.toBe('ok');
  });
});
