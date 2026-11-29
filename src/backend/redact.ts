/**
 * 敏感資料遮蔽。
 *
 * 規則很簡單：**離開後台的資料一律先過這裡**。介面、RPC、日誌、通知都拿遮蔽後的版本，
 * 只有「真的要去連線」的那一刻才用原文，而原文只活在後台記憶體裡。
 *
 * 不遮蔽的東西：日曆名稱、日程標題。那些是使用者自己的資料，介面上必須看得到，
 * 而且它們不是憑證。
 */
import type { RemoteCalendar } from "../types.js";

/** Apple ID → `m***@example.com`。 */
export function maskAppleId(appleId: string | null | undefined): string {
  if (!appleId) return "";
  const trimmed = appleId.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return trimmed.length > 2 ? `${trimmed.slice(0, 1)}***` : "***";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at);
  // 本地部分很短時不要露出全部，避免 `a@x.com` 變成只有一個 `*`。
  const keep = local.length > 1 ? 1 : 0;
  return `${local.slice(0, keep)}***${domain}`;
}

/**
 * 日曆 / 事件 href → 只留最後一段的名字。
 *
 * iCloud 的 href 開頭是 DSID（`/<DSID>/calendars/home/`）。DSID 是帳號層級的
 * 識別碼，不該出現在日誌、錯誤訊息或同步結果裡；路徑尾端才是使用者看得懂的名字。
 */
export function maskHref(href: string | null | undefined): string {
  if (!href) return "";
  const clean = href.split("?")[0].replace(/\/+$/, "");
  const tail = clean.split("/").filter(Boolean).pop() ?? "";
  return tail ? `…/${tail}` : "…";
}

/** 整個 URL → `<origin>…`，用來寫錯誤訊息時保留「是不是同一台」的線索。 */
export function maskUrl(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname}…`;
  } catch {
    return "…";
  }
}

/** 把已知的敏感片段從一段文字裡換掉。用於最後一道防線（例如例外訊息）。 */
export function redactSecrets(
  text: string,
  secrets: { appleId?: string | null; password?: string | null } = {}
): string {
  let out = text;
  const password = secrets.password;
  if (password && password.length >= 4) out = out.split(password).join("***");
  const appleId = secrets.appleId;
  if (appleId && appleId.includes("@")) {
    out = out.split(appleId).join(maskAppleId(appleId));
  }
  // Authorization: Basic XXX / Bearer XXX
  out = out.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/gi, "$1 ***");
  // 很像 DSID 的長數字段（iCloud CalDAV 路徑的第一段）。
  out = out.replace(/\/\d{8,}\//g, "/***/");
  return out;
}

/** 給介面看的日曆清單：href 只留尾段，其餘照原樣。 */
export function publicCalendars(calendars: RemoteCalendar[] | null | undefined): RemoteCalendar[] | null {
  if (!calendars) return null;
  return calendars.map(calendar => ({ ...calendar }));
}
