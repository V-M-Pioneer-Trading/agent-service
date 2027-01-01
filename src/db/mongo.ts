/**
 * @file How the service reaches MongoDB (meta#573), as market-service does: with an SRV host (production) it is Atlas,
 * with TLS and the host's AWS role as the database user, so there is no password. Without one it is the given URI
 * (a container). The limits are constants and win over what a URI says. No client connects when it is made.
 */

import { MongoClient, type MongoClientOptions } from "mongodb";
import os from "node:os";
import type { MongoConfig } from "../config";

export const DATABASE = "agent";
export const TRANSACTIONS = "transactions";
export const DELIVERIES = "contractDeliveries";
export const CONTRACTS = "contracts";
/** Ship symbols and contract ids match without regard to case or accents, as MySQL's default collation did. */
export const COLLATION = { locale: "en", strength: 1 } as const;

/**
 * The longest a request waits for the history, connect, SRV lookup and indexes included: the limits below do not cover
 * the lookup, and the driver retries a write. A trade's caller gives up after 15 s and may then buy again.
 */
export const DEADLINE_MS = 3000;

/** A failing request must answer soon, not wait for the store (meta#570). */
export const SELECTION_TIMEOUT_MS = 2000;
export const CONNECT_TIMEOUT_MS = 2000;
export const SOCKET_TIMEOUT_MS = 10_000;
/** History reads run one at a time and writes follow one trade each; the cluster's free tier counts connections. */
export const MAX_POOL_SIZE = 5;

const LIMITS: MongoClientOptions = {
  serverSelectionTimeoutMS: SELECTION_TIMEOUT_MS,
  connectTimeoutMS: CONNECT_TIMEOUT_MS,
  socketTimeoutMS: SOCKET_TIMEOUT_MS,
  waitQueueTimeoutMS: SELECTION_TIMEOUT_MS,
  maxPoolSize: MAX_POOL_SIZE,
  // No wire compression: the driver compresses before it writes, and a connection that closes in between leaves the call
  // waiting for ever (meta#574).
  appName: "agent-service",
  // Money is int64: a BSON long goes in from a bigint and comes back as one, never through a double.
  useBigInt64: true,
  // The driver loads `os` with a dynamic import unless given it, which fails under jest and then every handshake does.
  runtimeAdapters: { os },
};

/** The connection string and options of a configuration, null when there is none. The SRV host wins. */
export function mongoTarget(config: MongoConfig): { url: string; options: MongoClientOptions } | null {
  if (config.srvHost !== "") {
    return { url: `mongodb+srv://${config.srvHost}/`, options: { ...LIMITS, tls: true, authMechanism: "MONGODB-AWS", authSource: "$external" } };
  }
  return config.uri === "" ? null : { url: config.uri, options: LIMITS };
}

/** A client, or null when no setting is usable: the service then runs without its history and says why. */
export function openMongo(config: MongoConfig, log: (line: string) => void): MongoClient | null {
  const target = mongoTarget(config);
  if (target === null) {
    log("no MongoDB setting (MONGODB_SRV_HOST or MONGODB_URI): the history is unavailable");
    return null;
  }
  try {
    return new MongoClient(target.url, target.options);
  } catch (err) {
    // The driver's message can quote the setting, which can hold a password.
    log(`unusable MongoDB setting (${err instanceof Error ? err.name : "error"}): the history is unavailable`);
    return null;
  }
}
