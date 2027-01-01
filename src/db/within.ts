/**
 * @file A limit on a call to the store that the driver may never end: with a connection lost at the wrong moment it can wait
 * for ever, past every timeout of its own (meta#574). The call is given up on, not cancelled; it may still take effect, so
 * only a call that may be made again goes through here.
 */

/** The longest a call to the store is waited for before it is given up: above the driver's own socket timeout. */
export const STUCK_MS = 15_000;

export class StoreTimeout extends Error {}

export async function within<T>(work: Promise<T>, ms: number, what: string, log: (line: string) => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const end = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const line = `${what}: no end within ${String(ms)} ms, given up`;
      log(line);
      reject(new StoreTimeout(line));
    }, ms);
  });
  try {
    return await Promise.race([work, end]);
  } finally {
    clearTimeout(timer);
  }
}
