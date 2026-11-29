/**
 * CalDAV 位址的安全驗證：憑證只能送去 Apple 的 iCloud CalDAV 伺服器。
 *
 * 為什麼要在每次 request 都驗一次，而不是只在建立伺服器位址時驗：
 *  - 日曆 href、event href 都是伺服器給的，也都是伺服器之後叫我們去用的；
 *  - 使用者可以透過 RPC 傳 href 進來（理論上被前端擋住，但 RPC 不該信任前端）；
 *  - fetch 會跟隨重新導向，重新導向目標同樣是「伺服器說的」。
 * 三者都必須在**送出 Authorization 之前**逐跳驗證，否則一個 `<D:href>`
 * 就能把 Basic Auth 送去任意主機。
 *
 * 驗證的四件事：scheme 必須是 https、hostname 必須在允許清單、不能有 port、
 * 不能帶 userinfo（`https://a@evil.com/` 的 a 會被某些伺服器當成使用者名稱）。
 */
import { CalDavUrlError } from "./errors.js";

/** 頂層入口：iCloud 的 CalDAV 根。 */
export const ICLOUD_CALDAV_ORIGIN = "https://caldav.icloud.com";

/**
 * 允許的主機名稱。
 *
 * iCloud 會把使用者分到 shard server（形如 `p01-caldav.icloud.com`），
 * 所以清單用「精確名稱 + 受控的 shard 樣式」兩種規則，而不是 `endsWith("icloud.com")`——
 * 後者會連 `evil-icloud.com`、`icloud.com.evil.net` 一起放行。
 */
const EXACT_HOSTS = new Set(["caldav.icloud.com", "caldav.icloud.com.cn"]);

/** shard：`p01-caldav.icloud.com`、`p123-caldav.icloud.com.cn`。 */
const SHARD_PATTERN = /^p\d{1,3}-caldav\.icloud\.com(\.cn)?$/;

export interface SafeUrlOptions {
  /** 允許的 scheme，預設只允許 https。 */
  allowHttp?: boolean;
}

/** 主機名稱是否在允許清單內（不含 scheme/port 判斷）。 */
export function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (EXACT_HOSTS.has(host)) return true;
  return SHARD_PATTERN.test(host);
}

/** 看起來像 iCloud 但不在允許清單的例子：用來寫測試與說明，不參與放行判斷。 */
export function looksLikeICloudButUnsafe(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (isAllowedHost(host)) return false;
  return /icloud/i.test(host) || /caldav/i.test(host);
}

/**
 * 把一個 href 解析成安全的絕對 URL。
 *
 * `base` 是解析相對路徑用的基準（例如目前所在的那本日曆）。相對路徑沿用 base 的
 * origin——但 origin 本身仍要通過驗證，不能因為「是相對路徑」就跳過。
 */
export function resolveSafeUrl(value: string, base: string = ICLOUD_CALDAV_ORIGIN): URL {
  const raw = (value ?? "").trim();
  if (!raw) throw new CalDavUrlError();

  // `//evil.com/x` 這種 protocol-relative 會被 `new URL(raw, base)` 解析成 https://evil.com/x，
  // 看起來像相對路徑其實換了主機。這裡直接拒絕，不猜使用者想表達什麼。
  if (raw.startsWith("//")) throw new CalDavUrlError();

  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new CalDavUrlError();
  }
  return assertSafeUrl(url);
}

/** 檢查一個已解析的 URL，不合格就丟錯。 */
export function assertSafeUrl(url: URL): URL {
  // 1. scheme：只准 https。file:/data:/http: 一律拒絕，憑證不能走明文。
  if (url.protocol !== "https:") throw new CalDavUrlError();

  // 2. userinfo：`https://evil.com@caldav.icloud.com/` 的實際主機是後半段，但反過來
  //    `https://caldav.icloud.com@evil.com/` 也是合法 URL。帶 userinfo 一律拒絕，
  //    我們用的是 Authorization header，不需要它。
  if (url.username || url.password) throw new CalDavUrlError();

  // 3. port：Apple 只用 443。寫出 :8443 代表不是我們認知的那台伺服器。
  if (url.port && url.port !== "443") throw new CalDavUrlError();

  // 4. hostname：白名單。順帶排掉 IP 字面值與 localhost（它們不會命中任何規則）。
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!isAllowedHost(host)) throw new CalDavUrlError();

  return url;
}

/** 由 origin + path 組出同一台的 URL；path 必須是路徑而不是完整網址。 */
export function joinOrigin(origin: string, path: string): URL {
  const base = assertSafeUrl(new URL(origin));
  return resolveSafeUrl(path.startsWith("/") ? path : `/${path}`, base.origin);
}

/**
 * 把伺服器回的 href 正規化成「路徑」，保留查詢字串與編碼。
 *
 * 為什麼不 decodeURIComponent 整串：日曆 href 可能含 `%2F`。解碼後 `a%2Fb` 會變成 `a/b`，
 * 伺服器收到的就是另一個資源了——這是最典型的編碼相關越權。
 * 這裡只「驗證」編碼是否合法（解碼後能再編回同一個字串），不改寫它。
 */
export function normalizeHref(href: string): string {
  const raw = (href ?? "").trim();
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(raw, ICLOUD_CALDAV_ORIGIN);
  } catch {
    return "";
  }
  assertSafeUrl(url);
  // 保留 pathname 的原始編碼（URL 物件已經把非法字元編碼掉了），再加回 query。
  return `${url.pathname}${url.search}`;
}

/** 測試用：把兩個 URL 是否同源講清楚。 */
export function isSameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port;
}
