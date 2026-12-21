import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ContainerInfo, ContainerRuntime } from "../src/container-runtime";
import { resolveConfig } from "../src/define-config";
import { LocalMongoManager } from "../src/manager";
import {
  canConnect,
  cleanupTempDir,
  createTempDir,
  freePort,
  startThenExit,
  writeEnvFile,
} from "./helpers";

const makeManager = (overrides: {
  envPath: string;
  envLocalPath: string;
  dbSnapshotsPath: string;
  port?: number;
  hostedDbUrlEnvKey?: string;
  dbUrlKey?: string;
  containerName?: string;
  runtime?: ContainerRuntime;
}) =>
  new LocalMongoManager(
    resolveConfig({
      envPath: overrides.envPath,
      envLocalPath: overrides.envLocalPath,
      dbSnapshotsPath: overrides.dbSnapshotsPath,
      port: overrides.port,
      hostedDbUrlEnvKey: overrides.hostedDbUrlEnvKey,
      containerName: overrides.containerName,
      envKeyMapper: {
        dbUrl: overrides.dbUrlKey ?? "DATABASE_URL",
        dbSource: "DB_SOURCE",
      },
    }),
    { registerSignalHandlers: false, runtime: overrides.runtime },
  );

/**
 * In-memory `ContainerRuntime`. `calls` holds the podman command each
 * changing call stands for, e.g. `["rm", "-f", name]`.
 */
const fakeRuntime = (initial: Record<string, ContainerInfo> = {}) => {
  const containers = new Map(Object.entries(initial));
  const calls: string[][] = [];
  const setRunning = (name: string, running: boolean) => {
    const info = containers.get(name);
    if (info) containers.set(name, { ...info, running });
  };
  const runtime: ContainerRuntime = {
    ensureMachine() {},
    inspect: (name) => containers.get(name) ?? null,
    run(args) {
      calls.push(["run", ...args]);
      const name = args[args.indexOf("--name") + 1]!;
      const hostPort = Number(args[args.indexOf("-p") + 1]!.split(":")[0]);
      containers.set(name, { running: true, hostPort });
    },
    start(name) {
      calls.push(["start", name]);
      setRunning(name, true);
    },
    stop(name) {
      calls.push(["stop", name]);
      setRunning(name, false);
    },
    rm(name) {
      calls.push(["rm", "-f", name]);
      containers.delete(name);
    },
    ping: () => true,
    volumeRm(name) {
      calls.push(["volume", "rm", name]);
    },
  };
  return { runtime, calls, containers };
};

describe("LocalMongoManager lifecycle (no MMS)", () => {
  let tmpDir: string;
  let envPath: string;
  let envLocalPath: string;
  let dbSnapshotsPath: string;

  beforeEach(() => {
    tmpDir = createTempDir("lifecycle");
    envPath = path.join(tmpDir, ".env");
    envLocalPath = path.join(tmpDir, ".env.local");
    dbSnapshotsPath = path.join(tmpDir, "localDb");
  });

  afterEach(() => {
    cleanupTempDir(tmpDir);
  });

  describe("constructor", () => {
    it("creates dbSnapshotsPath and dump/ if missing", () => {
      expect(fs.existsSync(dbSnapshotsPath)).toBe(false);
      makeManager({ envPath, envLocalPath, dbSnapshotsPath });
      expect(fs.existsSync(dbSnapshotsPath)).toBe(true);
      expect(fs.existsSync(path.join(dbSnapshotsPath, "dump"))).toBe(true);
    });

    it("does NOT install signal handlers when registerSignalHandlers: false", () => {
      const before = process.listenerCount("SIGINT");
      makeManager({ envPath, envLocalPath, dbSnapshotsPath });
      const after = process.listenerCount("SIGINT");
      expect(after).toBe(before);
    });
  });

  describe("getHostedAtlasUri (via isTargetHosted)", () => {
    it("throws when envPath does not exist", () => {
      const manager = makeManager({ envPath, envLocalPath, dbSnapshotsPath });
      expect(() => manager.isTargetHosted()).toThrow(
        /Environment file not found/,
      );
    });

    it("throws when the configured key is missing", () => {
      writeEnvFile(envPath, [{ envKey: "OTHER_KEY", value: "x" }]);
      const manager = makeManager({ envPath, envLocalPath, dbSnapshotsPath });
      expect(() => manager.isTargetHosted()).toThrow(
        /DATABASE_URL not found/,
      );
    });

    it("reads a custom hostedDbUrlEnvKey", () => {
      writeEnvFile(envPath, [
        { envKey: "MONGO_URL", value: "mongodb+srv://x.mongodb.net/y" },
      ]);
      const manager = makeManager({
        envPath,
        envLocalPath,
        dbSnapshotsPath,
        hostedDbUrlEnvKey: "MONGO_URL",
      });
      expect(manager.isTargetHosted()).toBe(true);
    });
  });

  describe("list", () => {
    it("returns empty array when no snapshots exist", () => {
      const manager = makeManager({ envPath, envLocalPath, dbSnapshotsPath });
      expect(manager.list()).toEqual([]);
    });

    it("returns sorted slugs (date-prefixed names sort chronologically)", () => {
      const manager = makeManager({ envPath, envLocalPath, dbSnapshotsPath });
      fs.writeFileSync(
        path.join(dbSnapshotsPath, "2024-01-01_00-00-00__alpha.bson"),
        "",
      );
      fs.writeFileSync(
        path.join(dbSnapshotsPath, "2025-06-15_12-00-00__beta.bson"),
        "",
      );
      fs.writeFileSync(path.join(dbSnapshotsPath, "not-a-snapshot.txt"), "");
      expect(manager.list()).toEqual([
        "2024-01-01_00-00-00__alpha",
        "2025-06-15_12-00-00__beta",
      ]);
    });
  });

  describe("container ownership (fake runtime)", () => {
    const NAME = "local-mongo-unit-test";
    let port: number;

    beforeEach(async () => {
      port = await freePort();
    });

    const managerWith = (runtime: ContainerRuntime) =>
      makeManager({
        envPath,
        envLocalPath,
        dbSnapshotsPath,
        port,
        containerName: NAME,
        runtime,
      });

    it("port taken by another process → start throws naming the port and touches nothing", async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      port = (server.address() as net.AddressInfo).port;
      const kill = vi.spyOn(process, "kill");
      const fake = fakeRuntime();
      try {
        await expect(managerWith(fake.runtime).start()).rejects.toThrow(
          `Port ${port}`,
        );
        expect(server.listening).toBe(true);
        expect(await canConnect(port)).toBe(true);
        expect(fake.calls).toEqual([]);
        expect(kill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("running container → reused; exit calls no stop or rm", async () => {
      const fake = fakeRuntime({ [NAME]: { running: true, hostPort: port } });
      await startThenExit(managerWith(fake.runtime));
      expect(fake.calls).toEqual([]);
      expect(fake.containers.get(NAME)?.running).toBe(true);
    });

    it("missing container → run -d; exit calls rm -f <exact name> and removes nothing else", async () => {
      const other = "local-mongo-other-project-27017";
      const fake = fakeRuntime({ [other]: { running: true, hostPort: 27017 } });
      await startThenExit(managerWith(fake.runtime));
      expect(fake.calls[0]?.slice(0, 4)).toEqual(["run", "-d", "--name", NAME]);
      expect(fake.calls.slice(1)).toEqual([["rm", "-f", NAME]]);
      expect(fake.containers.has(other)).toBe(true);
    });

    it("stopped container → start; exit calls stop only", async () => {
      const fake = fakeRuntime({ [NAME]: { running: false, hostPort: port } });
      await startThenExit(managerWith(fake.runtime));
      expect(fake.calls).toEqual([
        ["start", NAME],
        ["stop", NAME],
      ]);
    });

    it("--reset → volume rm <name>_data on detach and on stop", async () => {
      const fake = fakeRuntime();
      const manager = managerWith(fake.runtime);
      await manager.detach({ reset: true });
      manager.stop({ reset: true });
      expect(fake.calls.filter(([cmd]) => cmd === "volume")).toEqual([
        ["volume", "rm", `${NAME}_data`],
        ["volume", "rm", `${NAME}_data`],
      ]);
    });

    it("without --reset no volume is removed", async () => {
      const fake = fakeRuntime();
      const manager = managerWith(fake.runtime);
      await manager.detach();
      manager.stop();
      await startThenExit(manager);
      expect(fake.calls.map(([cmd]) => cmd)).toEqual(["run", "rm", "run", "rm"]);
    });

    it("default name → local-mongo-<pkg>-<port> from package.json, used for run and rm", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "@acme/shop" }),
      );
      const config = resolveConfig(
        {
          envPath,
          envLocalPath,
          dbSnapshotsPath,
          port,
          envKeyMapper: { dbUrl: "DATABASE_URL" },
        },
        path.join(tmpDir, "local-mongo-db.config.ts"),
      );
      const name = `local-mongo-acme-shop-${port}`;
      expect(config.containerName).toBe(name);

      const fake = fakeRuntime();
      await startThenExit(
        new LocalMongoManager(config, {
          registerSignalHandlers: false,
          runtime: fake.runtime,
        }),
      );
      expect(fake.calls[0]?.slice(0, 4)).toEqual(["run", "-d", "--name", name]);
      expect(fake.calls.slice(1)).toEqual([["rm", "-f", name]]);
    });

    it("src/ has no kill, lsof or xargs", () => {
      const srcDir = path.resolve(__dirname, "../src");
      const offenders = fs
        .readdirSync(srcDir, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"))
        .filter((file) =>
          /kill|lsof|xargs/.test(
            fs.readFileSync(path.join(srcDir, file), "utf8"),
          ),
        );
      expect(offenders).toEqual([]);
    });
  });
});
