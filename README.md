# @danieljanocha/local-mongo-db

A reusable CLI for managing a local MongoDB container (via podman), pulling/pushing data to a hosted Atlas, taking BSON snapshots, and injecting the right env vars into your local environment file while it runs.

You write one `local-mongo-db.config.ts` and add one line to `package.json`. Done. No entry script, no `__dirname` plumbing.

## Install

```sh
pnpm add -D @danieljanocha/local-mongo-db
```

You'll also need `podman`, `mongodump`, `mongorestore`, and `mongosh` on your PATH.

## Use

### 1. Add the script

```jsonc
// package.json
{
  "scripts": {
    "db:local": "local-mongo-db"
    // or, with explicit path: "local-mongo-db --config ./local-db/config.ts"
  }
}
```

The CLI auto-discovers `local-mongo-db.config.{ts,js,mjs}` in the current working directory.

### 2. Declare the env keys

Put the `buildLocalMongoEnv` call in its own file and import it from `/env/schema` — that subpath is pure Zod, with zero `node:*` imports, so any file a client/edge bundler can reach is safe to import it from:

```ts
// local-mongo-env.ts — bundler-safe, can be imported from anywhere
import { buildLocalMongoEnv } from "@danieljanocha/local-mongo-db/env/schema";

export const localMongoEnv = buildLocalMongoEnv({
  dbUrl: "DATABASE_URL",
  // or mirror into legacy keys: dbUrl: ["DATABASE_URL", "MONGO_URI"],
  dbSource: "NEXT_PUBLIC_DB_SOURCE", // optional label
});
```

### 3. Create the config

```ts
// local-mongo-db.config.ts — Node-only, never reached by client bundles
import { defineConfig } from "@danieljanocha/local-mongo-db/env";

import { localMongoEnv } from "./local-mongo-env";

export default defineConfig({
  port: 27011,
  version: "6.0.13-ubi8",
  dbSnapshotsPath: "./snapshots", // resolved relative to THIS file
  envLocalPath: "../.env.local",
  envPath: "../.env",
  envKeyMapper: localMongoEnv.envKeyMapper,
  enablePushToHosted: true,
  enableHostedDbDuplication: true,
});
```

All path fields (`dbSnapshotsPath`, `envLocalPath`, `envPath`) are resolved **relative to the config file's directory** — no `__dirname` / `WORKSPACE_ROOT` math needed. Absolute paths are kept as-is.

Run `pnpm db:local` to launch the interactive wizard. Pass flags (`--list`, `--load-last`, etc.) to skip it.

### Entry points

| Import | Contains | Use it for |
|---|---|---|
| `@danieljanocha/local-mongo-db` | Everything, incl. the CLI and the `mongodb` driver | Node-only scripts and the CLI itself. |
| `@danieljanocha/local-mongo-db/env` | `defineConfig`, `resolveConfig` + types. Uses `node:path` internally — Node-only. | Your `local-mongo-db.config.ts`. |
| `@danieljanocha/local-mongo-db/env/schema` | `buildLocalMongoEnv` + types — pure Zod, no `node:*` imports. | Anywhere reachable by a client/edge bundler (e.g. your t3-oss `env.ts`, the file that holds `localMongoEnv`). |

Why keep `localMongoEnv` in its own file: frameworks like Next.js bundle whatever your `env.ts` transitively imports. If `localMongoEnv` lived in `local-mongo-db.config.ts`, then importing it into `env.ts` would drag `defineConfig` (and its `node:path` import) into the client bundle and break the build with `Module not found: Can't resolve 'path'`. A dedicated `local-mongo-env.ts` keeps the schema side bundler-safe and the config side Node-only.

> Earlier versions of this README imported `buildLocalMongoEnv` from `/env`. That still works for back-compat, but `/env` also exposes `defineConfig` / `resolveConfig` and therefore pulls `node:path` into the import graph — prefer `/env/schema` for any file a client bundle can reach.

## Type-safe env keys with t3-oss

`buildLocalMongoEnv` returns a Zod object schema alongside the mapper. Import `localMongoEnv` from the dedicated file (above) and spread its `.shape` into your `@t3-oss/env-*` setup — the same env keys validate at startup, and the import graph stays bundler-safe:

```ts
// env.ts — bundler-safe; reachable from client code
import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

import { localMongoEnv } from "./local-mongo-env";

export const env = createEnv({
  server: {
    ...localMongoEnv.schema.shape, // DATABASE_URL etc.
    OTHER_SERVER_KEY: z.string(),
  },
  client: {
    NEXT_PUBLIC_OTHER: z.string(),
  },
  // ...
});
```

Single source of truth: the env-var names live in `local-mongo-env.ts`; both the runtime injector (via `local-mongo-db.config.ts`) and your env schema (via `env.ts`) derive from the same builder call.

## Configuration reference

| Field | Default | Description |
|---|---|---|
| `containerName` | `local-mongo-<pkg>-<port>` | Podman container name. `<pkg>` is the `name` of the nearest `package.json` at or above the config file's folder. Data lives in the `<containerName>_data` volume. Overridable at runtime with `--container-name`. |
| `port` | `27017` | Local TCP port. Overridable at runtime with `--port`. |
| `version` | `"6.0.13-ubi8"` | `mongodb-community-server` image tag. |
| `dbSnapshotsPath` | — | Directory for `.bson` snapshots and the `dump/` working dir. Config-file-relative. |
| `envLocalPath` | — | Env file the CLI writes local-mode variables into (e.g. `.env.local`). Config-file-relative. |
| `envPath` | — | Env file the CLI reads the hosted Atlas URI from (e.g. `.env`). Config-file-relative. |
| `envKeyMapper` | — | `{ dbUrl: string \| string[]; dbSource?: string \| string[] }`. Canonical → env-var-name map. |
| `extraEnvVariables` | — | Optional `({ port }) => [{ envKey, value }]` for env vars outside the canonical mapper. |
| `hostedDbUrlEnvKey` | `"DATABASE_URL"` | Key read from `envPath` for the hosted Atlas URI. |
| `enablePushToHosted` | `false` | Reveal the `push` action and `--push` / `--push-current` flags. |
| `enableHostedDbDuplication` | `false` | Reveal the `duplicate-hosted-db` action. |
| `namespaceTransform` | — | `{ from, to }` forwarded as `--nsFrom` / `--nsTo` to `mongorestore`. |

## CLI flags

```
--config <path>          Use a specific config file (overrides auto-discovery)
--list                   List all available snapshots
--load-last              Load the most recent DB snapshot
--load <slug>            Load a specific snapshot by slug
--save-as <name>         Save the current database state with the given name
--start                  Start or reuse local MongoDB without the wizard; Ctrl+C to exit
--detach                 Start or reuse the container, wait until Mongo answers, exit 0, leave it running
--keep-running           Alias for --detach
--stop                   Remove the named container; its data volume stays
--reset                  Delete the <containerName>_data volume: with --stop, or with --start/--detach when no container exists
--container-name <name>  Container name (overrides the config)
--push <slug>            DANGEROUS: push a snapshot to hosted DB (requires confirmation)
--push-current           DANGEROUS: push current local DB to hosted (requires confirmation)
-p, --port <n>           MongoDB port (overrides the config default)
```

`--push` and `--push-current` only appear when `enablePushToHosted: true`.

With no flags, an interactive wizard appears. `push` and `duplicate-hosted-db` choices appear only when their corresponding `enable*` flag is on.

## Container lifecycle

The CLI touches only the container named by `containerName` (or `--container-name`). It never kills processes and never touches other containers.

| Container with that name | `--start` | On exit (Ctrl+C / SIGTERM) |
|---|---|---|
| running | reused | left running |
| stopped | started | stopped, not removed |
| none | created, data in `<containerName>_data` | removed by exact name; the volume stays |

If something other than that container holds the port, the CLI exits with an error naming the port. `--detach` starts the same way, then exits 0 and leaves the container running. `--stop` removes it.

## What "env injection" means

Once Mongo answers, the CLI **appends** every mapper-derived env key (plus `extraEnvVariables`) to `envLocalPath`. Each `envKeyMapper.dbUrl` entry gets `mongodb://localhost:${port}`; each `envKeyMapper.dbSource` entry gets `"local"`. When a `--start` run exits (Ctrl+C / SIGTERM), it **strips** those same keys back out, even if the container keeps running. After `--detach` the keys stay until `--stop`. The "local override" tricks your app into talking to the local container while leaving your hosted `envPath` untouched.

## Sharing one container across checkouts

Several checkouts or agents can share one Mongo container. Each keeps its own databases under its own name prefix.

1. Pin the container name and port. Use the same values in every checkout. Give each checkout its own prefix through `extraEnvVariables`:

   ```ts
   // apps/web/local-mongo-db.config.ts
   import path from "node:path";

   import { defineConfig } from "@danieljanocha/local-mongo-db/env";

   import { localMongoEnv } from "./local-mongo-env";

   // The checkout's root folder name, e.g. "app" or "app-agent-a".
   // This file sits in apps/web/, so the root is two levels up.
   // Mongo db names can't hold `.`, `/`, spaces or `$`, so swap those out.
   const checkout = path
     .basename(path.resolve(import.meta.dirname, "../.."))
     .replace(/[^a-zA-Z0-9_-]/g, "_");

   export default defineConfig({
     containerName: "local-mongo-shared", // same in every checkout
     port: 27017, // same in every checkout
     dbSnapshotsPath: "./snapshots",
     envLocalPath: "../../.env.local",
     envPath: "../../.env",
     envKeyMapper: localMongoEnv.envKeyMapper,
     extraEnvVariables: () => [{ envKey: "DB_PREFIX", value: checkout }],
   });
   ```

   The connection string has no database name. Your app builds its database names from the prefix, e.g. `` `${process.env.DB_PREFIX}_app` ``.

2. Start it detached, from any checkout:

   ```sh
   pnpm db:local --detach
   ```

   The first run creates the container. Later runs reuse it. Each run waits until Mongo answers, writes its own env keys, exits 0 and leaves the container running.

3. When everyone is done, from any checkout:

   ```sh
   pnpm db:local --stop          # removes the container; data stays in local-mongo-shared_data
   pnpm db:local --stop --reset  # also deletes the data
   ```

Keep in mind:

- Use `--detach`, not `--start`. A `--start` run that created the container removes it on exit, under the other checkouts.
- Use the same port everywhere. A container mapped to another port is an error.
- `--stop` removes the container for every checkout, but strips only this checkout's env keys.
- Snapshots cover the whole instance. `--save-as` dumps every checkout's databases. `--load` and `pull` drop and restore every collection in the archive, under the archive's database names, not your prefix.
- To restore into your prefix, set `namespaceTransform`, e.g. `` { from: "app.*", to: `${checkout}_app.*` } ``.

The derived default name `local-mongo-<pkg>-<port>` already matches across checkouts of one package. A fixed `containerName` makes that explicit and lets other packages join.

## Migration from 0.2.x

The data volume is named `<containerName>_data`. Projects that relied on the old default `mongodb` lose sight of their `mongodb_data` volume. The data is not deleted, just not mounted. To keep it, set `containerName: "mongodb"` in the config:

```ts
export default defineConfig({
  containerName: "mongodb", // mounts the existing mongodb_data volume
  // ...
});
```

The CLI no longer kills processes by port or removes `rootless-cni-infra`. A busy port is now an error. See [CHANGELOG.md](./CHANGELOG.md) for the full list. The library API is unchanged.

## License

MIT
