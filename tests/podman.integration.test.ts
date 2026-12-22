import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveConfig } from "../src/define-config";
import { LocalMongoManager } from "../src/manager";
import {
  canConnect,
  cleanupTempDir,
  createTempDir,
  freePort,
  startThenExit,
} from "./helpers";

// Real podman, local containers only. Every container and volume here has a
// random name this file made up, and cleanup touches those names only.

const podmanAvailable =
  spawnSync("podman", ["info"], { stdio: "ignore" }).status === 0;

const podman = (...args: string[]): string =>
  execFileSync("podman", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const exists = (kind: "container" | "volume", name: string): boolean =>
  spawnSync("podman", [kind, "exists", name]).status === 0;

const RUN_ID = randomBytes(4).toString("hex");
const ownNames: string[] = [];
const uniqueName = (label: string): string => {
  const name = `lmdb-it-${RUN_ID}-${label}`;
  ownNames.push(name);
  return name;
};

describe.skipIf(!podmanAvailable)(
  "podman: never touches what the run did not create",
  { timeout: 180_000 },
  () => {
    let tmpDir: string;

    beforeAll(() => {
      tmpDir = createTempDir("podman-it");
    });

    afterAll(() => {
      for (const name of ownNames) {
        spawnSync("podman", ["rm", "-f", "-v", name], { stdio: "ignore" });
      }
      for (const name of ownNames) {
        spawnSync("podman", ["volume", "rm", `${name}_data`], {
          stdio: "ignore",
        });
      }
      if (tmpDir) cleanupTempDir(tmpDir);
    });

    // Env files live in tmpDir and are never created by the test, so no real
    // `.env` is read and no hosted URI is reachable.
    const configFor = (name: string, port: number) =>
      resolveConfig({
        containerName: name,
        port,
        envPath: path.join(tmpDir, `${name}.env`),
        envLocalPath: path.join(tmpDir, `${name}.env.local`),
        dbSnapshotsPath: path.join(tmpDir, name),
        envKeyMapper: { dbUrl: "DATABASE_URL" },
      });

    const makeManager = (name: string, port: number) =>
      new LocalMongoManager(configFor(name, port), {
        registerSignalHandlers: false,
      });

    /**
     * The container's anonymous volumes: every mounted volume but
     * `<name>_data`. The image declares /data/configdb as one.
     */
    const anonymousVolumes = (name: string): string[] =>
      podman(
        "container",
        "inspect",
        "--format",
        "{{range .Mounts}}{{.Name}} {{end}}",
        name,
      )
        .trim()
        .split(" ")
        .filter((volume) => volume && volume !== `${name}_data`);

    /** A Mongo container started by the test itself, not by the manager. */
    const runMongo = (name: string, port: number, ...extra: string[]) =>
      podman(
        "run",
        "-d",
        "--name",
        name,
        "-p",
        `${port}:27017`,
        ...extra,
        `docker.io/mongodb/mongodb-community-server:${configFor(name, port).version}`,
      );

    it("leaves a bystander container listed and reachable", async () => {
      const bystander = uniqueName("bystander");
      const bystanderPort = await freePort();
      runMongo(bystander, bystanderPort);
      await vi.waitFor(
        async () => expect(await canConnect(bystanderPort)).toBe(true),
        { timeout: 30_000, interval: 500 },
      );

      await startThenExit(makeManager(uniqueName("ours"), await freePort()));

      expect(podman("ps", "--format", "{{.Names}}").split("\n")).toContain(
        bystander,
      );
      expect(await canConnect(bystanderPort)).toBe(true);
    });

    it("reuses a running container with our name and leaves it running", async () => {
      const name = uniqueName("reused");
      const port = await freePort();
      runMongo(name, port, "-v", `${name}_data:/data/db`);

      await startThenExit(makeManager(name, port));

      expect(
        podman("container", "inspect", "--format", "{{.State.Running}}", name)
          .trim(),
      ).toBe("true");
    });

    it("removes the container it created on exit and keeps its volume", async () => {
      const name = uniqueName("created");
      let anonymous: string[] = [];

      await startThenExit(makeManager(name, await freePort()), undefined, () => {
        anonymous = anonymousVolumes(name);
      });

      expect(anonymous).toHaveLength(1);
      expect(exists("container", name)).toBe(false);
      expect(anonymous.filter((v) => exists("volume", v))).toEqual([]);
      expect(exists("volume", `${name}_data`)).toBe(true);
    });

    it("--stop removes the container and its anonymous volumes, keeps its data volume", async () => {
      const name = uniqueName("stopped");
      const manager = makeManager(name, await freePort());
      await manager.detach();
      const anonymous = anonymousVolumes(name);

      manager.stop();

      expect(anonymous).toHaveLength(1);
      expect(exists("container", name)).toBe(false);
      expect(anonymous.filter((v) => exists("volume", v))).toEqual([]);
      expect(exists("volume", `${name}_data`)).toBe(true);
    });
  },
);
