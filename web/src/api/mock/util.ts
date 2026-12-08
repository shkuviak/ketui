import { Code, ConnectError } from "@connectrpc/connect";

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function pick<T>(r: () => number, arr: readonly T[]): T {
  return arr[Math.floor(r() * arr.length)];
}

const ALNUM = "bcdfghjklmnpqrstvwxz2456789";
export function suffix(r: () => number, n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += ALNUM[Math.floor(r() * ALNUM.length)];
  return s;
}

let uidCounter = 0;
export function newUid(r: () => number): string {
  uidCounter++;
  const hex = (n: number) => Math.floor(r() * 16 ** n).toString(16).padStart(n, "0");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${(uidCounter.toString(16) + hex(12)).slice(0, 12)}`;
}

// ---------- backend-down control & streams ----------

const openChannels = new Set<Channel<unknown>>();
let backendDown = false;

export function isBackendDown(): boolean {
  return backendDown;
}

export function setBackendDown(down: boolean): void {
  backendDown = down;
  if (down) {
    for (const ch of [...openChannels]) ch.close(new ConnectError("backend unavailable", Code.Unavailable));
  }
}

export function guard(): void {
  if (backendDown) throw new ConnectError("backend unavailable", Code.Unavailable);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Artificial latency for unary calls / before snapshots. */
export async function latency(signal?: AbortSignal): Promise<void> {
  guard();
  await sleep(20 + Math.random() * 130, signal);
  guard();
}

/** An async queue that ends when closed, aborted, or the mock backend goes down. */
export class Channel<T> {
  private buf: T[] = [];
  private head = 0;
  private wake: (() => void) | null = null;
  private done = false;
  private err: unknown = undefined;
  private onClose: (() => void)[] = [];

  constructor(signal: AbortSignal) {
    openChannels.add(this as Channel<unknown>);
    if (signal.aborted) this.close();
    else signal.addEventListener("abort", () => this.close(), { once: true });
  }

  get closed(): boolean {
    return this.done;
  }

  push(v: T): void {
    if (this.done) return;
    this.buf.push(v);
    this.wake?.();
  }

  /** Register cleanup (unsubscribe, clear timers) to run on close. */
  finally(fn: () => void): void {
    if (this.done) fn();
    else this.onClose.push(fn);
  }

  close(err?: unknown): void {
    if (this.done) return;
    this.done = true;
    this.err = err;
    openChannels.delete(this as Channel<unknown>);
    for (const fn of this.onClose) fn();
    this.onClose = [];
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    try {
      for (;;) {
        while (this.head < this.buf.length) {
          const v = this.buf[this.head];
          this.buf[this.head++] = undefined as T;
          if (this.head > 1024) {
            this.buf = this.buf.slice(this.head);
            this.head = 0;
          }
          yield v;
        }
        if (this.done) {
          if (this.err) throw this.err;
          return;
        }
        await new Promise<void>((r) => (this.wake = r));
        this.wake = null;
      }
    } finally {
      this.close();
    }
  }
}
