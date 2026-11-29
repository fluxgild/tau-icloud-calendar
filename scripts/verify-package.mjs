/**
 * 發佈產物的安全檢查：在 `pnpm build` 打包前、以及對已存在的 ZIP，都跑同一套規則。
 *
 * 兩件事，缺一不可：
 *  1. **allowlist**：插件包裡只准出現「必要的執行檔與說明文件」。多了什麼就代表
 *     有人不小心把本機資料、除錯輸出或整個 node_modules 打進去了。
 *  2. **內容掃描**：就算檔名合法，內容也可能夾著憑證或真實個人資料。
 *     這一步掃的是最終會上傳到插件中心的那份位元組。
 *
 * 掃到東西時**不印出敏感值本身**（只印檔名、行號與規則名）：報告本身也是要貼給人看的，
 * 把密碼再複製一次進報告就等於沒修。
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";

/** 允許出現在包裡的檔名（相對於包根目錄）。 */
const ALLOWED_EXACT = new Set([
  "manifest.json",
  "main.js",
  "main.css",
  "backend.js",
  "CHANGELOG.md",
  "LICENSE",
]);

/** 允許出現的檔名樣式：多語說明與 skills 底下的檔案。 */
const ALLOWED_PATTERNS = [/^README(\.(?:zh-CN|zh-TW|en-US))?\.md$/, /^skills\/[A-Za-z0-9._-]+\/.*$/];

/** 絕對不該被帶進包裡的東西。 */
const FORBIDDEN_PATTERNS = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.env(\.|$)/,
  /\.map$/,
  /(^|\/)icloud-calendar\.json$/,
  /(^|\/)credentials[\w.-]*\.json$/,
  /(^|\/)secrets?[\w.-]*\.json$/,
  /\.(pem|key|p12|pfx|ics|ical|db|sqlite3?|log|tmp)$/,
  /(^|\/)(dist|tests|src|docs|\.github)(\/|$)/,
];

/** 內容掃描規則：命中就是「不能發佈」。 */
const CONTENT_RULES = [
  // 介面上的輸入提示寫的是 `xxxx-xxxx-xxxx-xxxx`，那不是密碼，要排除掉。
  { name: "apple-app-password", pattern: /\b(?!xxxx-xxxx-xxxx-xxxx\b)[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}\b/ },
  { name: "basic-auth-header", pattern: /Authorization"?\s*[:=]\s*["']?Basic\s+[A-Za-z0-9+/=]{16,}/i },
  { name: "bearer-token", pattern: /\bBearer\s+[A-Za-z0-9._-]{24,}/ },
  { name: "private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "aws-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "machine-path", pattern: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: "icloud-dsid-path", pattern: /\/\d{8,}\/calendars\// },
  { name: "private-host", pattern: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
];

/**
 * 掃一個目錄（解開的插件包）。
 *
 * 回傳 `{ ok, problems }`；`problems` 只含檔名與規則名，不含命中內容。
 */
export async function verifyPackage(root, { allowSkills = true } = {}) {
  const problems = [];
  const files = [];

  async function walk(relative) {
    const full = path.join(root, relative);
    for (const entry of await readdir(full, { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      if (entry.isSymbolicLink()) {
        problems.push(`${child}: 不允許符號連結`);
        continue;
      }
      const info = await stat(path.join(root, child));
      if (!info.isFile()) {
        problems.push(`${child}: 不是普通檔案`);
        continue;
      }
      files.push(child);
    }
  }
  await walk("");

  for (const file of files) {
    if (FORBIDDEN_PATTERNS.some(pattern => pattern.test(file))) {
      problems.push(`${file}: 這個檔案不該被打包`);
      continue;
    }
    const allowed =
      ALLOWED_EXACT.has(file) || ALLOWED_PATTERNS.some(pattern => pattern.test(file));
    if (!allowed || (!allowSkills && file.startsWith("skills/"))) {
      problems.push(`${file}: 不在允許清單裡`);
      continue;
    }
  }

  if (!files.includes("manifest.json")) problems.push("缺少 manifest.json");
  if (!files.includes("README.md")) problems.push("缺少 README.md");

  // 內容掃描只跑「會被執行的程式」與 manifest：README 舉例說明 app-specific password
  // 的格式是合理的，不該被當成洩漏。
  for (const file of files) {
    if (!/\.(js|css|json)$/.test(file)) continue;
    const text = await readFile(path.join(root, file), "utf8");
    for (const rule of CONTENT_RULES) {
      if (rule.pattern.test(text)) problems.push(`${file}: 命中規則 ${rule.name}`);
    }
  }

  return { ok: problems.length === 0, problems, files };
}

/** 對 ZIP 內容（檔名 → Buffer）做同一套檢查；release workflow 用得到。 */
export async function verifyZipEntries(entries) {
  const problems = [];
  for (const [name, buffer] of entries) {
    const file = name.split("/").slice(1).join("/"); // 去掉最外層的 id 目錄
    if (!file) continue;
    if (FORBIDDEN_PATTERNS.some(pattern => pattern.test(file))) {
      problems.push(`${file}: 這個檔案不該被打包`);
      continue;
    }
    const allowed = ALLOWED_EXACT.has(file) || ALLOWED_PATTERNS.some(pattern => pattern.test(file));
    if (!allowed) {
      problems.push(`${file}: 不在允許清單裡`);
      continue;
    }
    if (!/\.(js|css|json)$/.test(file)) continue;
    const text = buffer.toString("utf8");
    for (const rule of CONTENT_RULES) {
      if (rule.pattern.test(text)) problems.push(`${file}: 命中規則 ${rule.name}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** 產生各檔案的 sha256，讓 release 報告可以對得上。 */
export async function digestOf(root) {
  const out = {};
  async function walk(relative) {
    for (const entry of await readdir(path.join(root, relative || "."), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      out[child] = createHash("sha256")
        .update(await readFile(path.join(root, child)))
        .digest("hex");
    }
  }
  await walk("");
  return out;
}

// CLI：node scripts/verify-package.mjs <解開的目錄或 .zip>
if (process.argv[1] && process.argv[1].endsWith("verify-package.mjs")) {
  const target = process.argv[2];
  if (!target) {
    console.error("用法：node scripts/verify-package.mjs <解開的插件包目錄或 .zip>");
    process.exit(2);
  }
  // 直接吃 ZIP 比較實用：發佈前檢查的就是這個檔，不必先手動解壓。
  let result;
  if (target.endsWith(".zip")) {
    const zip = new AdmZip(target);
    const entries = zip.getEntries().filter(entry => !entry.isDirectory);
    const staged = await mkdtemp(path.join(tmpdir(), "verify-"));
    zip.extractAllTo(staged, true);
    const root = entries.length > 0 ? path.join(staged, entries[0].entryName.split("/")[0]) : staged;
    result = await verifyPackage(root);
  } else {
    result = await verifyPackage(target);
  }
  if (result.ok) {
    console.log(`檢查通過：${result.files.length} 個檔案`);
  } else {
    console.error("檢查未通過：");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  }
}
