/**
 * ICS ↔ 正規化日程。
 *
 * 為什麼要自己正規化而不是直接用 ical.js 的 Event.startDate：
 *  - ical.js 對 `DTSTART;TZID=Asia/Shanghai:...` 的處理取決於 TimezoneService 有沒有註冊
 *    那個時區，沒註冊就當 floating（實測 zone.tzid === 'floating'，toJSDate 直接用執行環境
 *    的時區），結果會安靜地偏掉整個時差；
 *  - Tau 需要的是「絕對時刻 + IANA 名稱」，所以這裡直接讀 Property 的 TZID 參數，
 *    再用 Intl 自己算偏移。不依賴執行環境時區、也不需要 VTIMEZONE。
 */
import ICAL from "ical.js";
import type { NormalizedEvent } from "../types.js";
import { message } from "../client/text.js";

export interface IcsParseResult {
  events: NormalizedEvent[];
  /** 解析時遇到的問題；不中斷整批，交給 UI 顯示。 */
  problems: string[];
}

/** 把 Date 在指定 IANA 時區的牆上時間轉成 UTC 毫秒。 */
export function zonedToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
): number {
  // 先假設是 UTC，再用「該時刻在目標時區實際顯示的牆上時間」來修正偏移。
  // 迴圈兩次是為了跨過夏令時邊界：第一次可能落在切換的另一側。
  let guess = Date.UTC(year, month - 1, day, hour, minute, second);
  for (let i = 0; i < 3; i += 1) {
    const offset = zoneOffsetMs(guess, timeZone);
    const next = Date.UTC(year, month - 1, day, hour, minute, second) - offset;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/** 某個 UTC 時刻在指定時區的偏移（毫秒，東正西負）。 */
export function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value ?? "0");
  // hour 在 hour12:false 下可能是 24（午夜），Date.UTC 會自動進位到隔天，剛好正確。
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - utcMs;
}

/** 把 UTC 毫秒格式化成指定時區的牆上時間字串（YYYY-MM-DDTHH:mm:ss）。 */
export function utcToLocalParts(utcMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}`;
}

/** YYYY-MM-DD + 時分秒 → UTC 毫秒，視為某時區的牆上時間。 */
function datePartsOf(dateKey: string): { year: number; month: number; day: number } {
  const [year, month, day] = dateKey.split("-").map(Number);
  return { year, month, day };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** UTC 毫秒轉 YYYY-MM-DD（按給定時區）。 */
export function utcToDateKey(utcMs: number, timeZone: string): string {
  return utcToLocalParts(utcMs, timeZone).slice(0, 10);
}

interface TimeInfo {
  utcMs: number;
  timeZone?: string;
  allDay: boolean;
  dateKey: string;
  /** 浮動時間（沒帶時區也沒帶 Z）：ICS 語意是「當地時間」，用裝置時區解讀。 */
  floating: boolean;
}

/**
 * 讀一個 DATE-TIME/DATE 屬性。
 *
 * 三種情況分開處理，這是整支解析器最容易出錯的地方：
 *  - `...Z`              → 絕對時刻，時區 UTC；
 *  - `;TZID=Asia/...`    → 絕對時刻，時區用 TZID，牆上時間自己換算；
 *  - 都沒有 / `VALUE=DATE` → 浮動或全天，按呼叫端給的 fallback 時區解讀。
 */
function readTime(property: ICAL.Property, fallbackTimeZone: string): TimeInfo {
  const value = property.getFirstValue() as ICAL.Time;
  const isDate = Boolean(value?.isDate);
  const tzid = property.getParameter("tzid") as string | undefined;
  const year = value.year;
  const month = value.month;
  const day = value.day;

  if (isDate) {
    const dateKey = `${year}-${pad(month)}-${pad(day)}`;
    const { year: y, month: m, day: d } = datePartsOf(dateKey);
    // 全天日程的毫秒只用來排序與比較，固定取該日 UTC 零點，避免受裝置時區影響。
    return { utcMs: Date.UTC(y, m - 1, d), timeZone: undefined, allDay: true, dateKey, floating: false };
  }

  const hour = value.hour;
  const minute = value.minute;
  const second = value.second;
  if (value.zone?.tzid === "UTC" || (!tzid && value.zone?.tzid === "UTC")) {
    return {
      utcMs: Date.UTC(year, month - 1, day, hour, minute, second),
      timeZone: "UTC",
      allDay: false,
      dateKey: `${year}-${pad(month)}-${pad(day)}`,
      floating: false,
    };
  }
  if (tzid) {
    return {
      utcMs: zonedToUtc(year, month, day, hour, minute, second, tzid),
      timeZone: tzid,
      allDay: false,
      dateKey: `${year}-${pad(month)}-${pad(day)}`,
      floating: false,
    };
  }
  // 浮動時間：ICS 規定按「檢視者當地時間」解讀，這裡固定用裝置時區。
  const zone = fallbackTimeZone;
  return {
    utcMs: zonedToUtc(year, month, day, hour, minute, second, zone),
    timeZone: zone,
    allDay: false,
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
    floating: true,
  };
}

/** 讀一筆 VEVENT。不含重複展開；重複日程交由呼叫端決定怎麼處理。 */
export function readVevent(vevent: ICAL.Component, fallbackTimeZone: string): {
  event: NormalizedEvent;
  recurring: boolean;
  hasAttendees: boolean;
} | null {
  const event = new ICAL.Event(vevent);
  const uid = (event.uid ?? "").trim();
  if (!uid) return null;

  const startProperty = vevent.getFirstProperty("dtstart");
  if (!startProperty) return null;
  const start = readTime(startProperty, fallbackTimeZone);

  let end: TimeInfo | null = null;
  const endProperty = vevent.getFirstProperty("dtend");
  if (endProperty) end = readTime(endProperty, fallbackTimeZone);
  else {
    const durationProperty = vevent.getFirstProperty("duration");
    if (durationProperty) {
      const seconds = (durationProperty.getFirstValue() as ICAL.Duration).toSeconds();
      end = start.allDay
        ? { ...start, utcMs: start.utcMs + seconds * 1000, dateKey: utcToDateKey(start.utcMs + seconds * 1000, "UTC") }
        : { ...start, utcMs: start.utcMs + seconds * 1000 };
    }
  }
  if (!end) {
    // 沒有結束時間：定時日程算一小時，全天算一天（RFC 5545 的預設）。
    end = start.allDay
      ? { ...start, utcMs: start.utcMs + 86400000, dateKey: utcToDateKey(start.utcMs + 86400000, "UTC") }
      : { ...start, utcMs: start.utcMs + 3600000 };
  }

  const alarms: number[] = [];
  for (const alarm of vevent.getAllSubcomponents("valarm")) {
    const trigger = alarm.getFirstProperty("trigger");
    if (!trigger) continue;
    const value = trigger.getFirstValue() as ICAL.Duration | ICAL.Time;
    if (typeof (value as ICAL.Duration).toSeconds === "function") {
      // 相對於開始時刻的偏移，負值＝提前。Tau 要的是「開始減提醒」的正值。
      alarms.push(-(value as ICAL.Duration).toSeconds() * 1000);
    }
  }

  const location = String(vevent.getFirstPropertyValue("location") ?? "").trim();
  const description = String(vevent.getFirstPropertyValue("description") ?? "").trim();
  const recurrenceIdProperty = vevent.getFirstProperty("recurrence-id");
  const recurrenceId = recurrenceIdProperty
    ? (recurrenceIdProperty.getFirstValue() as ICAL.Time).toICALString()
    : null;

  return {
    event: {
      uid,
      recurrenceId,
      summary: String(event.summary ?? "").trim() || message("common.untitled"),
      description,
      location,
      allDay: start.allDay,
      startUtcMs: start.utcMs,
      endUtcMs: Math.max(end.utcMs, start.allDay ? start.utcMs + 86400000 : start.utcMs + 60000),
      startDate: start.dateKey,
      endDate: end.allDay
        ? end.dateKey
        : utcToDateKey(end.utcMs, start.timeZone ?? fallbackTimeZone),
      startTimeZone: start.timeZone,
      endTimeZone: end.timeZone,
      alarms,
    },
    recurring: vevent.hasProperty("rrule"),
    hasAttendees: vevent.getAllProperties("attendee").length > 0,
  };
}

/** 解析一份完整的 VCALENDAR 文字。 */
export function parseIcs(text: string, fallbackTimeZone: string): IcsParseResult {
  const problems: string[] = [];
  const events: NormalizedEvent[] = [];
  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(text));
  } catch (error) {
    return {
      events: [],
      problems: [
        message("parse.failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      ],
    };
  }
  for (const vevent of root.getAllSubcomponents("vevent")) {
    try {
      const parsed = readVevent(vevent, fallbackTimeZone);
      if (!parsed) {
        problems.push(message("parse.missingUid"));
        continue;
      }
      if (parsed.recurring)
        problems.push(message("parse.recurring", { summary: parsed.event.summary }));
      if (parsed.hasAttendees)
        problems.push(message("parse.attendees", { summary: parsed.event.summary }));
      // 這筆含 Tau 表達不了、回寫就會遺失的欄位：標記起來，同步時只讀不回寫。
      events.push(
        parsed.recurring || parsed.hasAttendees ? { ...parsed.event, lossy: true } : parsed.event
      );
    } catch (error) {
      problems.push(
        message("parse.skippedEvent", {
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
  }
  return { events, problems };
}
