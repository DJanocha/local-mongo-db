import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient } from "mongodb";

import type { EnvVariable } from "../src/define-config";
import type { ContainerOptions, LocalMongoManager } from "../src/manager";
import { delay } from "../src/utils/async";

/** A port nothing on 127.0.0.1 listens on right now. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** `true` when 127.0.0.1:<port> accepts a TCP connection. */
export const canConnect = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2000);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });

/**
 * Runs `manager.start()` until it waits in the foreground, then presses
 * Ctrl+C (`process.emit("SIGINT")`, no real signal) and waits for cleanup.
 * Needs a manager built with `registerSignalHandlers: false`.
 * `beforeExit` runs while the container is up, just before Ctrl+C.
 */
export const startThenExit = async (
  manager: LocalMongoManager,
  options?: ContainerOptions,
  beforeExit?: () => void,
): Promise<void> => {
  const listeners = process.listenerCount("SIGINT");
  let settled = false;
  const running = manager.start(options);
  running.then(
    () => (settled = true),
    () => (settled = true),
  );
  // start() adds its SIGINT listener once the container is up.
  while (!settled && process.listenerCount("SIGINT") === listeners) {
    await delay(20);
  }
  if (!settled) {
    beforeExit?.();
    process.emit("SIGINT");
  }
  await running;
};

/** User shape used by every data-flow test. */
export type User = {
  _id: string;
  age: number;
  name: string;
};

export const SAMPLE_USERS: User[] = [
  { _id: "alice", age: 28, name: "Alice" },
  { _id: "bob", age: 35, name: "Bob" },
  { _id: "carol", age: 42, name: "Carol" },
];

export const ALT_USERS: User[] = [
  { _id: "dan", age: 19, name: "Dan" },
  { _id: "eve", age: 55, name: "Eve" },
];

export type MMSHandle = {
  server: MongoMemoryServer;
  uri: string;
  port: number;
  stop: () => Promise<void>;
};

/**
 * Spawn a single MongoMemoryServer instance. Optionally pin the port —
 * useful when the manager's local URI is built as `mongodb://localhost:${port}`
 * and we need the MMS to bind to that exact port.
 */
export const startMMS = async (port?: number): Promise<MMSHandle> => {
  const server = await MongoMemoryServer.create(
    port ? { instance: { port } } : undefined,
  );
  const uri = server.getUri();
  const actualPort = new URL(uri).port;
  return {
    server,
    uri,
    port: parseInt(actualPort, 10),
    stop: () => server.stop(),
  };
};

/** Create a unique temp dir under the OS tmp prefix. */
export const createTempDir = (label: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `local-mongo-db-${label}-`));
  return dir;
};

export const cleanupTempDir = (dir: string): void => {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** Write env vars to a file in `KEY=value\n` form (one per line). */
export const writeEnvFile = (
  filePath: string,
  vars: readonly EnvVariable[],
): void => {
  const lines = vars.map(({ envKey, value }) => `${envKey}=${value}`);
  fs.writeFileSync(filePath, lines.join("\n") + "\n");
};

/** Insert users into `dbName.users` against the given mongo URI. */
export const seedUsers = async (
  uri: string,
  dbName: string,
  users: readonly User[],
): Promise<void> => {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const collection = client.db(dbName).collection<User>("users");
    if (users.length > 0) {
      await collection.insertMany([...users]);
    }
  } finally {
    await client.close();
  }
};

/** Read all users from `dbName.users`, sorted by `_id` for stable comparison. */
export const readUsers = async (
  uri: string,
  dbName: string,
): Promise<User[]> => {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const collection = client.db(dbName).collection<User>("users");
    const docs = await collection.find({}).sort({ _id: 1 }).toArray();
    return docs.map((d) => ({ _id: d._id, age: d.age, name: d.name }));
  } finally {
    await client.close();
  }
};

/** Drop a database against the given URI. Used between test steps. */
export const dropDatabase = async (
  uri: string,
  dbName: string,
): Promise<void> => {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    await client.db(dbName).dropDatabase();
  } finally {
    await client.close();
  }
};

/** List all non-system database names against the given URI. */
export const listDatabases = async (uri: string): Promise<string[]> => {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const result = await client.db().admin().listDatabases({ nameOnly: true });
    return result.databases
      .map((db) => db.name)
      .filter((n) => !["admin", "config", "local"].includes(n));
  } finally {
    await client.close();
  }
};
