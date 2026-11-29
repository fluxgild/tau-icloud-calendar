/**
 * 雙向同步引擎。
 *
 * 判斷「哪一邊改了」用三方比對：對照表（EventLink）記著上次同步完成時兩邊各自的
 * 內容 hash，這次讀到的 hash 跟它比。
 *
 * 為什麼不比時間戳：iCloud 用伺服器時間、Tau 用本機時間，兩邊時鐘本來就不同步；
 * 使用者也可能離線改很久才同步。hash 只回答「有沒有變」，衝突再依設定處理，
 * 不會因為時鐘差幾秒就安靜地覆蓋掉使用者的修改。
 *
 * **v1.0.1 起最重要的一條規則**：只有「確定讀完整」的那一邊，才能拿來判定刪除。
 * 讀取失敗、逾時、被限流、XML 壞掉、部分 ICS 解析不了——這些都只會讓日程「不在
 * 這次的結果裡」，跟「真的被刪了」長得一模一樣。以前的版本把兩者混為一談，一次
 * 網路抖動就足以把整本日曆從 Tau 抹掉。現在每本日曆都要先拿到 `ok` 才准做破壞性
 * 操作，而且刪除本身還有上限與比例兩道閘門。
 *
 * 為什麼同步完要再讀一次：寫進 Tau 或 iCloud 的內容可能被對方正規化（全天日程的
 * end、時間格式），如果拿「我以為寫進去的內容」當基準，下一輪就會誤判成「本地變了」，
 * 於是每輪都重推一次。收尾時按實際存下來的樣子重算 hash，才是真的穩定；但回讀
 * 本身失敗時不會更新基準——寧可下一輪再比一次，也不要寫進一個錯的基準。
 */
import type { PluginContext } from "@tau/plugins";
import type {
  CalendarRead,
  EventLink,
  NormalizedEvent,
  RemoteCalendar,
  RemoteEvent,
  SyncConfig,
  SyncEntry,
  SyncReport,
} from "../types.js";
import { contentHash, displayTime, uidFor } from "../ical/build.js";
import { utcToLocalParts } from "../ical/normalize.js";
import { api, explain } from "./api.js";
import { message } from "./text.js";

/** 對照表的鍵：同一本日曆裡的同一個 UID（重複日程的實例再加 RECURRENCE-ID）。 */
export function linkKey(calendarHref: string, uid: string, recurrenceId: string | null): string {
  return `${calendarHref}|${uid}${recurrenceId ? `|${recurrenceId}` : ""}`;
}

/** Tau 的一條日程，維持讀進來的原樣。 */
export interface LocalEvent {
  tauId: string;
  revision: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  startTimeZone?: string;
  endTimeZone?: string;
  reminders: { offsetMs: number }[];
  notesRef: string | null;
  notesMarkdown: string;
  /**
   * 備註有沒有真的讀到。
   *
   * false 代表 content.read 失敗，`notesMarkdown` 只是空字串而不是「真的沒有備註」。
   * 這種資料不能拿來算 hash，否則「讀不到」會被當成「使用者清空了備註」，
   * 下一輪就把遠端的描述覆蓋掉。
   */
  notesOk: boolean;
}

/** Tau 日程的時間 → 毫秒與日期。全天日程的 end 不含當天，與 ICS 一致。 */
export function localTimeRange(
  local: Pick<LocalEvent, "start" | "end" | "allDay" | "startTimeZone" | "endTimeZone">
): {
  startUtcMs: number;
  endUtcMs: number;
  startDate: string;
  endDate: string;
} {
  if (local.allDay) {
    const startDate = local.start.slice(0, 10);
    const endDate = local.end.slice(0, 10);
    return {
      startUtcMs: Date.parse(`${startDate}T00:00:00Z`),
      endUtcMs: Date.parse(`${endDate}T00:00:00Z`),
      startDate,
      endDate,
    };
  }
  const startUtcMs = Date.parse(local.start);
  const endUtcMs = Date.parse(local.end);
  return {
    startUtcMs,
    endUtcMs,
    startDate: utcToLocalParts(startUtcMs, local.startTimeZone ?? "UTC").slice(0, 10),
    endDate: utcToLocalParts(endUtcMs, local.endTimeZone ?? local.startTimeZone ?? "UTC").slice(0, 10),
  };
}

/** Tau 日程 → 正規化形狀。uid 留空，hash 不看 uid（兩邊的 UID 制度不同）。 */
export function localToNormalized(local: LocalEvent): NormalizedEvent {
  const times = localTimeRange(local);
  return {
    uid: "",
    recurrenceId: null,
    summary: local.title,
    description: local.notesMarkdown.trim(),
    location: "",
    allDay: local.allDay,
    startUtcMs: times.startUtcMs,
    endUtcMs: times.endUtcMs,
    startDate: times.startDate,
    endDate: times.endDate,
    ...(local.allDay ? {} : { startTimeZone: local.startTimeZone, endTimeZone: local.endTimeZone }),
    alarms: local.reminders.map(reminder => reminder.offsetMs).filter(value => Number.isFinite(value)),
  };
}

/** 同一個日程但不含備註：備註讀取失敗時改比這一份。 */
export function localToNormalizedNoNotes(local: LocalEvent): NormalizedEvent {
  return { ...localToNormalized(local), description: "" };
}

/**
 * 兩邊共用的內容 hash。
 *
 * 刻意不含 uid、recurrenceId 與時區名稱：iCloud 可能回 `Z` 而 Tau 存 `Asia/Shanghai`，
 * 那表示同一個時刻，不該算成「改了」。時刻本身（毫秒）有比進去，所以真正的改動抓得到。
 */
export function eventHash(event: NormalizedEvent): string {
  return contentHash({ ...event, uid: "", recurrenceId: null, startTimeZone: undefined, endTimeZone: undefined });
}

/** 顯示用的時間字串。 */
export function whenOf(event: NormalizedEvent, zone: string): string {
  if (event.allDay) return message("allDay", { date: event.startDate });
  return displayTime(event.startUtcMs, event.startTimeZone ?? zone);
}

function displayLocal(local: LocalEvent, zone: string): string {
  return whenOf(localToNormalized(local), zone);
}

/** 遠端日程 → Tau 的 create/update 輸入。 */
export function remoteToTauInput(event: NormalizedEvent, calendarId: string) {
  const times = event.allDay
    ? { start: event.startDate, end: event.endDate }
    : {
        // 這裡必須是真正的 UTC 時刻（…Z），不能是「先換成當地牆上時間、再補 Z」。
        // 補 Z 等於把當地時間當成 UTC 再解一次，每筆都會多出一個時區偏移
        // （上海就多 8 小時），日曆上看起來就是時間錯了。
        // 時區另外用 startTimeZone/endTimeZone 傳，Tau 會自己按它顯示。
        start: new Date(event.startUtcMs).toISOString(),
        end: new Date(event.endUtcMs).toISOString(),
      };
  return {
    title: event.summary,
    start: times.start,
    end: times.end,
    allDay: event.allDay,
    calendarId,
    reminders: event.alarms.slice(0, 3).map(offsetMs => ({ offsetMs })),
    ...(event.allDay
      ? {}
      : {
          startTimeZone: event.startTimeZone ?? "UTC",
          endTimeZone: event.endTimeZone ?? event.startTimeZone ?? "UTC",
        }),
  };
}

/** 讀一本 Tau 日曆在時間範圍內的日程，含備註文字。 */
export async function readLocalEvents(
  context: PluginContext,
  calendarId: string,
  startDate: string,
  endDate: string,
  signal?: AbortSignal
): Promise<LocalEvent[]> {
  const events: LocalEvent[] = [];
  let cursor: string | undefined;
  do {
    // 「stored」檢視刻意不傳 start/end：宿主只要同時收到這兩個參數就會驗時間窗口，
    // 而且上限是 366 天（查詢窗口须在 0–366 天内）。同步要看前後各一年，跨度 730 天，
    // 一定會被拒。官方文件也寫明 stored 檢視可以不填時間範圍——那就整本讀回來，
    // 由下面的日期比較自己篩，反正一本日曆的日程量遠不到分頁上限。
    const page = await context.data.calendar.query({
      view: "stored",
      calendarIds: [calendarId],
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const item of page.items) {
      signal?.throwIfAborted();
      // todo-schedule 與 virtual 不是使用者能改的日程，寫回會撞「不能修改」。
      if (item.kind !== "event") continue;
      let notesMarkdown = "";
      let notesOk = true;
      if (item.notesRef) {
        try {
          const snapshot = await context.content.read(item.notesRef, { format: "markdown" });
          notesMarkdown = snapshot?.markdown ?? "";
          // 有 notesRef 卻讀回 null：這是讀取失敗，不是「沒有備註」。
          if (snapshot === null) notesOk = false;
        } catch {
          notesOk = false;
        }
      }
      events.push({
        tauId: item.id,
        revision: item.revision,
        calendarId: item.calendarId,
        title: item.title,
        start: item.start,
        end: item.end,
        allDay: item.allDay,
        ...(item.startTimeZone ? { startTimeZone: item.startTimeZone } : {}),
        ...(item.endTimeZone ? { endTimeZone: item.endTimeZone } : {}),
        reminders: item.reminders.map(reminder => ({ offsetMs: reminder.offsetMs })),
        notesRef: item.notesRef,
        notesMarkdown,
        notesOk,
      });
    }
    cursor = page.cursor;
  } while (cursor);
  // 窗口篩選：stored 檢視拿回來的是整本日曆，這裡才按日期範圍過濾。
  return events.filter(local => {
    const day = local.start.slice(0, 10);
    return day >= startDate && day <= endDate;
  });
}

export interface SyncOptions {
  /** 只同步這些 Tau 日曆；沒給就同步設定的全部配對。 */
  calendarIds?: string[];
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, label: string) => void;
  /**
   * 這一輪是不是使用者「主動按了同步」。
   *
   * 只有手動同步才會在刪除超過門檻時繼續；自動同步（前景、定時、改動觸發）
   * 一律停手，避免半夜把使用者的日曆清掉。
   */
  interactive?: boolean;
}

export async function runSync(
  context: PluginContext,
  config: SyncConfig,
  options: SyncOptions = {}
): Promise<SyncReport> {
  const startedAt = Date.now();
  const entries: SyncEntry[] = [];
  const notes: string[] = [];
  const incompleteCalendars: string[] = [];
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  // 記下這一輪開始時是哪個帳號、哪一代：收尾寫回時要對得上。
  const {
    links: storedLinks,
    accountId: syncAccountId,
    generation: syncGeneration,
  } = await api.readLinks(context);
  const links: Record<string, EventLink> = { ...storedLinks };

  const status = await api.status(context, options.signal);
  if (!status.configured) throw new Error(message("sync.notConnected"));
  const calendars = status.calendars?.length ? status.calendars : await api.refreshCalendars(context);

  const targets: { tauCalendarId: string; remote: RemoteCalendar }[] = [];
  for (const [tauCalendarId, remoteHref] of Object.entries(config.mapping)) {
    if (options.calendarIds && !options.calendarIds.includes(tauCalendarId)) continue;
    const remote = calendars.find(item => item.href === remoteHref);
    if (!remote) {
      entries.push({
        title: tauCalendarId,
        when: "",
        action: "skipped",
        detail: message("sync.calendarGone"),
        error: true,
      });
      continue;
    }
    if (remote.readonly) {
      entries.push({ title: remote.name, when: "", action: "skipped", detail: message("sync.calendarReadonly") });
      continue;
    }
    targets.push({ tauCalendarId, remote });
  }
  if (!targets.length) throw new Error(message("sync.notPaired"));

  const now = Date.now();
  const windowStart = config.importDays > 0 ? now - config.importDays * 86400000 : now - 365 * 86400000;
  const windowEnd = now + 365 * 86400000;
  const localStartDate = utcToLocalParts(windowStart, timeZone).slice(0, 10);
  const localEndDate = utcToLocalParts(windowEnd, timeZone).slice(0, 10);

  let done = 0;
  for (const target of targets) {
    options.signal?.throwIfAborted();
    options.onProgress?.(done, targets.length, target.remote.name);
    try {
      const outcome = await syncOneCalendar(context, {
        tauCalendarId: target.tauCalendarId,
        remote: target.remote,
        config,
        links,
        entries,
        notes,
        timeZone,
        windowStart,
        windowEnd,
        localStartDate,
        localEndDate,
        interactive: options.interactive === true,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!outcome.complete) incompleteCalendars.push(target.remote.name || message("caldav.unnamed"));
    } catch (error) {
      // 整本日曆爆炸：絕不動對照表，只記錄下來。
      incompleteCalendars.push(target.remote.name || message("caldav.unnamed"));
      entries.push({
        title: target.remote.name,
        when: "",
        action: "skipped",
        detail: explain(error),
        error: true,
      });
    }
    done += 1;
  }

  options.onProgress?.(done, targets.length, message("card.progressDone"));
  // 對照表只在有日曆完成同步時才存：整輪都失敗就不要把一份打折的對照表寫回去。
  await api.saveLinks(context, links, { accountId: syncAccountId, generation: syncGeneration });
  await api.markSync(context, startedAt);
  return {
    entries,
    startedAt,
    finishedAt: Date.now(),
    notes: [...new Set(notes)],
    incompleteCalendars,
  };
}

interface CalendarContext {
  tauCalendarId: string;
  remote: RemoteCalendar;
  config: SyncConfig;
  links: Record<string, EventLink>;
  entries: SyncEntry[];
  notes: string[];
  timeZone: string;
  windowStart: number;
  windowEnd: number;
  localStartDate: string;
  localEndDate: string;
  interactive: boolean;
  signal?: AbortSignal;
}

/** 這本日曆這一輪能不能做破壞性操作。 */
export interface SyncGate {
  /** 遠端讀取是否完整可信。 */
  remoteTrusted: boolean;
  /** 本地讀取（含備註）是否完整可信。 */
  localTrusted: boolean;
  /** 這一輪已經刪掉幾條、打算再刪幾條。 */
  deletesPlanned: number;
  /** 這本日曆在對照表裡有幾條。 */
  linkCount: number;
}

async function syncOneCalendar(context: PluginContext, ctx: CalendarContext): Promise<{ complete: boolean }> {
  const remoteRead = await api.listEvents(
    context,
    { calendarHrefs: [ctx.remote.href], startUtcMs: ctx.windowStart, endUtcMs: ctx.windowEnd, timeZone: ctx.timeZone },
    ctx.signal
  );
  const remoteResult: CalendarRead | undefined = remoteRead.calendars.find(item => item.href === ctx.remote.href);

  const calendarLinks = Object.entries(ctx.links).filter(([, link]) => link.calendarHref === ctx.remote.href);
  const gate: SyncGate = {
    remoteTrusted: remoteResult?.ok === true,
    localTrusted: true,
    deletesPlanned: 0,
    linkCount: calendarLinks.length,
  };

  // 遠端讀不完整：這本日曆這一輪只做「從遠端匯入」與「不動對照表」。
  // 刪除、改寫既有日程、更新基準 hash 全部跳過。
  if (!gate.remoteTrusted) {
    const reason = remoteResult?.failure ?? message("caldav.readUnknown");
    ctx.entries.push({
      title: ctx.remote.name,
      when: "",
      action: "skipped",
      detail: remoteResult
        ? message("sync.incompleteRead", { error: reason })
        : message("sync.incompletePartial", { error: reason }),
      error: true,
    });
    // 讀不到就完全不動：連匯入都不做，因為「讀到的那幾筆」也可能只是半份。
    return { complete: false };
  }

  const remoteFirst: RemoteEvent[] = remoteResult?.events ?? [];
  for (const warning of remoteResult?.warnings ?? []) ctx.notes.push(warning);

  const localFirst = await readLocalEvents(
    context,
    ctx.tauCalendarId,
    ctx.localStartDate,
    ctx.localEndDate,
    ctx.signal
  );
  const notesMissing = localFirst.filter(local => !local.notesOk);
  if (notesMissing.length) {
    // 備註讀不到不等於沒備註：這一輪所有比對都不看備註，避免把遠端描述清空。
    gate.localTrusted = false;
    ctx.notes.push(message("sync.incompleteNotes", { count: notesMissing.length }));
  }

  /** 這輪被動過的對照表鍵；收尾時按實際存下來的樣子重算 hash。 */
  const touched = new Set<string>();

  const remoteByUid = new Map<string, RemoteEvent>();
  for (const event of remoteFirst) remoteByUid.set(linkKey(ctx.remote.href, event.uid, event.recurrenceId), event);
  const localByTauId = new Map<string, LocalEvent>();
  for (const local of localFirst) localByTauId.set(local.tauId, local);

  const linkedTauIds = new Set(Object.values(ctx.links).map(link => link.tauId));

  // ---- 1. 兩邊都在對照表裡的：判斷哪邊變了 ----
  for (const [key, link] of calendarLinks) {
    ctx.signal?.throwIfAborted();
    const remoteEvent = remoteByUid.get(key) ?? null;
    const local = localByTauId.get(link.tauId) ?? null;
    // 同樣不讓單筆失敗中斷整輪：一筆刪不掉不該害其他幾十筆都同步不到。
    try {
      await reconcile(context, ctx, { key, link, remoteEvent, local, touched, gate });
    } catch (error) {
      ctx.entries.push({
        title: remoteEvent?.summary ?? local?.title ?? message("sync.deleted"),
        when: remoteEvent ? whenOf(remoteEvent, ctx.timeZone) : local ? displayLocal(local, ctx.timeZone) : "",
        action: "skipped",
        detail: message("sync.failedGeneric", { error: explain(error) }),
        error: true,
      });
    }
  }

  // ---- 2. 遠端有、對照表沒有的：匯入 Tau ----
  for (const [key, event] of remoteByUid) {
    if (ctx.links[key]) continue;
    ctx.signal?.throwIfAborted();
    // 單筆失敗不能讓整本日曆停擺：之前的版本只要有一筆（例如重複日程的第二個實例）
    // 被宿主拒絕，後面的日程就全部不會匯入，使用者只看到「同步了一筆」。
    try {
      // requestId 一定要含 recurrenceId：重複日程的實例共用同一個 .ics 與 href，
      // 只用 href 當鍵的話第二個實例會撞上第一筆已提交的 requestId，被宿主當成
      // 「同一 requestId 換了參數」而拒絕（IDEMPOTENCY_CONFLICT）。
      const created = await context.data.calendar.create(remoteToTauInput(event, ctx.tauCalendarId), {
        requestId: `icloud-import:${key}`,
      });
      await writeNotes(context, created.id, created.revision, event.description, event.summary, ctx);
      ctx.links[key] = {
        key,
        calendarHref: ctx.remote.href,
        uid: event.uid,
        recurrenceId: event.recurrenceId,
        tauId: created.id,
        href: event.href,
        etag: event.etag,
        localHash: "",
        remoteHash: "",
        syncedAt: Date.now(),
        remoteOnly: event.expanded,
      };
      touched.add(key);
      linkedTauIds.add(created.id);
      ctx.entries.push({ title: event.summary, when: whenOf(event, ctx.timeZone), action: "created-local" });
    } catch (error) {
      ctx.entries.push({
        title: event.summary,
        when: whenOf(event, ctx.timeZone),
        action: "skipped",
        detail: message("sync.failedImport", { error: explain(error) }),
        error: true,
      });
    }
  }

  // ---- 3. 本地有、對照表沒有的：推上 iCloud ----
  for (const local of localFirst) {
    if (linkedTauIds.has(local.tauId)) continue;
    ctx.signal?.throwIfAborted();
    try {
      await createRemote(context, ctx, local, touched, linkedTauIds);
    } catch (error) {
      ctx.entries.push({
        title: local.title,
        when: displayLocal(local, ctx.timeZone),
        action: "skipped",
        detail: message("sync.failedPush", { error: explain(error) }),
        error: true,
      });
    }
  }

  // ---- 4. 收尾：按實際存下來的樣子重算 hash，下一輪才不會誤判 ----
  // 回讀失敗就完全不動基準：留著舊的 hash，下一輪會再判一次「兩邊都改了」，
  // 那比寫進一個錯的基準（之後永遠不再同步）安全得多。
  if (!touched.size) return { complete: true };
  const remoteAfter = await api.listEvents(
    context,
    { calendarHrefs: [ctx.remote.href], startUtcMs: ctx.windowStart, endUtcMs: ctx.windowEnd, timeZone: ctx.timeZone },
    ctx.signal
  );
  const remoteAfterResult = remoteAfter.calendars.find(item => item.href === ctx.remote.href);
  if (remoteAfterResult?.ok !== true) {
    ctx.notes.push(message("sync.verificationFailed"));
    return { complete: false };
  }
  const localAfter = await readLocalEvents(
    context,
    ctx.tauCalendarId,
    ctx.localStartDate,
    ctx.localEndDate,
    ctx.signal
  );
  const remoteAfterByKey = new Map<string, RemoteEvent>();
  for (const event of remoteAfterResult.events) {
    remoteAfterByKey.set(linkKey(ctx.remote.href, event.uid, event.recurrenceId), event);
  }
  const localAfterByTauId = new Map<string, LocalEvent>();
  for (const local of localAfter) localAfterByTauId.set(local.tauId, local);

  let verified = true;
  for (const key of touched) {
    const link = ctx.links[key];
    if (!link) continue;
    const remoteEvent = remoteAfterByKey.get(key) ?? null;
    const local = localAfterByTauId.get(link.tauId) ?? null;
    // 剛寫完卻回讀不到：不要拿「查無此筆」當基準，否則下一輪會把它當成被刪。
    if (!remoteEvent || !local) {
      verified = false;
      continue;
    }
    link.remoteHash = eventHash(remoteEvent);
    link.etag = remoteEvent.etag;
    link.href = remoteEvent.href;
    link.localHash = eventHash(localToNormalized(local));
    if (local.notesOk) link.localHashNoNotes = eventHash(localToNormalizedNoNotes(local));
    link.syncedAt = Date.now();
  }
  if (!verified) ctx.notes.push(message("sync.verificationFailed"));
  return { complete: true };
}

/**
 * 舊版匯入時把「當地牆上時間」當成 UTC 寫進 Tau，每筆都多出一個時區偏移。
 *
 * 這種資料在 hash 比對裡看起來「兩邊都沒改」，光靠事件流永遠修不回來，
 * 所以另外比對簽名：如果 Tau 存的時刻，剛好等於「遠端時刻換算成本地牆上時間後
 * 再當成 UTC」，而且和遠端的真實時刻不同，那就是被雙重換算過。
 */
export function isDoubleConverted(local: LocalEvent, remote: NormalizedEvent): boolean {
  if (local.allDay || remote.allDay) return false;
  const zone = remote.startTimeZone ?? "UTC";
  const buggy = Date.parse(`${utcToLocalParts(remote.startUtcMs, zone)}Z`);
  return Number.isFinite(buggy) && buggy !== remote.startUtcMs && Date.parse(local.start) === buggy;
}

function localChangedFor(link: EventLink, local: LocalEvent): boolean {
  if (!local.notesOk && link.localHashNoNotes) {
    return eventHash(localToNormalizedNoNotes(local)) !== link.localHashNoNotes;
  }
  return eventHash(localToNormalized(local)) !== link.localHash;
}

function remoteChangedFor(link: EventLink, remoteEvent: RemoteEvent | null): boolean {
  return remoteEvent ? eventHash(remoteEvent) !== link.remoteHash : false;
}

/**
 * 刪除閘門：一輪最多刪 `maxDeletesPerRun` 條，且不超過對照表條數的 `maxDeleteRatio`。
 *
 * 回傳 true 表示「准刪」。手動同步時可以超過條數上限一次（使用者就在旁邊按的），
 * 但比例上限永遠生效——30% 的日程一次消失，幾乎一定是讀取壞了而不是使用者真的刪了。
 */
export function mayDelete(gate: SyncGate, config: SyncConfig, interactive: boolean): boolean {
  const limit = Math.max(1, config.deleteGuard.maxDeletesPerRun);
  const ratio = Math.min(1, Math.max(0, config.deleteGuard.maxDeleteRatio));
  const ratioLimit = Math.max(1, Math.ceil(gate.linkCount * ratio));
  const planned = gate.deletesPlanned + 1;
  // 手動同步可以在旁邊確認，所以放寬條數上限；比例上限對兩種都成立。
  if (planned > limit && !interactive) return false;
  if (planned > ratioLimit) return false;
  return true;
}

/**
 * 這一筆能不能把 Tau 的內容推上 iCloud。
 *
 * 備註讀不到時**不能推**：`localToNormalized` 會把備註當成空字串，推上去等於用空白
 * 蓋掉 iCloud 上原本的描述。寧可這一輪跳過，等下一輪讀得到再推。
 */
function canPushLocal(local: LocalEvent, ctx: CalendarContext, title: string, when: string): boolean {
  if (local.notesOk) return true;
  ctx.entries.push({
    title,
    when,
    action: "skipped",
    detail: message("sync.notesUnreadable"),
    error: true,
  });
  return false;
}

async function reconcile(
  context: PluginContext,
  ctx: CalendarContext,
  input: {
    key: string;
    link: EventLink;
    remoteEvent: RemoteEvent | null;
    local: LocalEvent | null;
    touched: Set<string>;
    gate: SyncGate;
  }
): Promise<void> {
  const { key, link, remoteEvent, local, touched, gate } = input;
  const title = remoteEvent?.summary ?? local?.title ?? message("sync.deleted");
  const when = remoteEvent ? whenOf(remoteEvent, ctx.timeZone) : local ? displayLocal(local, ctx.timeZone) : "";

  const remoteChanged = remoteChangedFor(link, remoteEvent);
  const localChanged = local ? localChangedFor(link, local) : false;

  // 舊版匯入留下的「時間被雙重換算」資料：直接按 iCloud 的真實時刻改回來。
  // 這種資料的形狀很特殊（剛好等於「遠端時刻換成當地牆上時間再補 Z」），不可能是
  // 使用者手動填出來的，所以即使對照表的舊 hash 顯示「兩邊都改過」也照修——
  // 那些 hash 本來就是拿錯的資料算出來的，再拿它們當否決條件只會卡住自己。
  if (local && remoteEvent && isDoubleConverted(local, remoteEvent)) {
    await applyRemote(context, ctx, local, remoteEvent);
    touched.add(key);
    ctx.entries.push({ title, when, action: "updated-local", detail: message("sync.repairedOffset") });
    return;
  }

  if (!remoteEvent && !local) {
    // 兩邊都沒有了：這只是清掉孤兒列，不是刪任何一方的資料。
    delete ctx.links[key];
    return;
  }

  // 遠端已刪（或這次沒讀到）。遠端讀取已由 gate 保證完整，這裡才是真的刪了。
  if (!remoteEvent && local) {
    if (!ctx.config.propagateDeletes) {
      ctx.entries.push({ title, when, action: "skipped", detail: message("sync.remoteDeletedKeep") });
      return;
    }
    // 重複日程展開出來的實例：它在 iCloud 那邊其實是「整條系列」的一部分。
    // 使用者刪掉 Tau 裡的一天，不能拿來刪整條系列，所以只留在 Tau。
    if (link.remoteOnly) {
      ctx.entries.push({ title, when, action: "skipped", detail: message("sync.expandedDelete") });
      return;
    }
    if (!localChanged) {
      if (!mayDelete(gate, ctx.config, ctx.interactive)) {
        ctx.entries.push({
          title,
          when,
          action: "skipped",
          detail: message("sync.deleteGuardStopped", {
            count: gate.deletesPlanned + 1,
            limit: ctx.config.deleteGuard.maxDeletesPerRun,
            ratio: ctx.config.deleteGuard.maxDeleteRatio,
          }),
          error: true,
        });
        return;
      }
      await deleteLocal(context, local);
      gate.deletesPlanned += 1;
      delete ctx.links[key];
      ctx.entries.push({ title, when, action: "deleted-local", detail: message("sync.deletedLocal") });
      return;
    }
    // 本地在遠端刪除後也改過：保留本地，重新建立一個遠端。
    await updateRemote(context, ctx, local, link, touched);
    ctx.entries.push({ title, when, action: "created-remote", detail: message("sync.recreatedRemote") });
    return;
  }

  // 本地已刪。
  if (!local && remoteEvent) {
    // 重複日程展開出來的一天：刪 Tau 的這一天不能拿去刪 iCloud 的整條系列
    // （DELETE 的目標是那條系列共用的 .ics）。保留對照表，這一天就維持「只在 Tau 刪掉」。
    if (link.remoteOnly) {
      ctx.entries.push({ title, when, action: "skipped", detail: message("sync.expandedDelete") });
      return;
    }
    if (!ctx.config.propagateDeletes) {
      ctx.entries.push({ title, when, action: "skipped", detail: message("sync.localDeletedKeep") });
      return;
    }
    if (!remoteChanged) {
      if (!mayDelete(gate, ctx.config, ctx.interactive)) {
        ctx.entries.push({
          title,
          when,
          action: "skipped",
          detail: message("sync.deleteGuardStopped", {
            count: gate.deletesPlanned + 1,
            limit: ctx.config.deleteGuard.maxDeletesPerRun,
            ratio: ctx.config.deleteGuard.maxDeleteRatio,
          }),
          error: true,
        });
        return;
      }
      await api.deleteEvent(context, remoteEvent.href, remoteEvent.etag);
      gate.deletesPlanned += 1;
      delete ctx.links[key];
      ctx.entries.push({ title, when, action: "deleted-remote", detail: message("sync.deletedRemote") });
      return;
    }
    const created = await context.data.calendar.create(remoteToTauInput(remoteEvent, ctx.tauCalendarId), {
      requestId: `icloud-restore:${key}`,
    });
    await writeNotes(context, created.id, created.revision, remoteEvent.description, remoteEvent.summary, ctx);
    ctx.links[key] = { ...link, tauId: created.id };
    touched.add(key);
    ctx.entries.push({ title, when, action: "created-local", detail: message("sync.reimportedLocal") });
    return;
  }

  if (!remoteEvent || !local) return;

  if (remoteChanged && !localChanged) {
    await applyRemote(context, ctx, local, remoteEvent);
    touched.add(key);
    ctx.entries.push({ title, when, action: "updated-local", detail: message("sync.updatedLocal") });
    return;
  }
  if (localChanged && !remoteChanged) {
    if (remoteEvent.lossy) {
      ctx.entries.push({ title, when, action: "skipped", detail: message("sync.lossySkipped") });
      return;
    }
    if (!canPushLocal(local, ctx, title, when)) return;
    await updateRemote(context, ctx, local, link, touched);
    ctx.entries.push({ title, when, action: "updated-remote", detail: message("sync.updatedRemote") });
    return;
  }

  // 兩邊都改過 → 衝突。
  if (ctx.config.conflict === "remote") {
    await applyRemote(context, ctx, local, remoteEvent);
    touched.add(key);
    ctx.entries.push({ title, when, action: "updated-local", detail: message("sync.conflictRemote") });
    return;
  }
  if (ctx.config.conflict === "local") {
    if (remoteEvent.lossy) {
      // 「本地優先」也不能拿殘缺內容去蓋掉 RRULE。兩邊都留，讓使用者自己決定。
      ctx.entries.push({ title, when, action: "skipped", detail: message("sync.lossySkipped") });
      return;
    }
    if (!canPushLocal(local, ctx, title, when)) return;
    await updateRemote(context, ctx, local, link, touched);
    ctx.entries.push({ title, when, action: "updated-remote", detail: message("sync.conflictLocal") });
    return;
  }
  // duplicate：iCloud 另存一份，Tau 保留本地版本，兩邊都不丟。
  await createRemote(context, ctx, local, touched, new Set());
  await applyRemote(context, ctx, local, remoteEvent);
  touched.add(key);
  ctx.entries.push({ title, when, action: "conflict-kept-both", detail: message("sync.conflictBoth") });
}

/** 把遠端內容寫進既有的 Tau 日程。 */
async function applyRemote(
  context: PluginContext,
  ctx: CalendarContext,
  local: LocalEvent,
  remoteEvent: RemoteEvent
): Promise<void> {
  const input = remoteToTauInput(remoteEvent, local.calendarId);
  const updated = await context.data.calendar.update(local.tauId, input, {
    expectedRevision: local.revision,
  });
  await writeNotes(context, local.tauId, updated.revision, remoteEvent.description, remoteEvent.summary, ctx);
}

/** 備註：update 不吃 notes，要先 ensureNotes 建出正文再改。 */
async function writeNotes(
  context: PluginContext,
  tauId: string,
  revision: string,
  description: string,
  summary: string,
  ctx: CalendarContext
): Promise<void> {
  const text = description.trim();
  if (!text) return;
  try {
    const withNotes = await context.data.calendar.ensureNotes(tauId, { expectedRevision: revision });
    if (!withNotes.notesRef) return;
    const snapshot = await context.content.read(withNotes.notesRef, { format: "markdown" });
    if ((snapshot?.markdown ?? "").trim() === text) return;
    await context.content.edit(
      withNotes.notesRef,
      { op: "replaceAll", content: { markdown: text } },
      { expectedRevision: snapshot?.revision ?? withNotes.revision }
    );
  } catch {
    // 備註寫不進去不讓整筆失敗：標題與時間已經同步了。
    // 但要把這件事記進 notes，收尾時相應的 hash 也會因為回讀失敗而不更新。
    ctx.notes.push(message("sync.noteWriteFailed", { summary }));
  }
}

/** 把本地內容寫回已配對的遠端日程。 */
async function updateRemote(
  context: PluginContext,
  ctx: CalendarContext,
  local: LocalEvent,
  link: EventLink,
  touched: Set<string>
): Promise<void> {
  const normalized = localToNormalized(local);
  const payload: NormalizedEvent = { ...normalized, uid: link.uid, recurrenceId: link.recurrenceId };
  const result = await api.putEvent(context, {
    calendarHref: ctx.remote.href,
    href: link.href,
    etag: link.etag,
    uid: link.uid,
    tauId: local.tauId,
    event: payload,
  });
  ctx.links[link.key] = { ...link, href: result.href, etag: result.etag };
  touched.add(link.key);
}

/** 本地有、遠端還沒有：建立一筆遠端日程。 */
async function createRemote(
  context: PluginContext,
  ctx: CalendarContext,
  local: LocalEvent,
  touched: Set<string>,
  linkedTauIds: Set<string>
): Promise<void> {
  const normalized = localToNormalized(local);
  const uid = uidFor(local.tauId);
  const payload: NormalizedEvent = { ...normalized, uid };
  const result = await api.putEvent(context, {
    calendarHref: ctx.remote.href,
    href: null,
    etag: null,
    uid,
    tauId: local.tauId,
    event: payload,
  });
  const key = linkKey(ctx.remote.href, uid, null);
  ctx.links[key] = {
    key,
    calendarHref: ctx.remote.href,
    uid,
    recurrenceId: null,
    tauId: local.tauId,
    href: result.href,
    etag: result.etag,
    localHash: "",
    remoteHash: "",
    syncedAt: Date.now(),
    remoteOnly: false,
  };
  touched.add(key);
  linkedTauIds.add(local.tauId);
  ctx.entries.push({
    title: local.title,
    when: displayLocal(local, ctx.timeZone),
    action: "created-remote",
  });
}

/** 刪掉 Tau 的日程；已經不存在就當成功。 */
async function deleteLocal(context: PluginContext, local: LocalEvent): Promise<void> {
  try {
    await context.data.calendar.delete(local.tauId, { expectedRevision: local.revision });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (!/不存在|已删除|已刪除|not found/i.test(text)) throw error;
  }
}
