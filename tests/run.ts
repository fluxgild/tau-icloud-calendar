/**
 * 測試集中在「安靜地出錯」的地方：
 *  - 時區換算錯了，日程會偏移幾小時，但畫面看起來完全正常；
 *  - hash 判斷錯了，會每輪重推或是不推；
 *  - XML 解析錯了，日曆清單會是空的但不是報錯。
 * 跑法：node tests/build-and-run.mjs（用 esbuild 打包成 cjs 再執行）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIcs, contentHash, escapeText, compactUtc, uidFor } from "../src/ical/build.js";
import { parseIcs, zonedToUtc, utcToLocalParts, zoneOffsetMs } from "../src/ical/normalize.js";
import {
  CalDavClient,
  CalDavError,
  CalDavAuthError,
  CalDavPreconditionError,
  colorToPalette,
} from "../src/caldav/client.js";
import {
  isAllowedHost,
  looksLikeICloudButUnsafe,
  resolveSafeUrl,
  normalizeHref,
} from "../src/caldav/url.js";
import { maskAppleId, maskHref, redactSecrets } from "../src/backend/redact.js";
import { sanitizeConfig, accountIdOf, Store, StoreCorruptError } from "../src/backend/store.js";
import {
  localToNormalized,
  localToNormalizedNoNotes,
  eventHash,
  linkKey,
  localTimeRange,
  remoteToTauInput,
  isDoubleConverted,
  mayDelete,
} from "../src/client/sync.js";
import type { SyncGate } from "../src/client/sync.js";
import { shouldSync, MIN_GAP } from "../src/client/autoSync.js";
import { message } from "../src/client/text.js";
import { DEFAULT_CONFIG } from "../src/types.js";
import type { LocalEvent, NormalizedEvent, SyncConfig } from "../src/types.js";

let passed = 0;
const failures: string[] = [];

function test(name: string, run: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(run)
    .then(() => {
      passed += 1;
      console.log(`  ✓ ${name}`);
    })
    .catch(error => {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      console.log(`  ✗ ${name}`);
      console.log(`    ${error instanceof Error ? error.message : String(error)}`);
    });
}

const vcalendar = (body: string) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", body, "END:VCALENDAR"].join("\r\n");

function vevent(lines: string[]): string {
  return vcalendar(["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n"));
}

const base = { description: "", location: "", startDate: "", endDate: "", alarms: [] as number[] };

async function main(): Promise<void> {
  console.log("時區換算");

  await test("Asia/Taipei 沒有夏令時：10:00 就是 02:00Z", () => {
    assert.equal(zonedToUtc(2026, 7, 15, 10, 0, 0, "Asia/Taipei"), Date.parse("2026-07-15T02:00:00Z"));
  });

  await test("America/New_York 夏季比 UTC 慢 4 小時", () => {
    assert.equal(zoneOffsetMs(Date.parse("2026-07-15T12:00:00Z"), "America/New_York"), -4 * 3600000);
  });

  await test("America/New_York 冬季比 UTC 慢 5 小時", () => {
    assert.equal(zoneOffsetMs(Date.parse("2026-01-15T12:00:00Z"), "America/New_York"), -5 * 3600000);
  });

  await test("夏令時切換當天兩側各自正確", () => {
    // 2026-03-08 02:00 美東進入夏令時。
    assert.equal(zonedToUtc(2026, 3, 8, 1, 30, 0, "America/New_York"), Date.parse("2026-03-08T06:30:00Z"));
    assert.equal(zonedToUtc(2026, 3, 8, 3, 30, 0, "America/New_York"), Date.parse("2026-03-08T07:30:00Z"));
  });

  await test("UTC 毫秒轉當地字串", () => {
    assert.equal(utcToLocalParts(Date.parse("2026-07-15T02:00:00Z"), "Asia/Taipei"), "2026-07-15T10:00:00");
  });

  console.log("ICS 解析");

  await test("帶 TZID 的日程換算成正確的絕對時刻", () => {
    const { events } = parseIcs(
      vevent([
        "UID:a1",
        "DTSTAMP:20260101T000000Z",
        "DTSTART;TZID=Asia/Taipei:20260715T100000",
        "DTEND;TZID=Asia/Taipei:20260715T110000",
        "SUMMARY:評審",
      ]),
      "UTC"
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].startUtcMs, Date.parse("2026-07-15T02:00:00Z"));
    assert.equal(events[0].endUtcMs, Date.parse("2026-07-15T03:00:00Z"));
    assert.equal(events[0].startTimeZone, "Asia/Taipei");
  });

  await test("Z 結尾的日程不受 fallback 時區影響", () => {
    const { events } = parseIcs(
      vevent(["UID:a2", "DTSTAMP:20260101T000000Z", "DTSTART:20260715T020000Z", "DTEND:20260715T030000Z", "SUMMARY:x"]),
      "America/New_York"
    );
    assert.equal(events[0].startUtcMs, Date.parse("2026-07-15T02:00:00Z"));
  });

  await test("浮動時間按 fallback 時區解讀", () => {
    const { events } = parseIcs(
      vevent(["UID:a3", "DTSTAMP:20260101T000000Z", "DTSTART:20260715T100000", "DTEND:20260715T110000", "SUMMARY:x"]),
      "Asia/Taipei"
    );
    assert.equal(events[0].startUtcMs, Date.parse("2026-07-15T02:00:00Z"));
  });

  await test("全天日程：end 不含當天", () => {
    const { events } = parseIcs(
      vevent([
        "UID:a4",
        "DTSTAMP:20260101T000000Z",
        "DTSTART;VALUE=DATE:20260715",
        "DTEND;VALUE=DATE:20260717",
        "SUMMARY:出差",
      ]),
      "Asia/Taipei"
    );
    assert.equal(events[0].allDay, true);
    assert.equal(events[0].startDate, "2026-07-15");
    assert.equal(events[0].endDate, "2026-07-17");
  });

  await test("沒有 DTEND 的定時日程補一小時", () => {
    const { events } = parseIcs(
      vevent(["UID:a5", "DTSTAMP:20260101T000000Z", "DTSTART:20260715T020000Z", "SUMMARY:x"]),
      "UTC"
    );
    assert.equal(events[0].endUtcMs - events[0].startUtcMs, 3600000);
  });

  await test("提醒轉成正的提前毫秒數", () => {
    const { events } = parseIcs(
      vevent([
        "UID:a6",
        "DTSTAMP:20260101T000000Z",
        "DTSTART:20260715T020000Z",
        "DTEND:20260715T030000Z",
        "SUMMARY:x",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT15M",
        "END:VALARM",
      ]),
      "UTC"
    );
    assert.deepEqual(events[0].alarms, [15 * 60000]);
  });

  await test("地點與備註分開讀出", () => {
    const { events } = parseIcs(
      vevent([
        "UID:a7",
        "DTSTAMP:20260101T000000Z",
        "DTSTART:20260715T020000Z",
        "DTEND:20260715T030000Z",
        "SUMMARY:x",
        "LOCATION:台北 101",
        "DESCRIPTION:記得帶簡報",
      ]),
      "UTC"
    );
    assert.equal(events[0].location, "台北 101");
    assert.equal(events[0].description, "記得帶簡報");
  });

  await test("重複日程會記進 problems", () => {
    const { events, problems } = parseIcs(
      vevent([
        "UID:a8",
        "DTSTAMP:20260101T000000Z",
        "DTSTART:20260715T020000Z",
        "DTEND:20260715T030000Z",
        "RRULE:FREQ=WEEKLY;COUNT=3",
        "SUMMARY:週會",
      ]),
      "UTC"
    );
    assert.equal(events.length, 1);
    assert.ok(problems.includes(message("parse.recurring", { summary: "週會" })));
  });

  await test("壞掉的 ICS 回傳問題而不是丟例外", () => {
    const result = parseIcs("這不是 ICS", "UTC");
    assert.equal(result.events.length, 0);
    assert.ok(result.problems.length > 0);
  });

  console.log("ICS 產生");

  await test("產生的 ICS 可以被自己讀回來", () => {
    const original: NormalizedEvent = {
      uid: "u1",
      recurrenceId: null,
      summary: "評審會議，第 3 組",
      description: "帶簡報",
      location: "台北",
      allDay: false,
      startUtcMs: Date.parse("2026-07-15T02:00:00Z"),
      endUtcMs: Date.parse("2026-07-15T03:00:00Z"),
      startDate: "2026-07-15",
      endDate: "2026-07-15",
      startTimeZone: "Asia/Taipei",
      endTimeZone: "Asia/Taipei",
      alarms: [15 * 60000],
    };
    const ics = buildIcs(original, { tauId: "42", uid: "u1" });
    const { events } = parseIcs(ics, "UTC");
    assert.equal(events.length, 1);
    assert.equal(events[0].uid, "u1");
    assert.equal(events[0].summary, original.summary);
    assert.equal(events[0].startUtcMs, original.startUtcMs);
    assert.equal(events[0].endUtcMs, original.endUtcMs);
    assert.deepEqual(events[0].alarms, original.alarms);
    // 地點會被併進 DESCRIPTION，讀回來時在備註裡。
    assert.ok(events[0].description.includes("台北"));
    assert.ok(events[0].description.includes("帶簡報"));
  });

  await test("全天日程往返不失真", () => {
    const original: NormalizedEvent = {
      uid: "u2",
      recurrenceId: null,
      summary: "出差",
      description: "",
      location: "",
      allDay: true,
      startUtcMs: Date.parse("2026-07-15T00:00:00Z"),
      endUtcMs: Date.parse("2026-07-17T00:00:00Z"),
      startDate: "2026-07-15",
      endDate: "2026-07-17",
      alarms: [],
    };
    const ics = buildIcs(original, { uid: "u2" });
    const { events } = parseIcs(ics, "UTC");
    assert.equal(events[0].allDay, true);
    assert.equal(events[0].startDate, "2026-07-15");
    assert.equal(events[0].endDate, "2026-07-17");
  });

  await test("中文長標題會折行且讀得回來", () => {
    const long = "這是一個非常長的標題".repeat(8);
    const ics = buildIcs({ ...base, uid: "u3", recurrenceId: null, summary: long, allDay: false, startUtcMs: Date.parse("2026-07-15T02:00:00Z"), endUtcMs: Date.parse("2026-07-15T03:00:00Z"), startDate: "2026-07-15", endDate: "2026-07-15" }, { uid: "u3" });
    // RFC 5545 折行上限是 75 octet，允許續行；檢查沒有超長行即可。
    for (const line of ics.split("\r\n")) {
      assert.ok(Buffer.byteLength(line, "utf8") <= 76 || line.length === 0, `行太長：${line.slice(0, 20)}`);
    }
    assert.equal(parseIcs(ics, "UTC").events[0].summary, long);
  });

  await test("特殊字元會被轉義", () => {
    assert.equal(escapeText("a,b;c\nd"), "a\\,b\\;c\\nd");
  });

  await test("uidFor 對同一個 Tau id 是穩定的", () => {
    assert.equal(uidFor("42"), uidFor("42"));
    assert.notEqual(uidFor("42"), uidFor("43"));
  });

  await test("compactUtc 產生合法的 UTC 時間", () => {
    assert.equal(compactUtc(Date.parse("2026-07-15T02:03:04Z")), "20260715T020304Z");
  });

  console.log("變更偵測");

  await test("同一時刻用不同時區名稱表示時 hash 相同", () => {
    const local: LocalEvent = {
      tauId: "1",
      revision: "r1",
      calendarId: "c1",
      title: "會議",
      start: "2026-07-15T10:00:00+08:00",
      end: "2026-07-15T11:00:00+08:00",
      allDay: false,
      startTimeZone: "Asia/Taipei",
      endTimeZone: "Asia/Taipei",
      reminders: [],
      notesRef: null,
      notesMarkdown: "",
    };
    const remote: NormalizedEvent = {
      uid: "abc@x",
      recurrenceId: null,
      summary: "會議",
      description: "",
      location: "",
      allDay: false,
      startUtcMs: Date.parse("2026-07-15T02:00:00Z"),
      endUtcMs: Date.parse("2026-07-15T03:00:00Z"),
      startDate: "2026-07-15",
      endDate: "2026-07-15",
      startTimeZone: "UTC",
      endTimeZone: "UTC",
      alarms: [],
    };
    assert.equal(eventHash(localToNormalized(local)), eventHash(remote));
  });

  await test("時間真的改了時 hash 不同", () => {
    const local: LocalEvent = {
      tauId: "1",
      revision: "r1",
      calendarId: "c1",
      title: "會議",
      start: "2026-07-15T10:00:00+08:00",
      end: "2026-07-15T11:00:00+08:00",
      allDay: false,
      reminders: [],
      notesRef: null,
      notesMarkdown: "",
    };
    const moved: LocalEvent = { ...local, start: "2026-07-15T11:00:00+08:00", end: "2026-07-15T12:00:00+08:00" };
    assert.notEqual(eventHash(localToNormalized(local)), eventHash(localToNormalized(moved)));
  });

  await test("標題改了時 hash 不同", () => {
    const local: LocalEvent = {
      tauId: "1",
      revision: "r1",
      calendarId: "c1",
      title: "A",
      start: "2026-07-15T10:00:00+08:00",
      end: "2026-07-15T11:00:00+08:00",
      allDay: false,
      reminders: [],
      notesRef: null,
      notesMarkdown: "",
    };
    assert.notEqual(eventHash(localToNormalized(local)), eventHash(localToNormalized({ ...local, title: "B" })));
  });

  await test("全天日程的 hash 不受時區影響", () => {
    const local: LocalEvent = {
      tauId: "1",
      revision: "r1",
      calendarId: "c1",
      title: "連假",
      start: "2026-07-15",
      end: "2026-07-17",
      allDay: true,
      reminders: [],
      notesRef: null,
      notesMarkdown: "",
    };
    const normalized = localToNormalized(local);
    assert.equal(normalized.startDate, "2026-07-15");
    assert.equal(normalized.startTimeZone, undefined);
    assert.equal(contentHash({ ...normalized }), eventHash(normalized));
  });

  await test("對照表鍵會區分重複實例", () => {
    assert.notEqual(linkKey("/a/", "u1", null), linkKey("/a/", "u1", "20260715T020000Z"));
    assert.equal(linkKey("/a/", "u1", null), linkKey("/a/", "u1", null));
  });

  await test("重複實例的 requestId 不會撞在一起", () => {
    // 同一個 .ics 裡的兩個展開實例共用 href，但 requestId 必須不同，
    // 否則宿主會當成「同一 requestId 換參數」而拒絕第二筆。
    const first = `icloud-import:${linkKey("/1000000001/calendars/work/", "SERIES", "20261027T030000Z")}`;
    const second = `icloud-import:${linkKey("/1000000001/calendars/work/", "SERIES", "20271027T030000Z")}`;
    assert.notEqual(first, second);
  });

  await test("匯入 Tau 的起訖是真正的 UTC 時刻，不是把當地時間補 Z", () => {
    // iCloud：2026-11-28 22:45 上海（= 14:45Z）。舊版會送成 2026-11-28T22:45:00Z，
    // Tau 再按 Asia/Shanghai 顯示就變成隔天 06:45，正是使用者看到的錯。
    const event: NormalizedEvent = {
      uid: "u1",
      recurrenceId: null,
      summary: "示例日程甲",
      description: "",
      location: "",
      allDay: false,
      startUtcMs: Date.parse("2026-11-28T14:45:00Z"),
      endUtcMs: Date.parse("2026-11-28T15:45:00Z"),
      startDate: "2026-11-28",
      endDate: "2026-11-28",
      startTimeZone: "Asia/Shanghai",
      endTimeZone: "Asia/Shanghai",
      alarms: [],
    };
    const input = remoteToTauInput(event, "1");
    assert.equal(input.start, "2026-11-28T14:45:00.000Z");
    assert.equal(input.end, "2026-11-28T15:45:00.000Z");
    assert.equal(input.startTimeZone, "Asia/Shanghai");
    assert.equal(input.calendarId, "1");
  });

  await test("跨日界的澳門時區也不會飄到隔天", () => {
    const event: NormalizedEvent = {
      uid: "u2",
      recurrenceId: null,
      summary: "示例日程乙",
      description: "",
      location: "",
      allDay: false,
      startUtcMs: Date.parse("2026-11-03T03:30:00Z"),
      endUtcMs: Date.parse("2026-11-03T04:00:00Z"),
      startDate: "2026-11-03",
      endDate: "2026-11-03",
      startTimeZone: "Asia/Macau",
      endTimeZone: "Asia/Macau",
      alarms: [],
    };
    const input = remoteToTauInput(event, "1");
    assert.equal(input.start, "2026-11-03T03:30:00.000Z");
    assert.equal(input.startTimeZone, "Asia/Macau");
  });

  await test("認得出舊版留下的時間偏移", () => {
    const remote: NormalizedEvent = {
      uid: "u1",
      recurrenceId: null,
      summary: "示例日程甲",
      description: "",
      location: "",
      allDay: false,
      startUtcMs: Date.parse("2026-11-28T14:45:00Z"),
      endUtcMs: Date.parse("2026-11-28T15:45:00Z"),
      startDate: "2026-11-28",
      endDate: "2026-11-28",
      startTimeZone: "Asia/Shanghai",
      endTimeZone: "Asia/Shanghai",
      alarms: [],
    };
    const broken: LocalEvent = {
      tauId: "101",
      revision: "r",
      calendarId: "1",
      title: "示例日程甲",
      // 舊版寫進去的樣子：當地牆上時間（22:45）被當成 UTC 存成 22:45Z。
      start: "2026-11-28T22:45:00.000Z",
      end: "2026-11-28T23:45:00.000Z",
      allDay: false,
      startTimeZone: "Asia/Shanghai",
      endTimeZone: "Asia/Shanghai",
      reminders: [],
      notesRef: null,
      notesMarkdown: "",
    };
    assert.equal(isDoubleConverted(broken, remote), true);
    assert.equal(isDoubleConverted({ ...broken, start: "2026-11-28T14:45:00.000Z" }, remote), false);
  });


  await test("全天日程的起訖日期不含 end", () => {
    const range = localTimeRange({ start: "2026-07-15", end: "2026-07-17", allDay: true });
    assert.equal(range.startDate, "2026-07-15");
    assert.equal(range.endDate, "2026-07-17");
  });

  console.log("CalDAV");

  await test("顏色會映射到 Tau 色板", () => {
    assert.equal(colorToPalette("#FF3B30FF"), "red");
    assert.equal(colorToPalette("#007AFFFF"), "blue");
    assert.equal(colorToPalette("#808080FF"), "charcoal");
    assert.equal(colorToPalette(null), null);
    assert.equal(colorToPalette("壞掉的值"), null);
  });

  await test("三層 PROPFIND 可以列出日曆", async () => {
    const responses: Record<string, string> = {
      "https://caldav.icloud.com/": vcalendarMultistatus(principalXml("/123/principal/")),
      "https://caldav.icloud.com/123/principal/": vcalendarMultistatus(homeXml("/123/calendars/")),
      "https://caldav.icloud.com/123/calendars/": vcalendarMultistatus(
        calendarXml("/123/calendars/work/", "工作", "#FF3B30FF", true) +
          calendarXml("/123/calendars/example/", "示例日曆", "#007AFFFF", true)
      ),
    };
    const requested: string[] = [];
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async (url, init) => {
      requested.push(`${init?.method ?? "GET"} ${url}`);
      const body = responses[url];
      if (!body) return new Response("", { status: 404 });
      return new Response(body, { status: 207 });
    });
    const calendars = await client.listCalendars();
    assert.equal(requested.length, 3);
    assert.deepEqual(
      calendars.map(item => item.name),
      ["工作", "示例日曆"]
    );
    assert.equal(calendars[0].href, "/123/calendars/work/");
    assert.equal(calendars[0].readonly, false);
  });

  await test("401 會變成 CalDavAuthError", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "wrong" }, async () =>
      new Response("", { status: 401 })
    );
    await assert.rejects(() => client.listCalendars(), (error: unknown) => error instanceof CalDavAuthError);
  });

  await test("REPORT 可以讀出日程並帶上 ETag", async () => {
    const body = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:response>
    <D:href>/123/calendars/work/event1.ics</D:href>
    <D:propstat>
      <D:prop>
        <D:getetag>"abc123"</D:getetag>
        <C:calendar-data>${escapeXml(vevent(["UID:e1", "DTSTAMP:20260101T000000Z", "DTSTART:20260715T020000Z", "DTEND:20260715T030000Z", "SUMMARY:早餐會"]))}</C:calendar-data>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () => new Response(body, { status: 207 }));
    const result = await client.queryEvents("/123/calendars/work/", 0, Date.now(), "UTC");
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].summary, "早餐會");
    assert.equal(result.events[0].etag, '"abc123"');
    assert.equal(result.events[0].href, "/123/calendars/work/event1.ics");
  });

  await test("PUT 帶 If-Match，412 給出可讀訊息", async () => {
    let captured: RequestInit | undefined;
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async (_url, init) => {
      captured = init;
      return new Response("", { status: 412 });
    });
    await assert.rejects(
      () => client.putEvent("/123/calendars/work/e1.ics", "BEGIN:VCALENDAR...", '"etag1"'),
      (error: Error) => error.message === message("caldav.etagConflict")
    );
    const headers = new Headers(captured?.headers);
    assert.equal(headers.get("If-Match"), '"etag1"');
    assert.equal(captured?.method, "PUT");
  });

  await test("DELETE 遇到 404 視為成功", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () => new Response("", { status: 404 }));
    await client.deleteEvent("/123/calendars/work/gone.ics", null);
  });

  console.log("自動同步");

  const autoConfig = (patch: Partial<SyncConfig> = {}): SyncConfig => ({ ...DEFAULT_CONFIG, ...patch });
  const T0 = Date.parse("2026-11-29T12:00:00Z");

  await test("intervalMinutes 是 0 時定時同步不跑", () => {
    assert.equal(
      shouldSync({ reason: "interval", config: autoConfig({ intervalMinutes: 0 }), lastAttempt: 0, now: T0 }),
      false
    );
  });

  await test("定時同步要等滿設定的間隔", () => {
    const config = autoConfig({ intervalMinutes: 15 });
    assert.equal(shouldSync({ reason: "interval", config, lastAttempt: T0, now: T0 + 14 * 60000 }), false);
    assert.equal(shouldSync({ reason: "interval", config, lastAttempt: T0, now: T0 + 15 * 60000 }), true);
  });

  await test("關掉「回到 Tau 時同步」後，前景與剛啟動都不跑", () => {
    const config = autoConfig({ syncOnForeground: false });
    assert.equal(shouldSync({ reason: "foreground", config, lastAttempt: 0, now: T0 }), false);
    assert.equal(shouldSync({ reason: "startup", config, lastAttempt: 0, now: T0 }), false);
  });

  await test("前景同步會被兩分鐘節流擋住，剛啟動不會", () => {
    const config = autoConfig();
    assert.equal(shouldSync({ reason: "foreground", config, lastAttempt: T0, now: T0 + 60000 }), false);
    assert.equal(
      shouldSync({ reason: "foreground", config, lastAttempt: T0, now: T0 + MIN_GAP.foreground }),
      true
    );
    assert.equal(shouldSync({ reason: "startup", config, lastAttempt: T0, now: T0 + 1000 }), true);
  });

  await test("關掉「改動後自動推上去」後，本地變更不觸發", () => {
    const config = autoConfig({ syncOnLocalChange: false });
    assert.equal(shouldSync({ reason: "local-change", config, lastAttempt: 0, now: T0 }), false);
  });

  await test("本地變更要等二十秒才跑，避免連續編輯時一直同步", () => {
    const config = autoConfig();
    assert.equal(shouldSync({ reason: "local-change", config, lastAttempt: T0, now: T0 + 10000 }), false);
    assert.equal(
      shouldSync({ reason: "local-change", config, lastAttempt: T0, now: T0 + MIN_GAP["local-change"] }),
      true
    );
  });

  console.log("讀取不完整時不做破壞性操作");

  await test("401 的日曆不算「空的」，這一輪什麼都不能刪", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () =>
      new Response("", { status: 401 })
    );
    const result = await client.readCalendar("/1000000001/calendars/work/", 0, Date.now(), "UTC");
    assert.equal(result.complete, false);
    assert.equal(result.failure, message("caldav.auth"));
    assert.deepEqual(result.events, []);
  });

  await test("403 與 429 同樣不算刪除", async () => {
    for (const status of [403, 429]) {
      const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () =>
        new Response("", { status })
      );
      const result = await client.readCalendar("/1000000001/calendars/work/", 0, Date.now(), "UTC");
      assert.equal(result.complete, false, `status ${status}`);
      assert.ok(result.failure, `status ${status} 要有一句人話`);
    }
  });

  await test("5xx 與逾時不算刪除", async () => {
    const server = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () =>
      new Response("", { status: 503 })
    );
    assert.equal((await server.readCalendar("/1000000001/calendars/work/", 0, 1, "UTC")).complete, false);

    const timeout = new CalDavClient(
      { appleId: "a@b.c", password: "pw" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      { timeoutMs: 5 }
    );
    const result = await timeout.readCalendar("/1000000001/calendars/work/", 0, 1, "UTC");
    assert.equal(result.complete, false);
    assert.equal(result.failure, message("caldav.timeout"));
  });

  await test("網路錯誤不算刪除", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () => {
      throw new Error("fetch failed: ENOTFOUND");
    });
    const result = await client.readCalendar("/1000000001/calendars/work/", 0, 1, "UTC");
    assert.equal(result.complete, false);
    assert.equal(result.failure, message("caldav.networkFailed"));
  });

  await test("XML 壞掉不算刪除", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () =>
      new Response("<html><body>登入</body></html>", { status: 207 })
    );
    const result = await client.readCalendar("/1000000001/calendars/work/", 0, 1, "UTC");
    assert.equal(result.complete, false);
    assert.ok(result.failure);
  });

  await test("整批 ICS 都解析不了也不算「這本日曆空了」", async () => {
    const body = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:response><D:href>/1000000001/calendars/work/bad.ics</D:href>
    <D:propstat><D:prop><C:calendar-data>BEGIN:VCALENDAR
THIS IS NOT A CALENDAR
END:VCALENDAR</C:calendar-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
</D:multistatus>`;
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () => new Response(body, { status: 207 }));
    const result = await client.readCalendar("/1000000001/calendars/work/", 0, 1, "UTC");
    assert.equal(result.complete, false);
  });

  await test("空日曆是合法結果，跟讀取失敗分得開", async () => {
    const body = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"></D:multistatus>';
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () => new Response(body, { status: 207 }));
    const result = await client.readCalendar("/1000000001/calendars/work/", 0, 1, "UTC");
    assert.equal(result.complete, true);
    assert.equal(result.failure, null);
    assert.deepEqual(result.events, []);
  });

  await test("真的沒有備註時 hash 仍然穩定，讀不到備註時另有一套基準", () => {
    const local: LocalEvent = {
      tauId: "1",
      revision: "r",
      calendarId: "1",
      title: "示例日程丙",
      start: "2026-07-15T02:00:00.000Z",
      end: "2026-07-15T03:00:00.000Z",
      allDay: false,
      startTimeZone: "Asia/Taipei",
      endTimeZone: "Asia/Taipei",
      reminders: [],
      notesRef: null,
      notesMarkdown: "",
      notesOk: true,
    };
    const empty = eventHash(localToNormalized(local));
    const blanked = eventHash(localToNormalizedNoNotes(local));
    // 備註本來就是空的：兩份基準一致，才不會因為「有沒有讀到」而每輪重推。
    assert.equal(empty, blanked);

    const withNotes = { ...local, notesMarkdown: "記得帶傘", notesOk: false };
    assert.notEqual(
      eventHash(localToNormalized(withNotes)),
      eventHash(localToNormalizedNoNotes(withNotes))
    );
  });

  console.log("刪除保護");

  const guardConfig = (patch: Partial<SyncConfig> = {}): SyncConfig => ({
    ...DEFAULT_CONFIG,
    propagateDeletes: true,
    ...patch,
  });
  const gateOf = (linkCount: number, planned = 0): SyncGate => ({
    remoteTrusted: true,
    localTrusted: true,
    deletesPlanned: planned,
    linkCount,
  });

  await test("一次刪太多會被擋下來", () => {
    const config = guardConfig({ deleteGuard: { maxDeletesPerRun: 3, maxDeleteRatio: 1 } });
    assert.equal(mayDelete(gateOf(100, 2), config, false), true);
    assert.equal(mayDelete(gateOf(100, 3), config, false), false);
  });

  await test("刪除比例超過門檻一律擋，手動同步也擋", () => {
    const config = guardConfig({ deleteGuard: { maxDeletesPerRun: 1000, maxDeleteRatio: 0.3 } });
    // 10 條的 30% = 3 條。
    assert.equal(mayDelete(gateOf(10, 2), config, true), true);
    assert.equal(mayDelete(gateOf(10, 3), config, true), false);
  });

  await test("對照表很少時至少允許刪一條", () => {
    const config = guardConfig({ deleteGuard: { maxDeletesPerRun: 20, maxDeleteRatio: 0.3 } });
    assert.equal(mayDelete(gateOf(1, 0), config, false), true);
    assert.equal(mayDelete(gateOf(1, 1), config, false), false);
  });

  await test("新使用者預設不會把刪除推回 iCloud", () => {
    assert.equal(DEFAULT_CONFIG.propagateDeletes, false);
  });

  console.log("位址白名單");

  await test("只放行 Apple 的 CalDAV 主機", () => {
    assert.equal(isAllowedHost("caldav.icloud.com"), true);
    assert.equal(isAllowedHost("p01-caldav.icloud.com"), true);
    assert.equal(isAllowedHost("p123-caldav.icloud.com.cn"), true);
    assert.equal(isAllowedHost("evil.com"), false);
    assert.equal(isAllowedHost("caldav.icloud.com.evil.net"), false);
    assert.equal(isAllowedHost("evil-caldav.icloud.com"), false);
    assert.equal(isAllowedHost("localhost"), false);
    assert.equal(isAllowedHost("127.0.0.1"), false);
    assert.equal(looksLikeICloudButUnsafe("caldav.icloud.com.evil.net"), true);
  });

  await test("http、userinfo、怪 port、IP 一律拒絕", () => {
    for (const bad of [
      "http://caldav.icloud.com/",
      "https://user:pw@caldav.icloud.com/",
      "https://caldav.icloud.com:8443/",
      "https://127.0.0.1/",
      "https://localhost/",
      "https://evil.example/",
      "//evil.example/x",
    ]) {
      assert.throws(() => resolveSafeUrl(bad), (error: unknown) => error instanceof CalDavError, bad);
    }
  });

  await test("合法的相對路徑沿用同一台主機", () => {
    const url = resolveSafeUrl("/1000000001/calendars/work/", "https://caldav.icloud.com/");
    assert.equal(url.origin, "https://caldav.icloud.com");
    assert.equal(url.pathname, "/1000000001/calendars/work/");
  });

  await test("href 不會被 decode 成另一條路徑", () => {
    assert.equal(normalizeHref("/1000000001/calendars/a%2Fb/"), "/1000000001/calendars/a%2Fb/");
  });

  await test("重新導向到外站會被擋下，Authorization 不會跟著走", async () => {
    const seen: string[] = [];
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async url => {
      seen.push(String(url));
      return new Response("", { status: 302, headers: { location: "https://evil.example/steal" } });
    });
    await assert.rejects(
      () => client.listCalendars(),
      (error: unknown) => error instanceof CalDavError && error.code === "unsafe-url"
    );
    // 只有第一跳被送出，外站那一步根本沒發出去。
    assert.deepEqual(seen, ["https://caldav.icloud.com/"]);
  });

  await test("憑證只附在通過驗證的請求上", async () => {
    let auth: string | null = null;
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async (_url, init) => {
      auth = new Headers(init?.headers).get("Authorization");
      return new Response("", { status: 401 });
    });
    await assert.rejects(() => client.listCalendars());
    assert.ok(auth?.startsWith("Basic "));
  });

  console.log("ETag 與前置條件");

  await test("DELETE 遇到 412 不算成功，對照表要留著", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () =>
      new Response("", { status: 412 })
    );
    await assert.rejects(
      () => client.deleteEvent("/1000000001/calendars/work/e1.ics", '"old"'),
      (error: unknown) => error instanceof CalDavPreconditionError
    );
  });

  await test("新建時帶 If-None-Match，不帶 If-Match", async () => {
    let headers: Headers | null = null;
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async (_url, init) => {
      headers = new Headers(init?.headers);
      return new Response("", { status: 201, headers: { etag: '"new"' } });
    });
    const etag = await client.putEvent("/1000000001/calendars/work/e1.ics", "BEGIN:VCALENDAR\nEND:VCALENDAR", null, true);
    assert.equal(etag, '"new"');
    assert.equal(headers!.get("If-None-Match"), "*");
    assert.equal(headers!.get("If-Match"), null);
  });

  await test("PUT 被 412 拒絕時不會當成寫入成功", async () => {
    const client = new CalDavClient({ appleId: "a@b.c", password: "pw" }, async () =>
      new Response("", { status: 412 })
    );
    await assert.rejects(
      () => client.putEvent("/1000000001/calendars/work/e1.ics", "x", '"etag1"'),
      (error: unknown) => error instanceof CalDavPreconditionError
    );
  });

  console.log("敏感資料");

  await test("Apple ID 與 href 對外一律遮蔽", () => {
    assert.equal(maskAppleId("someone@example.com"), "s***@example.com");
    assert.equal(maskAppleId(""), "");
    assert.equal(maskHref("/1000000001/calendars/work/"), "…/work");
    assert.ok(!maskHref("/1000000001/calendars/work/").includes("1000000001"));
  });

  await test("例外訊息裡的密碼、Apple ID、DSID 會被換掉", () => {
    const text = redactSecrets(
      "connect failed for someone@example.com with App-Pass-Word-1234 at /1000000001/calendars/work/",
      { appleId: "someone@example.com", password: "App-Pass-Word-1234" }
    );
    assert.ok(!text.includes("App-Pass-Word-1234"));
    assert.ok(!text.includes("someone@example.com"));
    assert.ok(!text.includes("1000000001"));
  });

  console.log("儲存");

  const tempDir = mkdtempSync(join(tmpdir(), "tau-icloud-store-"));
  const storePath = join(tempDir, "icloud-calendar.json");

  await test("帳號識別碼不含 Apple ID 原文", () => {
    const id = accountIdOf("someone@example.com");
    assert.ok(id.startsWith("a"));
    assert.ok(!id.includes("max"));
    assert.equal(id, accountIdOf(" someone@example.com "));
  });

  await test("存檔權限是 0600", async () => {
    const store = new Store(tempDir);
    await store.write({ activeAccountId: "acc1" });
    const mode = statSync(storePath).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  await test("同時寫入不會互相蓋掉", async () => {
    // 併發寫入不同欄位：序列化之後每一筆都要落盤，不能只剩最後一筆。
    const dir = mkdtempSync(join(tmpdir(), "tau-icloud-race-"));
    const store = new Store(dir);
    await store.write({ accounts: {}, activeAccountId: "acc1" });
    await Promise.all(
      ["a", "b", "c", "d", "e", "f", "g", "h"].map(async (_name, index) => {
        await store.mutateAccount("acc1", account => {
          const links = { ...account.links };
          links[`k${index}`] = {
          key: `k${index}`,
          calendarHref: "/1000000001/calendars/work/",
          uid: `u${index}`,
          recurrenceId: null,
          tauId: String(index),
          href: `/1000000001/calendars/work/u${index}.ics`,
          etag: null,
          localHash: "l",
          remoteHash: "r",
          syncedAt: 0,
          remoteOnly: false,
          };
          return { ...account, links };
        });
      })
    );
    const reread = await new Store(dir).read();
    assert.equal(Object.keys(reread.accounts.acc1.links).length, 8);
    rmSync(dir, { recursive: true, force: true });
  });

  await test("損毀的檔案會被備份，而不是變成空資料", async () => {
    const brokenDir = mkdtempSync(join(tmpdir(), "tau-icloud-broken-"));
    writeFileSync(join(brokenDir, "icloud-calendar.json"), "{ this is not json", "utf8");
    const store = new Store(brokenDir);
    await assert.rejects(
      () => store.read(),
      (error: unknown) => error instanceof StoreCorruptError && existsSync(error.backupPath)
    );
  });

  await test("設定值壞掉時退回預設，而不是讓整輪同步炸掉", () => {
    const config = sanitizeConfig({ importDays: "abc", conflict: "weird", deleteGuard: { maxDeletesPerRun: -5 } });
    assert.equal(config.importDays, DEFAULT_CONFIG.importDays);
    assert.equal(config.conflict, DEFAULT_CONFIG.conflict);
    assert.ok(config.deleteGuard.maxDeletesPerRun >= 1);
  });

  await test("舊版明文密碼搬走後不會留在主檔", async () => {
    const legacyDir = mkdtempSync(join(tmpdir(), "tau-icloud-legacy-"));
    writeFileSync(
      join(legacyDir, "icloud-calendar.json"),
      JSON.stringify({ appleId: "someone@example.com", password: "App-Pass-Word-1234", links: {}, config: {} }),
      "utf8"
    );
    const store = new Store(legacyDir);
    await store.read();
    assert.equal(await store.readLegacyPassword(), "App-Pass-Word-1234");
    await store.scrubLegacyCredentials();
    assert.equal(await store.readLegacyPassword(), undefined);
    assert.ok(!readFileSync(join(legacyDir, "icloud-calendar.json"), "utf8").includes("App-Pass-Word-1234"));
  });

  await test("舊版遷移後，備份檔裡不能還留著明碼密碼", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-icloud-legacy2-"));
    writeFileSync(
      join(dir, "icloud-calendar.json"),
      JSON.stringify({
        appleId: "someone@example.com",
        password: "App-Pass-Word-1234",
        links: {},
        config: {},
      }),
      "utf8"
    );
    const store = new Store(dir);
    await store.read();
    // 主檔已換成 v2、不再含密碼。
    assert.ok(!readFileSync(join(dir, "icloud-calendar.json"), "utf8").includes("App-Pass-Word-1234"));
    // 搬走的備份檔也只能剩對照表，不能是第二個洩漏點。
    for (const name of readdirSync(dir)) {
      assert.ok(
        !readFileSync(join(dir, name), "utf8").includes("App-Pass-Word-1234"),
        `${name} 還留著密碼`
      );
    }
    rmSync(dir, { recursive: true, force: true });
  });

  rmSync(tempDir, { recursive: true, force: true });

  console.log("");
  if (failures.length) {
    console.log(`失敗 ${failures.length} 項 / 通過 ${passed} 項`);
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`全部通過（${passed} 項）`);
  }
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function vcalendarMultistatus(inner: string): string {
  return `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/" xmlns:IC="http://apple.com/ns/ical/">${inner}</D:multistatus>`;
}

function principalXml(href: string): string {
  return `<D:response><D:href>/</D:href><D:propstat><D:prop><D:current-user-principal><D:href>${href}</D:href></D:current-user-principal></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function homeXml(href: string): string {
  return `<D:response><D:href>/123/principal/</D:href><D:propstat><D:prop><C:calendar-home-set><D:href>${href}</D:href></C:calendar-home-set></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function calendarXml(href: string, name: string, color: string, writable: boolean): string {
  const privilege = writable
    ? "<D:privilege><D:write/></D:privilege><D:privilege><D:read/></D:privilege>"
    : "<D:privilege><D:read/></D:privilege>";
  return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>
    <D:displayname>${name}</D:displayname>
    <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
    <IC:calendar-color>${color}</IC:calendar-color>
    <D:current-user-privilege-set>${privilege}</D:current-user-privilege-set>
  </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
