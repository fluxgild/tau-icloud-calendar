import { readFile, mkdir, mkdtemp, rename, rm, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import AdmZip from "adm-zip";

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
if (manifest.targets)
  throw new Error("跨端开发包不能写入正式客户端插件目录，请使用显式支持该协议的开发宿主");
if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(manifest.id)) throw new Error("插件 ID 无效");
if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version)) throw new Error("插件版本无效");
const root = path.join(homedir(), ".editor/plugins");
const target = path.join(root, manifest.id);
// 本機更新：帶 --replace 時把舊版本移到 ~/.editor/plugin-backups/，而不是要求使用者手動搬目錄。
// 預設行為維持模板原本的「已存在就拒」，避免誤蓋。
const replace = process.argv.includes("--replace");
try {
  await lstat(target);
  if (!replace) throw new Error(`目标已存在，请先停用插件并备份或移走旧目录：${target}`);
  // 備份一定放在 plugins/ 之外：Tau 掃描 plugins/ 底下每個目錄，留一個
  // `fluxmate.notion-sync.old-...` 會讓它報「插件目錄名必須與 manifest.id 一致」。
  const backupRoot = path.join(root, "..", "plugin-backups");
  await mkdir(backupRoot, { recursive: true });
  const backup = path.join(backupRoot, `${manifest.id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await rename(target, backup);
  console.log(`旧版本已移到：${backup}`);
  console.log("（確認新版可用後可自行刪除）");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const zip = new AdmZip(path.resolve("dist", `${manifest.id}-${manifest.version}.zip`));
const entries = zip.getEntries().filter(entry => !entry.isDirectory);
const packaged = JSON.parse(zip.readAsText(`${manifest.id}/manifest.json`));
if (packaged.formatVersion === 4)
  throw new Error(
    "格式 4 包不能写入正式客户端目录，请通过插件中心安装，或使用显式支持该协议的开发宿主"
  );
// 没有 main 的是独立 Skill 包，只含 skills/ 目录
const skillPackage = packaged.main === undefined;
if (
  (!skillPackage && packaged.main !== "main.js") ||
  (packaged.styles !== undefined && packaged.styles !== "main.css")
)
  throw new Error("ZIP入口与模板约定不一致");
if (packaged.backend !== undefined) {
  const { validatePluginManifest } = await import("@tau/plugins/package");
  validatePluginManifest(packaged, { strict: true });
  if (packaged.backend.entry !== "backend.js") throw new Error("后台模板入口必须是 backend.js");
} else if (packaged.formatVersion !== 1) throw new Error("插件包格式无效");
const integrity = packaged.integrity ?? {};
const allowed = [
  "manifest.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  ...Object.keys(integrity).filter(file => !skillPackage || file.startsWith("skills/")),
];
for (const entry of entries) {
  if (!allowed.some(file => entry.entryName === `${manifest.id}/${file}`))
    throw new Error("ZIP 包含非约定文件");
}
if (packaged.id !== manifest.id || packaged.version !== manifest.version)
  throw new Error("ZIP 与当前 manifest 不一致，请重新构建");
if (!skillPackage && !integrity["main.js"]) throw new Error("产物校验失败：main.js");
for (const [file, digest] of Object.entries(integrity)) {
  const bytes = zip.readFile(`${manifest.id}/${file}`);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error(`产物校验失败：${file}`);
}
await mkdir(root, { recursive: true });
const staging = await mkdtemp(path.join(root, ".installing-"));
try {
  zip.extractAllTo(staging, false);
  await rename(path.join(staging, manifest.id), target);
  console.log(
    skillPackage
      ? `已安装：${target}\n在 Tau 插件页点「重新扫描」，Skill 会出现在 Skill 页。`
      : `已安装：${target}\n在 Tau 插件页点「重新扫描」，然后启用“${manifest.name}”。`
  );
} finally {
  await rm(staging, { recursive: true, force: true });
}
