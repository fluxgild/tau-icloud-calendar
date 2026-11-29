/**
 * 產生「本機開發用」的格式 2 包。
 *
 * 為什麼需要這個：正式的 `dist/<id>-<version>.zip` 是格式 4，只能經插件中心或
 * 顯式支援該協議的開發宿主安裝，**不能**寫進 `~/.editor/plugins`。要在自己的 Tau
 * 上驗證連線、同步、憑證流程，就得另外做一個格式 2 的包。
 *
 * 這個包只用於本機驗證，不進 Release，也不該被提交。
 *
 * 用法：node scripts/build-dev-package.mjs
 */
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import AdmZip from "adm-zip";

const root = process.cwd();
const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));

// 建置產物目錄：build.mjs 會把這個版本留在 dist/<version>-<buildId>/
const pointer = path.join(root, "dist", `tau-build-${manifest.id}.json`);
const build = JSON.parse(await readFile(pointer, "utf8"));
const source = path.join(root, "dist", build.directory);

const legacy = {
  formatVersion: 2,
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  version: manifest.version,
  minAppVersion: "0.68.0",
  platform: "desktop",
  apiVersion: 1,
  format: "cjs",
  main: "main.js",
  categories: manifest.categories,
  keywords: manifest.keywords,
  permissions: manifest.permissions,
  backend: manifest.backend,
  integrity: {},
};

const staging = await mkdtemp(path.join(root, "dist", ".dev-"));
const files = ["main.js", "main.css", "backend.js", "README.md", "CHANGELOG.md", "LICENSE"];
for (const name of files) {
  try {
    await writeFile(path.join(staging, name), await readFile(path.join(source, name)));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// 完整性摘要一定要算：Tau 載入時會逐檔比對，空的 integrity 會被判為
// 「插件產物缺少有效的完整性摘要」而拒絕載入，外掛根本不會出現在可用清單裡。
for (const name of files.filter(name => name.endsWith(".js") || name.endsWith(".css"))) {
  try {
    legacy.integrity[name] = createHash("sha256")
      .update(await readFile(path.join(staging, name)))
      .digest("hex");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
if (Object.keys(legacy.integrity).length === 0)
  throw new Error("沒有任何可計算摘要的產物，開發包會裝不起來");

// 格式 4 的 manifest 沒有 styles 欄位（由打包器補），格式 2 要自己寫，
// 否則 Tau 不會載入 main.css，設定頁會變成沒有樣式的純文字。
if (legacy.integrity["main.css"]) legacy.styles = "main.css";

await writeFile(path.join(staging, "manifest.json"), JSON.stringify(legacy, null, 2));

const zip = new AdmZip();
zip.addLocalFolder(staging, manifest.id);
const archive = path.join(root, "dist", `dev-${manifest.id}-${manifest.version}.zip`);
zip.writeZip(archive);
await rm(staging, { recursive: true, force: true });

await mkdir(path.dirname(archive), { recursive: true });
console.log(`開發包：${archive}`);

// --install：直接寫進 ~/.editor/plugins/<id>（只在帶這個參數時才動使用者的目錄）。
if (process.argv.includes("--install")) {
  const home = process.env.HOME ?? "";
  const pluginsRoot = path.join(home, ".editor", "plugins");
  const target = path.join(pluginsRoot, manifest.id);
  const backups = path.join(home, ".editor", "plugin-backups");
  await mkdir(backups, { recursive: true });
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(backups, `${manifest.id}-${stamp}`);
    await rename(target, backup);
    console.log(`舊版已移到：${backup}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const staging2 = await mkdtemp(path.join(path.dirname(archive), ".install-"));
  zip.extractAllTo(staging2, true);
  await cp(path.join(staging2, manifest.id), target, { recursive: true });
  await rm(staging2, { recursive: true, force: true });
  console.log(`已安裝：${target}`);
  console.log("到 Tau 的「設定 → 外掛」啟用它，再進外掛設定頁連接 iCloud。");
} else {
  console.log("加上 --install 可直接裝進 ~/.editor/plugins（僅限本機驗證，不要發佈）");
}
