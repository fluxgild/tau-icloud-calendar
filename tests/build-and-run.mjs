/** 用 esbuild 把 tests/run.ts 打包成 cjs 再執行：避免 Node 的型別剝除對 .js 匯入的限制。 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const out = join(here, "run.mjs");

execFileSync(
  join(root, "node_modules/.bin/esbuild"),
  [
    join(here, "run.ts"),
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--alias:@tau/plugins=./tests/tau-plugins-stub.mjs",
    `--outfile=${out}`,
    "--log-level=error",
  ],
  { cwd: root, stdio: "inherit" }
);
execFileSync(process.execPath, [out], { cwd: root, stdio: "inherit" });
