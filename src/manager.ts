import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { format } from "date-fns";
import { MongoClient } from "mongodb";

import { podmanRuntime, type ContainerRuntime } from "./container-runtime";
import type { EnvVariable, ResolvedLocalMongoConfig } from "./define-config";
import { appendEnvVars, readEnvKey, removeEnvKeys } from "./env-file";
import { delay } from "./utils/async";
import { colors } from "./utils/colors";
import { banner, log } from "./utils/log";
import { mightFailSync } from "./utils/sync";

const dbSaveSeparator = "__";
const dbSaveSavingFormat = "yyyy-MM-dd_HH-mm-ss";

const createSnapshotSlug = (name: string, date: Date = new Date()) => {
  const formattedDate = format(date, dbSaveSavingFormat);
  return `${formattedDate}${dbSaveSeparator}${name}`;
};

export type LocalMongoManagerOptions = {
  /**
   * When `false`, the manager does NOT install SIGINT/SIGTERM/SIGHUP/
   * uncaughtException/unhandledRejection handlers. Default `true`.
   * Tests pass `false` so the test runner's own signal handling stays clean.
   * Either way, `start()` listens for SIGINT/SIGTERM while it waits in the
   * foreground, and removes those listeners when it returns.
   */
  registerSignalHandlers?: boolean;
  /** Runs the podman calls. Defaults to the `podman` CLI; tests pass a fake. */
  runtime?: ContainerRuntime;
};

export type ContainerOptions = {
  /**
   * Delete the `<containerName>_data` volume: before creating the container
   * on start/detach, or after removing it on stop. Never while a container
   * with our name exists, and podman refuses while any container uses it.
   */
  reset?: boolean;
};

/**
 * What this run did to the container, which decides cleanup:
 * - `none`: reused a running one → leave it running.
 * - `started`: started a stopped one → `podman stop`, never `rm`.
 * - `created`: created it → `podman rm -f` by exact name.
 */
type Ownership = "none" | "started" | "created";

/** `true` when anything accepts a TCP connection on 127.0.0.1:<port>. */
const isPortTaken = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (taken: boolean) => {
      socket.destroy();
      resolve(taken);
    };
    socket.setTimeout(1000);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });

export class LocalMongoManager {
  private readonly config: ResolvedLocalMongoConfig;
  private readonly dumpPath: string;
  private readonly runtime: ContainerRuntime;
  /** `null` while this run has nothing to clean up. */
  private owned: Ownership | null = null;
  private hostedAtlasUri: string | undefined = undefined;

  constructor(
    config: ResolvedLocalMongoConfig,
    options: LocalMongoManagerOptions = {},
  ) {
    this.config = config;
    this.runtime = options.runtime ?? podmanRuntime;

    if (!fs.existsSync(config.dbSnapshotsPath)) {
      fs.mkdirSync(config.dbSnapshotsPath, { recursive: true });
    }
    this.dumpPath = path.join(config.dbSnapshotsPath, "dump");
    if (!fs.existsSync(this.dumpPath)) {
      fs.mkdirSync(this.dumpPath, { recursive: true });
    }

    if (options.registerSignalHandlers !== false) {
      this.registerCleanupHandlers();
    }
  }

  private resolveEnvVariables(): readonly EnvVariable[] {
    return this.config.resolveEnvVariables({ port: this.config.port });
  }

  private registerCleanupHandlers() {
    let cleanupInProgress = false;

    const handleSignal = async (signal: string) => {
      if (cleanupInProgress) {
        log.step("Cleanup already in progress, waiting...");
        return;
      }
      cleanupInProgress = true;

      log.info(`\nReceived ${signal}, starting graceful shutdown...`);

      try {
        await this.cleanup();
        await delay(1000);
      } finally {
        process.exit(0);
      }
    };

    process.on("SIGINT", () => {
      void handleSignal("SIGINT");
    });
    process.on("SIGTERM", () => {
      void handleSignal("SIGTERM");
    });
    process.on("SIGHUP", () => {
      void handleSignal("SIGHUP");
    });
    process.on("uncaughtException", (error) => {
      log.error("\nUncaught Exception:", error);
      void handleSignal("UNCAUGHT_EXCEPTION");
    });
    process.on("unhandledRejection", (error) => {
      log.error("\nUnhandled Rejection:", error);
      void handleSignal("UNHANDLED_REJECTION");
    });
  }

  /** Polls the container state and a mongosh ping; fails fast if it exits. */
  private async waitForMongoDB(): Promise<void> {
    const name = this.config.containerName;
    const maxAttempts = 60;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!this.runtime.inspect(name)?.running) {
        throw new Error(
          `MongoDB container "${name}" exited before becoming ready. ` +
            `Run \`podman logs ${name}\` for details — a common cause is another container already holding its data volume.`,
        );
      }
      if (this.runtime.ping(name)) return;
      await delay(1000);
    }
    throw new Error(
      `MongoDB container "${name}" did not become ready within ${maxAttempts}s.`,
    );
  }

  /**
   * Starts or reuses the container named in the config, waits until mongod
   * answers and writes the env vars. Sets `owned` as soon as the container
   * is up, so a failed wait still cleans up what this run brought up.
   */
  private async bringUp({ reset = false }: ContainerOptions): Promise<void> {
    const { containerName: name, port } = this.config;
    this.runtime.ensureMachine();

    const info = this.runtime.inspect(name);
    if (info && info.hostPort !== port) {
      throw new Error(
        `Container "${name}" maps host port ${info.hostPort ?? "(none)"} to 27017, but the config asks for ${port}. ` +
          "Use that port or another container name.",
      );
    }
    if (info && reset) {
      throw new Error(
        `Cannot reset "${name}_data": container "${name}" exists. Remove it and its data with stop + reset first.`,
      );
    }

    if (info?.running) {
      log.step(`Reusing running container "${name}"; it keeps running on exit.`);
      this.owned = "none";
    } else {
      if (await isPortTaken(port)) {
        throw new Error(
          `Port ${port} is already in use by another process; local-mongo-db will not free it. Pick another port with --port.`,
        );
      }
      if (info) {
        log.step(`Starting stopped container "${name}"...`);
        this.runtime.start(name);
        this.owned = "started";
      } else {
        if (reset) this.removeDataVolume();
        log.step(`Creating container "${name}" (pulls the image on first use)...`);
        this.runtime.run([
          "-d",
          "--name",
          name,
          "-p",
          `${port}:27017`,
          "-v",
          `${name}_data:/data/db`,
          "--stop-timeout",
          "30",
          "--init",
          `docker.io/mongodb/mongodb-community-server:${this.config.version}`,
          "mongod",
          "--quiet",
          "--logpath",
          "/dev/null",
          "--noauth",
          "--bind_ip_all",
          "--ipv6",
          "--nounixsocket",
          "--nojournal",
          "--setParameter",
          "diagnosticDataCollectionEnabled=false",
        ]);
        this.owned = "created";
      }
    }

    log.info("Waiting for MongoDB to be ready...");
    try {
      await this.waitForMongoDB();
    } catch (error) {
      await this.cleanup();
      throw error;
    }
    log.success("MongoDB is ready!");

    mightFailSync(() => {
      const vars = this.resolveEnvVariables();
      // Strip first so repeated detach/start runs don't stack duplicates.
      removeEnvKeys(
        this.config.envLocalPath,
        vars.map((v) => v.envKey),
      );
      appendEnvVars(this.config.envLocalPath, vars);
    });
  }

  /** Deletes `<name>_data`. Podman refuses while any container uses it. */
  private removeDataVolume(): void {
    const volume = `${this.config.containerName}_data`;
    log.step(`Removing data volume "${volume}"...`);
    try {
      this.runtime.volumeRm(volume);
    } catch (error) {
      throw new Error(
        `Refusing to delete volume "${volume}"; a container may still use it.\n${(error as Error).message}`,
      );
    }
  }

  private stripEnvVars(): void {
    if (!fs.existsSync(this.config.envLocalPath)) return;
    log.step("Removing local database configuration...");
    removeEnvKeys(
      this.config.envLocalPath,
      this.resolveEnvVariables().map((v) => v.envKey),
    );
    log.step("Local database configuration removed");
  }

  /** Resolves on SIGINT/SIGTERM, or once the container stops running. */
  private waitForStop(): Promise<void> {
    const name = this.config.containerName;
    return new Promise((resolve) => {
      const finish = () => {
        clearInterval(timer);
        process.off("SIGINT", finish);
        process.off("SIGTERM", finish);
        resolve();
      };
      // The interval also keeps Node alive: `run -d` leaves no child process.
      const timer = setInterval(() => {
        if (!mightFailSync(() => this.runtime.inspect(name)).result?.running) {
          log.warn("\nMongoDB container stopped");
          finish();
        }
      }, 2000);
      process.on("SIGINT", finish);
      process.on("SIGTERM", finish);
    });
  }

  private writeDbToBsonFile({ filePath }: { filePath: string }): boolean {
    log.step(`Writing database to BSON file: ${filePath}`);
    try {
      execFileSync(
        "mongodump",
        [
          `--uri=mongodb://localhost:${this.config.port}`,
          `--archive=${filePath}`,
          "--quiet",
        ],
        { stdio: "ignore" },
      );
      return true;
    } catch (error) {
      log.error(
        "Failed to write database to BSON file:",
        (error as Error).message,
      );
      return false;
    }
  }

  /** Gets the local database URI from the configured env file. */
  private getLocalDbUri(): string {
    const primaryLocalKey = this.config.envKeyMapper.dbUrl[0];
    if (primaryLocalKey) {
      const value = readEnvKey(this.config.envLocalPath, primaryLocalKey);
      if (value) return value;
    }
    return `mongodb://localhost:${this.config.port}`;
  }

  /** Gets the hosted Atlas URI from the configured env file. */
  private getHostedAtlasUri(): string {
    if (!fs.existsSync(this.config.envPath)) {
      throw new Error(`Environment file not found at ${this.config.envPath}`);
    }
    const value = readEnvKey(
      this.config.envPath,
      this.config.hostedDbUrlEnvKey,
    );
    if (!value) {
      throw new Error(
        `${this.config.hostedDbUrlEnvKey} not found in ${this.config.envPath}`,
      );
    }
    return value;
  }

  /** `--nsFrom`/`--nsTo` as argv entries, for `execFileSync` (no shell). */
  private nsArgv(): string[] {
    const ns = this.config.namespaceTransform;
    if (!ns) return [];
    return [`--nsFrom=${ns.from}`, `--nsTo=${ns.to}`];
  }

  private loadDbFromBsonFile({ filePath }: { filePath: string }): boolean {
    try {
      execFileSync(
        "mongorestore",
        [
          `--uri=mongodb://localhost:${this.config.port}`,
          `--archive=${filePath}`,
          "--drop",
          ...this.nsArgv(),
        ],
        { stdio: "inherit" },
      );
      return true;
    } catch (error) {
      log.error(
        "Failed to load database from BSON file:",
        (error as Error).message,
      );
      return false;
    }
  }

  /**
   * Undoes what this run brought up: strips this checkout's env keys, then
   * removes a container it created or stops one it started. A reused
   * container keeps running. No-op when there is nothing to undo, so a
   * signal handler and `start()` may both call it.
   */
  async cleanup(): Promise<void> {
    const owned = this.owned;
    if (owned === null) return;
    this.owned = null;

    const name = this.config.containerName;
    this.stripEnvVars();
    try {
      log.info("\nStarting cleanup process...");
      if (owned === "created") {
        log.step(`Removing container "${name}" created by this run...`);
        this.runtime.rm(name);
      } else if (owned === "started") {
        log.step(`Stopping container "${name}" started by this run...`);
        this.runtime.stop(name);
      } else {
        log.step(`Leaving container "${name}" running; this run did not start it.`);
      }
      log.success("Cleanup completed successfully");
      log.success("Switched back to hosted database");
    } catch (error) {
      log.error("Error during cleanup:", (error as Error).message);
    }
  }

  async listHostedDatabases(): Promise<string[]> {
    try {
      const atlasUrl = this.getHostedAtlasUri();
      this.hostedAtlasUri = atlasUrl;

      const client = new MongoClient(this.hostedAtlasUri);
      await client.connect();

      const admin = client.db().admin();
      const result = await admin.listDatabases({ nameOnly: true });

      const databases = result.databases
        .map((db) => db.name)
        .filter((name) => !["admin", "config", "local"].includes(name));

      await client.close();
      return databases;
    } catch (error) {
      log.error("Error listing databases:", (error as Error).message);
      return [];
    }
  }

  async duplicateHostedDb(
    baseDbName: string,
    copiedDbName: string,
  ): Promise<boolean> {
    try {
      if (!fs.existsSync(this.config.envPath)) {
        throw new Error(`Environment file not found at ${this.config.envPath}`);
      }
      if (!this.hostedAtlasUri) {
        this.hostedAtlasUri = this.getHostedAtlasUri();
      }

      const backupPath = path.join(this.dumpPath, "mongo-backup");
      if (!fs.existsSync(backupPath)) {
        fs.mkdirSync(backupPath, { recursive: true });
      }

      log.step(`Dumping database ${baseDbName}...`);
      execFileSync("mongodump", [
        `--uri=${this.hostedAtlasUri}`,
        `--db=${baseDbName}`,
        `--out=${backupPath}`,
      ]);

      log.step(`Restoring to new database ${copiedDbName}...`);
      execFileSync("mongorestore", [
        `--uri=${this.hostedAtlasUri}`,
        `--db=${copiedDbName}`,
        path.join(backupPath, baseDbName),
        "--drop",
        ...this.nsArgv(),
      ]);

      log.step("Cleaning up temporary files...");
      fs.rmSync(backupPath, { recursive: true, force: true });

      log.success(`Successfully duplicated ${baseDbName} to ${copiedDbName}!`);
      return true;
    } catch (error) {
      log.error("Error:", (error as Error).message);
      return false;
    }
  }

  async shutdown() {
    await this.cleanup();
    await delay(1000);
    process.exit(0);
  }

  /**
   * Foreground mode: start or reuse the container, then block until
   * SIGINT/SIGTERM (or the container stops) and clean up by ownership.
   */
  async start(options: ContainerOptions = {}): Promise<void> {
    await this.bringUp(options);

    banner(
      [
        "Local MongoDB is running!",
        `Container: ${this.config.containerName}`,
        `Connection string: mongodb://localhost:${this.config.port}`,
        this.owned === "none"
          ? "Use Ctrl+C to switch back to the hosted DB (the shared container keeps running)"
          : "Use Ctrl+C to stop the database and switch back to the hosted DB",
      ],
      colors.green,
    );

    await this.waitForStop();
    await this.cleanup();
  }

  /**
   * Starts or reuses the container, waits until Mongo answers, writes the
   * env vars and returns. The container keeps running; remove it with `stop()`.
   */
  async detach(options: ContainerOptions = {}): Promise<void> {
    await this.bringUp(options);
    // Handed over to the user: nothing later in this run may stop or remove it.
    this.owned = null;

    banner(
      [
        "Local MongoDB is running in the background!",
        `Container: ${this.config.containerName}`,
        `Connection string: mongodb://localhost:${this.config.port}`,
        "Stop it with --stop",
      ],
      colors.green,
    );
  }

  /**
   * Removes the container by exact name (`rm -f`) and strips this
   * checkout's env keys. With `reset`, then deletes its data volume.
   */
  stop(options: ContainerOptions = {}): void {
    const name = this.config.containerName;
    if (this.runtime.inspect(name)) {
      log.step(`Removing container "${name}"...`);
      this.runtime.rm(name);
      log.success(`Container "${name}" removed`);
    } else {
      log.step(`No container named "${name}"; nothing to remove.`);
    }
    this.owned = null;
    this.stripEnvVars();
    if (options.reset) this.removeDataVolume();
  }

  pull(): boolean {
    try {
      const atlasUrl = this.getHostedAtlasUri();

      log.info(
        `Pulling data from hosted MongoDB connection string: ${this.maskConnectionString(atlasUrl)}...`,
      );
      // execFileSync (no shell): Atlas URIs contain `&`, which a shell would
      // treat as "background this", dropping `--out` and dumping into cwd.
      execFileSync("mongodump", [
        `--uri=${atlasUrl}`,
        `--out=${this.dumpPath}`,
      ]);
      execFileSync("mongorestore", [
        `--uri=mongodb://localhost:${this.config.port}`,
        this.dumpPath,
        "--drop",
        ...this.nsArgv(),
      ]);
      log.success("Data pulled successfully!");

      log.step("Cleaning up temporary dump data...");
      this.clearDumpDir();
      log.success("Cleanup complete!");
      return true;
    } catch (error) {
      log.error("Error:", (error as Error).message);
      return false;
    }
  }

  private clearDumpDir() {
    for (const entry of fs.readdirSync(this.dumpPath)) {
      fs.rmSync(path.join(this.dumpPath, entry), {
        recursive: true,
        force: true,
      });
    }
  }

  private maskConnectionString(uri: string): string {
    try {
      const url = new URL(uri);
      if (url.password) url.password = "****";
      return url.toString();
    } catch {
      return uri.replace(/:\/\/[^@]+@/, "://****@");
    }
  }

  push(source: "current" | (string & {})): boolean {
    try {
      const atlasUrl = this.getHostedAtlasUri();

      if (source === "current") {
        const localDbUri = this.getLocalDbUri();
        log.info("Pushing current local database state to hosted MongoDB...");
        log.step(
          `  Source (from ${path.basename(this.config.envLocalPath)}): ${this.maskConnectionString(localDbUri)}`,
        );
        log.step(
          `  Target (from ${path.basename(this.config.envPath)}): ${this.maskConnectionString(atlasUrl)}`,
        );

        const tempArchive = path.join(this.dumpPath, "_temp_push.bson");

        log.step("\nCreating temporary archive from local database...");
        execFileSync(
          "mongodump",
          [`--uri=${localDbUri}`, `--archive=${tempArchive}`, "--quiet"],
          { stdio: "ignore" },
        );

        log.step("Restoring to hosted MongoDB...");
        execFileSync(
          "mongorestore",
          [`--uri=${atlasUrl}`, `--archive=${tempArchive}`, "--drop"],
          { stdio: "inherit" },
        );

        fs.unlinkSync(tempArchive);

        log.success("Successfully pushed local database to hosted MongoDB!");
        return true;
      } else {
        const loadPath = path.join(
          this.config.dbSnapshotsPath,
          `${source}.bson`,
        );

        if (!fs.existsSync(loadPath)) {
          log.error(`Error: Snapshot "${source}" does not exist`);
          return false;
        }

        log.info(`Pushing snapshot "${source}" to hosted MongoDB...`);

        execFileSync(
          "mongorestore",
          [`--uri=${atlasUrl}`, `--archive=${loadPath}`, "--drop"],
          { stdio: "inherit" },
        );

        log.success(
          `Successfully pushed snapshot "${source}" to hosted MongoDB!`,
        );
        return true;
      }
    } catch (error) {
      log.error("Failed to push to hosted MongoDB:", (error as Error).message);
      return false;
    }
  }

  getMaskedConnectionString(): string {
    return this.maskConnectionString(this.getHostedAtlasUri());
  }

  isTargetHosted(): boolean {
    const uri = this.getHostedAtlasUri();
    return !uri.includes("localhost") && !uri.includes("127.0.0.1");
  }

  isPushBlocked(): { blocked: boolean; reason?: string } {
    if (this.config.enablePushToHosted) {
      return { blocked: false };
    }

    if (this.isTargetHosted()) {
      return {
        blocked: true,
        reason: [
          "",
          colors.orange("═".repeat(70)),
          colors.orange("⛔ PUSH TO HOSTED DATABASE IS BLOCKED"),
          colors.orange("═".repeat(70)),
          "",
          colors.brightRed(
            "Pushing to hosted database is disabled in your config.",
          ),
          "",
          colors.yellow("To unlock this feature:"),
          `  Set ${colors.bold("enablePushToHosted: true")} in your ${colors.bold("defineConfig(...)")} call.`,
          "",
          colors.orange(
            "⚠️  IMPORTANT: think carefully before enabling — this can overwrite production data.",
          ),
          "",
          colors.orange("═".repeat(70)),
          "",
        ].join("\n"),
      };
    }

    return { blocked: false };
  }

  list(): string[] {
    const files = fs.readdirSync(this.config.dbSnapshotsPath);
    return files
      .filter((f) => f.endsWith(".bson"))
      .map((f) => f.replace(".bson", ""))
      .sort();
  }

  save(name: string): string | null {
    const slug = createSnapshotSlug(name);
    const savePath = path.join(this.config.dbSnapshotsPath, `${slug}.bson`);

    log.info("Saving current database state...");
    if (this.writeDbToBsonFile({ filePath: savePath })) {
      log.success(`Snapshot saved: "${slug}"`);
      return slug;
    }
    return null;
  }

  load(slug: string): boolean {
    const loadPath = path.join(this.config.dbSnapshotsPath, `${slug}.bson`);

    if (!fs.existsSync(loadPath)) {
      log.error(`Error: Snapshot "${slug}" does not exist`);
      log.info("\nAvailable snapshots:");
      const available = this.list();
      if (available.length === 0) {
        log.step("  (none)");
      } else {
        available.forEach((s) => log.plain(`  - ${s}`));
      }
      return false;
    }

    log.info(`Loading snapshot: "${slug}"...`);
    if (this.loadDbFromBsonFile({ filePath: loadPath })) {
      log.success("Database state loaded successfully!");
      return true;
    }
    return false;
  }
}
