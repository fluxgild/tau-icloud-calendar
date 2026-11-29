/**
 * 正規化日程 → ICS。
 *
 * 三個刻意的取捨：
 *  1. **定時日程一律寫 UTC（`...Z`）**。寫 `TZID=Asia/Taipei` 需要同時附 VTIMEZONE，
 *     否則部分客戶端會當成浮動時間（ICS 規定 TZID 要指向同一物件裡的 VTIMEZONE）。
 *     UTC 沒有這個歧義，絕對時刻在任何裝置都正確；Tau 要顯示哪個時區由 Tau 自己記，
 *     所以我們另外寫一個 `X-TAU-TZID` 讓匯入時可以還原顯示時區。
 *  2. **地點與與會者併進 DESCRIPTION**。Tau 的日程沒有 LOCATION/ATTENDEE 欄位，
 *     寫成 ICS 的 LOCATION 會在下次讀回來時被丟掉，使用者會覺得資料自己不見了。
 *  3. **重複規則不寫 RRULE**。Tau 表達不了，寧可寫成單筆，也不要讓對端展開出一堆
 *     對不回來的實例。
 */
import ICAL from "ical.js";
import type { NormalizedEvent } from "../types.js";
import { message } from "../client/text.js";
import { utcToLocalParts } from "./normalize.js";

const PRODID = "-//Tau iCloud Calendar//ZH-TW//EN";

export interface BuildOptions {
  /** 來自 Tau 的日程 id，寫進 X-TAU-ID。 */
  tauId?: string;
  /** 保留原本的 UID（更新時用），沒有就新產生。 */
  uid?: string;
}

/** ICS 文字轉義：反斜線、換行、分號、逗號。 */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

/** `YYYY-MM-DD` 加一天。 */
export function addDay(dateKey: string): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/** `YYYY-MM-DD` → `YYYYMMDD`。 */
export function compactDate(dateKey: string): string {
  return dateKey.replace(/-/g, "");
}

/** UTC 毫秒 → `YYYYMMDDTHHmmssZ`。 */
export function compactUtc(utcMs: number): string {
  const date = new Date(utcMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** 穩定的 UID：同一個 Tau 日程永遠得到同一個，重複寫入不會產生孤兒。 */
export function uidFor(tauId: string): string {
  return `${tauId}@tau-icloud-calendar`;
}

/** 把相對秒數寫成 ICS 的負 DURATION（例如 -PT15M）。 */
function triggerDuration(seconds: number): string {
  const weeks = Math.floor(seconds / 604800);
  const days = Math.floor((seconds % 604800) / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (weeks) return `-P${weeks}W`;
  const time = `${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}`;
  return `-P${days ? `${days}D` : ""}${time ? `T${time}` : "T0M"}`;
}

/**
 * 產生一份只含一個 VEVENT 的 VCALENDAR。
 *
 * 折行交給 ical.js 的 stringify：RFC 5545 規定 75 octet 折行，中文標題很容易超過，
 * 自己折容易在多位元組字元中間切斷。
 */
export function buildIcs(event: NormalizedEvent, options: BuildOptions = {}): string {
  const uid =
    options.uid ??
    (options.tauId ? uidFor(options.tauId) : `${Date.now()}-${Math.random().toString(36).slice(2)}@tau-icloud-calendar`);
  const now = compactUtc(Date.now());

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${now}`,
    `LAST-MODIFIED:${now}`,
  ];

  if (event.allDay) {
    // Tau 的 end 不含當天；ICS 的 DTEND 也不含，語意一致，不必加減一天。
    lines.push(`DTSTART;VALUE=DATE:${compactDate(event.startDate)}`);
    lines.push(`DTEND;VALUE=DATE:${compactDate(event.endDate || addDay(event.startDate))}`);
  } else {
    lines.push(`DTSTART:${compactUtc(event.startUtcMs)}`);
    lines.push(`DTEND:${compactUtc(event.endUtcMs)}`);
    if (event.startTimeZone) lines.push(`X-TAU-TZID:${escapeText(event.startTimeZone)}`);
  }

  lines.push(`SUMMARY:${escapeText(event.summary || message("common.untitled"))}`);

  const descriptionParts: string[] = [];
  if (event.location) descriptionParts.push(message("ics.locationPrefix", { location: event.location }));
  if (event.description) descriptionParts.push(event.description);
  if (descriptionParts.length) lines.push(`DESCRIPTION:${escapeText(descriptionParts.join("\n"))}`);

  for (const alarm of event.alarms) {
    const seconds = Math.round(alarm / 1000);
    if (seconds <= 0) continue;
    lines.push(
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeText(event.summary || message("ics.alarmSummary"))}`,
      `TRIGGER:${triggerDuration(seconds)}`,
      "END:VALARM"
    );
  }

  if (options.tauId) lines.push(`X-TAU-ID:${escapeText(options.tauId)}`);
  lines.push("END:VEVENT", "END:VCALENDAR");

  // 交給 ical.js 折行；它會處理 75 octet 與續行空白。
  const component = new ICAL.Component(ICAL.parse(lines.join("\r\n")));
  const text = ICAL.stringify(component.jCal);
  return text.endsWith("\r\n") ? text : `${text}\r\n`;
}

/** 內容 hash：用來判斷「遠端有沒有變」，不含會每次重算的 DTSTAMP。 */
export function contentHash(event: NormalizedEvent): string {
  const payload = [
    event.uid,
    event.recurrenceId ?? "",
    event.allDay ? "1" : "0",
    event.startUtcMs,
    event.endUtcMs,
    event.startDate,
    event.endDate,
    event.startTimeZone ?? "",
    event.summary,
    event.description,
    event.location,
    event.alarms.join(","),
  ].join("\u0001");
  return simpleHash(payload);
}

/** FNV-1a 32 位元，足夠做變更偵測（不是密碼用途）。 */
export function simpleHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 把 UTC 毫秒轉成顯示用的 `YYYY-MM-DD HH:mm`（指定時區）。 */
export function displayTime(utcMs: number, timeZone: string): string {
  return utcToLocalParts(utcMs, timeZone).slice(0, 16).replace("T", " ");
}
