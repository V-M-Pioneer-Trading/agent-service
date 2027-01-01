/**
 * @file A TCP pass-through in front of the test MongoDB: it counts the bytes that cross the wire in both directions, and can
 * cut the connection instead of passing on the answer of a `commitTransaction` (only readable without wire compression).
 */

import net from "node:net";

export interface MongoProxy {
  readonly url: string;
  loseNextCommitAnswer(after?: number): void;
  /** While on, nothing is passed on; what came meanwhile follows, in order, when it is ended. */
  freeze(on: boolean): void;
  /** While on, the store cannot be reached: every connection is dropped, new ones too. */
  down(on: boolean): void;
  /** Drops every connection; new ones are served. */
  cutAll(): void;
  /** Every packet from now on is passed on this much later, both ways and in order; 0 ends it. */
  slow(ms: number): void;
  /** The connections open now pass nothing on any more, and stay open; new ones are served. */
  holdOpen(): void;
  lost(): number;
  /** Bytes passed on so far, requests and answers. */
  bytes(): number;
  close(): Promise<void>;
}

export async function mongoProxy(target: URL): Promise<MongoProxy> {
  let armed = false;
  /** Commits that still pass before the one whose answer is lost. */
  let spared = 0;
  let away = false;
  let thaw: (() => void) | null = null;
  let frozen: Promise<void> | null = null;
  let delay = 0;
  let lost = 0;
  let passed = 0;
  const sockets = new Set<net.Socket>();
  const held = new WeakSet<net.Socket>();
  const server = net.createServer((down) => {
    if (away) {
      down.destroy();
      return;
    }
    const up = net.connect(Number(target.port), target.hostname);
    let cut = false;
    const queues = new Map<net.Socket, Promise<void>>();
    const pass = (to: net.Socket, bytes: Buffer): void => {
      const due = Date.now() + delay;
      if (delay === 0 && frozen === null && !queues.has(to)) {
        to.write(bytes);
        return;
      }
      const after = (queues.get(to) ?? Promise.resolve()).then(() => new Promise<void>((done) => setTimeout(done, Math.max(0, due - Date.now())))).then(() => frozen ?? undefined).then(() => {
        to.write(bytes);
        if (queues.get(to) === after) queues.delete(to);
      });
      queues.set(to, after);
    };
    for (const s of [down, up]) {
      sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => { down.destroy(); up.destroy(); });
    }
    down.on("data", (bytes) => {
      if (armed && bytes.includes("commitTransaction") && spared-- === 0) {
        armed = false;
        cut = true;
      }
      if (held.has(down)) return;
      passed += bytes.length;
      pass(up, bytes);
    });
    up.on("data", (bytes) => {
      // The server has committed: only its answer is lost.
      if (held.has(down)) return;
      if (cut) {
        lost++;
        down.destroy();
      } else {
        passed += bytes.length;
        pass(down, bytes);
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `mongodb://127.0.0.1:${String(port)}/?directConnection=true`,
    loseNextCommitAnswer: (after = 0) => {
      armed = true;
      spared = after;
    },
    freeze: (on) => {
      if (on && frozen === null) frozen = new Promise((resolve) => { thaw = resolve; });
      else if (!on) {
        thaw?.();
        frozen = null;
      }
    },
    down: (on) => {
      away = on;
      if (on) for (const s of sockets) s.destroy();
    },
    cutAll: () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    holdOpen: () => {
      for (const s of sockets) held.add(s);
    },
    slow: (ms) => {
      delay = ms;
    },
    lost: () => lost,
    bytes: () => passed,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}
