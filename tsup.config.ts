import { defineConfig } from "tsup";

const shared = {
  // tsup builds these configs in parallel, so a per-config clean could wipe
  // the other config's output. `pnpm build` empties dist/ first instead.
  clean: false,
  splitting: false,
  sourcemap: true,
  target: "node20",
  treeshake: true,
} as const;

export default defineConfig([
  {
    ...shared,
    entry: {
      index: "src/index.ts",
      env: "src/env.ts",
      "env/schema": "src/build-local-mongo-env.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
  },
  {
    ...shared,
    entry: { bin: "src/bin.ts" },
    format: ["esm"],
  },
]);
