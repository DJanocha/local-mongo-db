import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  podmanRuntime,
  type ContainerRuntime,
} from "../src/container-runtime";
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
const ownVolumes: string[] = [];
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
      const volumes = [...ownVolumes, ...ownNames.map((n) => `${n}_data`)];
      for (const volume of volumes) {
        spawnSync("podman", ["volume", "rm", volume], { stdio: "ignore" });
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

    // The real runtime, except `rm` first notes the container's volumes:
    // `rm -f` keeps the image's anonymous /data/configdb volume.
    const runtime: ContainerRuntime = {
      ...podmanRuntime,
      rm(name) {
        const mounts = podman(
          "container",
          "inspect",
          "--format",
          "{{range .Mounts}}{{.Name}} {{end}}",
          name,
        );
        ownVolumes.push(...mounts.split(" ").filter(Boolean));
        podmanRuntime.rm(name);
      },
    };

    const makeManager = (name: string, port: number) =>
      new LocalMongoManager(configFor(name, port), {
        registerSignalHandlers: false,
        runtime,
      });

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

      await startThenExit(makeManager(name, await freePort()));

      expect(exists("container", name)).toBe(false);
      expect(exists("volume", `${name}_data`)).toBe(true);
    });
  },
);
