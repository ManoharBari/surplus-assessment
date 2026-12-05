/** Failure simulation driven by `data.simulate`. */
export class PermanentError extends Error {}

export type Directive =
  | { kind: 'ok' }
  | { kind: 'fail_then_succeed'; n: number }
  | { kind: 'always_fail' }
  | { kind: 'slow'; seconds: number };

export function parseSimulate(raw: unknown): Directive {
  if (raw === undefined || raw === null || raw === '') return { kind: 'ok' };
  if (typeof raw !== 'string') throw new PermanentError(`Invalid simulate value: ${JSON.stringify(raw)}`);
  const s = raw.trim();
  if (s === 'ok') return { kind: 'ok' };
  if (s === 'always_fail') return { kind: 'always_fail' };
  let m = /^fail_then_succeed:(\d+)$/.exec(s);
  if (m) return { kind: 'fail_then_succeed', n: Number(m[1]) };
  m = /^slow:(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return { kind: 'slow', seconds: Number(m[1]) };
  // Unknown directive: retrying cannot help, so fail fast and visibly instead of guessing.
  throw new PermanentError(`Unsupported simulate value: ${s}`);
}

/** Sleep that is abortable and safe for durations beyond setTimeout's 2^31-1 ms limit. */
export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  const CHUNK = 60 * 60 * 1000;
  let remaining = ms;
  while (remaining > 0) {
    if (signal?.aborted) throw new Error('Aborted: lease lost');
    const step = Math.min(remaining, CHUNK);
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, step);
      function done() { signal?.removeEventListener('abort', done); clearTimeout(t); resolve(); }
      signal?.addEventListener('abort', done, { once: true });
    });
    remaining -= step;
  }
  if (signal?.aborted) throw new Error('Aborted: lease lost');
}

/** Executes the simulated downstream call. Throws to signal a failed attempt. */
export async function runSimulation(d: Directive, attempt: number, signal?: AbortSignal): Promise<void> {
  switch (d.kind) {
    case 'ok':
      return;
    case 'fail_then_succeed':
      // "by attempt number": attempts 1..N fail, N+1 succeeds. Attempt numbers never reset.
      if (attempt <= d.n) throw new Error(`Simulated failure (attempt ${attempt} of ${d.n} failing)`);
      return;
    case 'always_fail':
      throw new Error('Simulated permanent failure (always_fail)');
    case 'slow':
      await abortableSleep(d.seconds * 1000, signal);
      return;
  }
}
