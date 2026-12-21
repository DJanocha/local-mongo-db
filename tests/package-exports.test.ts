import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Builds dist/ and loads each published entry by package name, so the
// `exports` map itself is under test. Only loads modules: never runs the CLI.

const ROOT = path.resolve(__dirname, "..");
const PKG = "@danieljanocha/local-mongo-db";
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");

// Subpath -> an export it must have.
const ENTRIES = [
  [PKG, "buildCli"],
  [`${PKG}/env`, "buildLocalMongoEnv"],
  [`${PKG}/env/schema`, "buildLocalMongoEnv"],
] as const;

let consumerDir: string;

// Asserts on stdout, so warnings on stderr do not fail a good load. A failed
// load prints nothing, so its stderr shows in the diff. (Passed as the
// assertion message, vitest tries to source-map its stack and crashes.)
const expectOutput = (
  file: string,
  args: string[],
  expected: string,
  cwd = consumerDir,
): void => {
  const result = spawnSync(file, args, { cwd, encoding: "utf8" });
  expect(result.stdout.trim() || result.stderr.trim()).toBe(expected);
};

beforeAll(() => {
  execFileSync("pnpm", ["build"], { cwd: ROOT, stdio: "pipe" });

  // A consumer package without "type": node and tsx treat its files as CJS.
  consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmdb-exports-"));
  fs.writeFileSync(path.join(consumerDir, "package.json"), "{}");
  const scope = path.join(consumerDir, "node_modules", "@danieljanocha");
  fs.mkdirSync(scope, { recursive: true });
  fs.symlinkSync(ROOT, path.join(scope, "local-mongo-db"), "dir");
}, 120_000);

afterAll(() => {
  if (consumerDir) fs.rmSync(consumerDir, { recursive: true, force: true });
});

describe("package exports", () => {
  it("node can require ./dist/env.cjs", () => {
    expectOutput(
      "node",
      ["-e", "console.log(typeof require('./dist/env.cjs').buildLocalMongoEnv)"],
      "function",
      ROOT,
    );
  });

  it.each(ENTRIES)("node can require %s", (spec, name) => {
    expectOutput(
      "node",
      ["-e", `console.log(typeof require(${JSON.stringify(spec)}).${name})`],
      "function",
    );
  });

  it.each(ENTRIES)("node can import %s", (spec, name) => {
    expectOutput(
      "node",
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(spec)}); console.log(typeof m.${name});`,
      ],
      "function",
    );
  });

  it.each(ENTRIES)("tsx can import %s from a CJS .ts file", (spec, name) => {
    const file = path.join(consumerDir, "consumer.ts");
    fs.writeFileSync(
      file,
      `import * as m from ${JSON.stringify(spec)};\n` +
        `console.log(typeof require, typeof m.${name});\n`,
    );
    // `typeof require` proves tsx ran the file as CJS.
    expectOutput(TSX, [file], "function function");
  });
});
