/**
 * @file A TCP pass-through in front of the test MongoDB: it counts the bytes that cross the wire in both directions, and can
 * cut the connection instead of passing on the answer of a `commitTransaction` (only readable without wire compression).
 */

import net from "node:net";

export interface MongoProxy {
  readonly url: string;
  loseNextCommitAnswer(): void;
  /** Drops every connection; new ones are served. */
  cutAll(): void;
  /** The connections open now pass nothing on any more, and stay open; new ones are served. */
  holdOpen(): void;
  lost(): number;
  /** Bytes passed on so far, requests and answers. */
  bytes(): number;
  close(): Promise<void>;
}

export async function mongoProxy(target: URL): Promise<MongoProxy> {
  let armed = false;
  let lost = 0;
  let passed = 0;
  const sockets = new Set<net.Socket>();
  const held = new WeakSet<net.Socket>();
  const server = net.createServer((down) => {
    const up = net.connect(Number(target.port), target.hostname);
    let cut = false;
    for (const s of [down, up]) {
      sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => { down.destroy(); up.destroy(); });
    }
    down.on("data", (bytes) => {
      if (armed && bytes.includes("commitTransaction")) {
        armed = false;
        cut = true;
      }
      if (held.has(down)) return;
      passed += bytes.length;
      up.write(bytes);
    });
    up.on("data", (bytes) => {
      // The server has committed: only its answer is lost.
      if (held.has(down)) return;
      if (cut) {
        lost++;
        down.destroy();
      } else {
        passed += bytes.length;
        down.write(bytes);
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `mongodb://127.0.0.1:${String(port)}/?directConnection=true`,
    loseNextCommitAnswer: () => { armed = true; },
    cutAll: () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    holdOpen: () => {
      for (const s of sockets) held.add(s);
    },
    lost: () => lost,
    bytes: () => passed,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}
