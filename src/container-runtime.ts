import { execFileSync } from "node:child_process";

/** What the manager needs to know about a container. */
export type ContainerInfo = {
  running: boolean;
  /** Host port mapped to the container's 27017, if any. */
  hostPort: number | undefined;
};

/**
 * Every podman call the manager makes on the container lifecycle. The
 * default runs `podman` via `execFileSync` (argv, never a shell string);
 * tests inject a fake.
 */
export type ContainerRuntime = {
  /** Starts the podman machine when it is not running. */
  ensureMachine(): void;
  /** `null` when no container has this exact name. */
  inspect(name: string): ContainerInfo | null;
  /** `podman run <args>`. */
  run(args: readonly string[]): void;
  start(name: string): void;
  stop(name: string): void;
  /**
   * `podman rm -f -v <name>`, exact name only. `-v` removes the container's
   * anonymous volumes only. The named `<name>_data` volume stays.
   */
  rm(name: string): void;
  /** `true` when mongod inside the container answers a ping. */
  ping(name: string): boolean;
  /**
   * Removes a volume. No-op when it does not exist. Must throw while any
   * container still uses it (podman does so on its own without `--force`).
   */
  volumeRm(name: string): void;
};

const podman = (args: readonly string[]): string =>
  execFileSync("podman", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/** `podman … exists` exits 1 for "no"; any other failure is a real error. */
const exists = (args: readonly string[]): boolean => {
  try {
    podman(args);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
};

type InspectJson = {
  State: { Running: boolean };
  HostConfig?: {
    PortBindings?: Record<string, { HostPort?: string }[] | null> | null;
  };
};

export const podmanRuntime: ContainerRuntime = {
  ensureMachine() {
    let running = false;
    try {
      running = podman(["machine", "list"]).includes("Currently running");
    } catch {
      running = false;
    }
    if (!running) podman(["machine", "start"]);
  },

  inspect(name) {
    if (!exists(["container", "exists", name])) return null;
    const [data] = JSON.parse(
      podman(["container", "inspect", name]),
    ) as InspectJson[];
    if (!data) return null;
    const hostPort = data.HostConfig?.PortBindings?.["27017/tcp"]?.[0]?.HostPort;
    return {
      running: data.State.Running,
      hostPort: hostPort ? Number(hostPort) : undefined,
    };
  },

  run(args) {
    // stderr goes to the terminal so image pull progress and errors show.
    execFileSync("podman", ["run", ...args], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  },

  start(name) {
    podman(["start", name]);
  },

  stop(name) {
    podman(["stop", name]);
  },

  rm(name) {
    podman(["rm", "-f", "-v", name]);
  },

  ping(name) {
    try {
      podman([
        "exec",
        name,
        "mongosh",
        "--quiet",
        "--eval",
        "db.runCommand('ping').ok",
      ]);
      return true;
    } catch {
      return false;
    }
  },

  volumeRm(name) {
    if (!exists(["volume", "exists", name])) return;
    podman(["volume", "rm", name]);
  },
};
