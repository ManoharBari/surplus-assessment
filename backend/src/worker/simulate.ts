/** Simulation directives driven by `data.simulate`. */
export class PermanentError extends Error {}

export type Directive =
  | { kind: 'ok' }
  | { kind: 'slow'; seconds: number };

export function parseSimulate(raw: unknown): Directive {
  if (raw === undefined || raw === null || raw === '') return { kind: 'ok' };
  if (typeof raw !== 'string') throw new PermanentError(`Invalid simulate value: ${JSON.stringify(raw)}`);
  const s = raw.trim();
  if (s === 'ok') return { kind: 'ok' };
  const m = /^slow:(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return { kind: 'slow', seconds: Number(m[1]) };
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
export async function runSimulation(d: Directive, _attempt: number, signal?: AbortSignal): Promise<void> {
  switch (d.kind) {
    case 'ok':
      return;
    case 'slow':
      await abortableSleep(d.seconds * 1000, signal);
      return;
  }
}
