# Changelog

## 0.3.0

Several checkouts and agents can now share one local Mongo container. The CLI touches only the container it is named after. It removes that container only when this run created it.

### Breaking

- **Removed killing processes by port.** 0.2.x ran `lsof -ti :<port> | xargs kill -9` on exit. That could hit podman's `gvproxy` and take down every container. Now a busy port is an error: if something other than our container holds the port, the CLI exits with a message naming the port.
- **The default container name is now `local-mongo-<pkg>-<port>`, not `mongodb`.** `<pkg>` is the `name` of the nearest `package.json` at or above the config file's folder (or that folder's name when there is none), lowercased to `[a-z0-9_.-]`. The CLI prints the name it uses. Set `containerName: "mongodb"` to keep the old one.
- **No more removal of `rootless-cni-infra`.** The CLI never touches a container it did not create.
- **An existing running container is reused and left running.** 0.2.x removed any container with our name (`rm -f`) before starting. Now a running one is reused and keeps running on exit. A stopped one is started, and stopped again on exit. Only a container this run created is removed on exit, by exact name.

### Added

- `--detach` (alias `--keep-running`): start or reuse the container, wait until Mongo answers, write the env keys, exit 0 and leave it running.
- `--stop`: remove only the named container and strip this checkout's env keys. The data volume stays.
- `--reset`: delete the `<containerName>_data` volume. Use `--stop --reset`, or `--start` / `--detach` with `--reset` when no container with that name exists.
- `--container-name <name>`: set the container name for one run, over the config.
- CJS exports: `.`, `/env` and `/env/schema` gain a `require` condition. They now load under ESM `import`, `require()` and tsx in CJS packages.

### Fixed

- Anonymous volumes are no longer leaked on exit or `--stop`. The container is removed with `podman rm -f -v`, which deletes the image's anonymous `/data/configdb` volume. The `<containerName>_data` volume stays.

### Library API unchanged

The library API is unchanged. `defineConfig`, `resolveConfig`, `buildLocalMongoEnv`, all config fields and all existing CLI flags keep their signatures. Only the behavior listed under Breaking changes. For example, `resolveConfig` returns the derived `containerName` when the config sets none.

### Migration

The data volume is named `<containerName>_data`. Projects that relied on the old default lose sight of their `mongodb_data` volume. The data is not deleted, just not mounted. To keep it, set `containerName: "mongodb"` in the config:

```ts
export default defineConfig({
  containerName: "mongodb", // mounts the existing mongodb_data volume
  // ...
});
```

`podman volume ls` shows which volumes you have. The derived name includes the port, so `--port` with no `containerName` also picks another container and volume.
