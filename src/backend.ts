/**
 * 插件後台（桌面專用 Node 子進程）。
 *
 * 分工是刻意的：
 *  - **後台只做網路、憑證與同步狀態的檔案**：CalDAV 的 PROPFIND/REPORT/PUT/DELETE 在這裡發；
 *  - **Tau 的資料寫入留在前端**：context.data 只有介面層有，後台碰不到日程；
 *  - 兩邊用 RPC 傳「正規化過的日程資料」，不傳原始 ICS，避免兩邊各有一套解析邏輯。
 *
 * 憑證存放（v1.0.1 起）：**密碼只存在 Tau 的 Secrets**（宿主用系統鑰匙圈加密的
 * plugin-secrets.sqlite）。後台是獨立進程、拿不到 `context.secrets`，所以由介面
 * 在每次需要網路時開一個 session 把憑證交給後台；session 只活在後台進程的記憶體裡，
 * 進程結束就消失，**永遠不落磁碟、不進日誌**。
 *
 * 舊版留在 icloud-calendar.json 的明碼密碼由 `legacy.read` 交給介面搬進 Secrets，
 * 確認寫成功後才 `legacy.scrub` 刪掉。Secrets 不可用時不會退回明碼——寧可要使用者
 * 先解鎖主窗口，也不把真憑證寫回一般檔案。
 */
import { defineBackend, type BackendContext, type JsonValue } from "@tau/plugins/backend";
import { randomBytes } from "node:crypto";
import { CalDavClient, type CalDavFetch } from "./caldav/client.js";
import { CalDavAuthError, CalDavError } from "./caldav/errors.js";
import { buildIcs } from "./ical/build.js";
import { parseIcs } from "./ical/normalize.js";
import { Store, StoreCorruptError, accountIdOf, maskAccount, sanitizeConfig } from "./backend/store.js";
import { maskAppleId, maskHref, redactSecrets } from "./backend/redact.js";
import type {
  CalendarRead,
  EventLink,
  NormalizedEvent,
  RemoteCalendar,
  RemoteEvent,
  SyncConfig,
} from "./types.js";
import { DEFAULT_CONFIG } from "./types.js";
import { message, setLocale } from "./client/text.js";

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const reqString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(message("backend.missingField", { field }));
  return value.trim();
};
const optString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * 回傳值必須是有限 JSON：Tau 的 RPC 層會驗，undefined 與 NaN 都會讓整個方法失敗。
 * 這裡統一在邊界清掉。
 */
function toJson(value: unknown, depth = 0): JsonValue {
  if (depth > 32) throw new Error(message("backend.tooDeep"));
  if (value === null || value === undefined) return null;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return value as JsonValue;
  if (kind === "number") return Number.isFinite(value as number) ? (value as number) : null;
  if (Array.isArray(value)) return value.map(item => toJson(item, depth + 1));
  if (kind === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      out[key] = toJson(item, depth + 1);
    }
    return out;
  }
  return null;
}

const loose = { parse: (value: unknown) => value as JsonValue };

/** 從主程序注入的 fetch；沒有就報錯。 */
const nodeFetch: CalDavFetch = (input, init) => fetch(input, init as RequestInit);

/**
 * 把錯誤翻成代碼 + 人話。
 *
 * 只回傳 `code` 與已經過遮蔽的句子：原始例外訊息裡可能帶 href、DSID 甚至
 * Authorization 相關片段，不該流到介面或日誌。
 */
function errorCode(error: unknown): string {
  if (error instanceof CalDavAuthError) return error.code;
  if (error instanceof CalDavError) return error.code;
  if (error instanceof StoreCorruptError) return "store-corrupt";
  return "unknown";
}

function explain(error: unknown, secrets: { appleId?: string; password?: string } = {}): string {
  if (error instanceof CalDavAuthError) return error.message;
  if (error instanceof CalDavError) return redactSecrets(error.message, secrets);
  if (error instanceof StoreCorruptError) return message("backend.storeCorrupt", { path: maskHref(error.backupPath) });
  if (error instanceof Error) {
    const text = redactSecrets(error.message, secrets);
    if (/ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(text)) return message("backend.network");
    return text;
  }
  return message("backend.unknown");
}

/** RPC 錯誤統一帶上 code，介面依 code 決定要顯示授權、重連還是重試。 */
class BackendFailure extends Error {
  constructor(
    readonly code: string,
    readonly text: string
  ) {
    super(text);
    this.name = "BackendFailure";
  }
}

const failure = (error: unknown, secrets: { appleId?: string; password?: string } = {}): BackendFailure =>
  new BackendFailure(errorCode(error), explain(error, secrets));

/** 讀取一筆日程後，把 RPC 回傳的形狀收窄；壞資料直接丟掉而不是讓它污染對照表。 */
function asRemoteEvents(value: unknown): RemoteEvent[] {
  if (!Array.isArray(value)) return [];
  const out: RemoteEvent[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (typeof record.href !== "string" || typeof record.uid !== "string") continue;
    out.push({
      uid: record.uid,
      recurrenceId: typeof record.recurrenceId === "string" ? record.recurrenceId : null,
      summary: String(record.summary ?? ""),
      description: String(record.description ?? ""),
      location: String(record.location ?? ""),
      allDay: record.allDay === true,
      startUtcMs: Number(record.startUtcMs) || 0,
      endUtcMs: Number(record.endUtcMs) || 0,
      startDate: String(record.startDate ?? ""),
      endDate: String(record.endDate ?? ""),
      ...(typeof record.startTimeZone === "string" ? { startTimeZone: record.startTimeZone } : {}),
      ...(typeof record.endTimeZone === "string" ? { endTimeZone: record.endTimeZone } : {}),
      alarms: Array.isArray(record.alarms) ? record.alarms.map(Number).filter(Number.isFinite) : [],
      ...(record.lossy === true ? { lossy: true } : {}),
      href: record.href,
      etag: typeof record.etag === "string" ? record.etag : null,
      expanded: record.expanded === true,
      hash: String(record.hash ?? ""),
    });
  }
  return out;
}

export default defineBackend({
  create() {
    let store: Store | null = null;
    let ctxRef: BackendContext | null = null;
    /**
     * 介面交進來的憑證，只活在這個進程的記憶體裡。
     *
     * key 是隨機 token，介面每次呼叫都帶上它；後台重啟後 Map 是空的，
     * 介面收到「session 不存在」就重開一次（見 client/api.ts 的 callWithSession）。
     */
    const sessions = new Map<string, { appleId: string; password: string; at: number }>();
    const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

    const needStore = (): Store => store ?? fail(message("backend.notStarted"));

    function fail(text: string): never {
      throw new Error(text);
    }

    function pruneSessions(): void {
      const cutoff = Date.now() - SESSION_TTL_MS;
      for (const [token, value] of sessions) if (value.at < cutoff) sessions.delete(token);
    }

    /** 從 RPC 輸入取 session；過期或不存在就報錯，讓介面重開。 */
    function credentialsOf(raw: Record<string, unknown>): { appleId: string; password: string } {
      const token = optString(raw.session);
      if (!token) throw new BackendFailure("no-session", message("backend.noSession"));
      const found = sessions.get(token);
      if (!found) throw new BackendFailure("no-session", message("backend.noSession"));
      found.at = Date.now();
      return { appleId: found.appleId, password: found.password };
    }

    /** 開一個 session 並回傳 token。 */
    function openSessionFor(appleId: string, password: string): string {
      pruneSessions();
      const token = randomBytes(24).toString("hex");
      sessions.set(token, { appleId, password, at: Date.now() });
      return token;
    }

    async function clientFor(raw: Record<string, unknown>): Promise<CalDavClient> {
      const credentials = credentialsOf(raw);
      return new CalDavClient(credentials, nodeFetch);
    }

    /** 目前的帳號狀態；沒有就回 null。 */
    async function activeAccount() {
      const current = await needStore().read();
      const id = current.activeAccountId;
      if (!id) return null;
      const account = current.accounts[id];
      return account ? { id, account } : null;
    }

    /** 把設定存進「目前帳號」底下；沒有帳號時存到 pending。 */
    async function saveConfig(config: SyncConfig, locale?: string): Promise<void> {
      const current = await needStore().read();
      if (locale) await needStore().write({ locale });
      if (current.activeAccountId) {
        await needStore().patchAccount(current.activeAccountId, {
          config,
          mapping: config.mapping,
        });
      } else {
        await needStore().write({ pendingConfig: config });
      }
    }

    /** 這本日曆是否屬於目前帳號：防止舊分頁拿別的帳號的 href 發請求。 */
    async function assertCalendarOwned(calendarHref: string): Promise<void> {
      const active = await activeAccount();
      const known = active?.account.calendars;
      // 還沒列過日曆（剛連線）就放行：真正送出去之前 client 仍會驗網域。
      if (!known?.length) return;
      if (!known.some(item => item.href === calendarHref)) {
        throw new BackendFailure("calendar-not-owned", message("backend.calendarNotOwned"));
      }
    }

    /** 這筆日程的 href 是否曾經出現在這本帳號的對照表或日曆裡。 */
    async function assertEventHrefOwned(href: string, calendarHref?: string): Promise<void> {
      await assertCalendarOwned(calendarHref ?? calendarHrefOf(href));
      const active = await activeAccount();
      if (!active) return;
      const known = Object.values(active.account.links ?? {}).some(link => link.href === href);
      // 新匯入的日程還沒進對照表：只要是這本帳號的日曆底下就算數。
      if (!known && !calendarHrefOf(href)) {
        throw new BackendFailure("event-not-owned", message("backend.eventNotOwned"));
      }
    }

    function calendarHrefOf(href: string): string {
      // CalDAV 的 href 一律是 /<principal>/calendars/<name>/<file>.ics
      const match = /^(.*\/calendars\/[^/]+\/)/.exec(href);
      return match?.[1] ?? "";
    }

    function register(ctx: BackendContext) {
      ctxRef = ctx;
      store = new Store(process.cwd());
      // 後台每次被喚醒都是新進程：先把上次介面回報的語言套回去，
      // 否則第一則錯誤會是簡中，之後才變成介面語言。
      void store.read().then(
        current => {
          if (current.locale) setLocale(current.locale);
        },
        () => undefined
      );
      // 進程結束時把記憶體裡的憑證一併丟掉。
      ctx.register({ dispose: () => sessions.clear() });

      /** 連線狀態：有沒有帳號、上次同步時間、日曆快取、資料檔是否損毀。 */
      ctx.rpc.register("status", { input: loose, output: loose }, async () => {
        const active = await activeAccount();
        const config = active?.account.config ?? DEFAULT_CONFIG;
        return toJson({
          // 「有沒有密碼」只有介面問得到（它在 Secrets 裡），這裡只報帳號狀態。
          configured: Boolean(active),
          appleId: maskAppleId(active?.account.appleIdMasked ?? ""),
          calendars: active?.account.calendars ?? null,
          linkCount: Object.keys(active?.account.links ?? {}).length,
          lastSyncAt: active?.account.lastSyncAt ?? null,
          config: { ...config, mapping: active?.account.mapping ?? config.mapping },
          canStoreSecrets: true,
          legacyPending: Boolean(await needStore().readLegacyPassword()),
          droppedLinks: needStore().lastOutcome.droppedLinks,
        });
      });

      /**
       * 舊版留在磁碟上的明碼密碼。
       *
       * 只在介面要把它搬進 Secrets 時讀一次；搬成功後介面會呼叫 legacy.scrub。
       * 這裡不主動刪：順序必須是「先寫進安全儲存、確認成功、才刪舊檔」。
       */
      ctx.rpc.register("legacy.read", { input: loose, output: loose }, async () => {
        const password = await needStore().readLegacyPassword();
        if (!password) return toJson({ pending: false });
        const active = await activeAccount();
        return toJson({ pending: true, appleId: active?.account.appleIdMasked ?? "", password });
      });

      ctx.rpc.register("legacy.scrub", { input: loose, output: loose }, async () => {
        await needStore().scrubLegacyCredentials();
        return toJson({ ok: true });
      });

      /** 存憑證、驗一次連線、建立（或切換到）這個帳號的狀態。 */
      ctx.rpc.register("connect", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const appleId = reqString(raw.appleId, "Apple ID");
        // App 專用密碼是 4 段 4 碼，使用者常直接貼成含空白的樣式。
        const password = reqString(raw.password, message("field.appPassword")).replace(/[\s-]/g, "");
        const client = new CalDavClient({ appleId, password }, nodeFetch);
        let calendars: RemoteCalendar[];
        try {
          calendars = await client.listCalendars();
        } catch (error) {
          throw failure(error, { appleId, password });
        }
        const accountId = accountIdOf(appleId);
        await needStore().patchAccount(accountId, {
          appleIdMasked: maskAccount(appleId),
          calendars,
          // 同一個帳號重登：保留原本的配對與對照表，不清空。
        });
        await needStore().write({ activeAccountId: accountId });
        needStore().bumpGeneration();
        // 串流上已經有安全的住處了：舊版的明碼可以清掉。
        await needStore().scrubLegacyCredentials();
        const token = openSessionFor(appleId, password);
        return toJson({ appleId: maskAppleId(appleId), calendars, token });
      });

      /** 介面把 Secrets 裡的憑證交進來，換一個後台 session token。 */
      ctx.rpc.register("session.open", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const appleId = reqString(raw.appleId, "Apple ID");
        const password = reqString(raw.password, message("field.appPassword"));
        return toJson({ token: openSessionFor(appleId, password) });
      });

      /** 用已存的憑證重新列日曆（換了日曆、改了顏色時用）。 */
      ctx.rpc.register("calendars.refresh", { input: loose, output: loose }, async input => {
        const client = await clientFor(asRecord(input));
        try {
          const calendars = await client.listCalendars();
          const active = await activeAccount();
          if (active) await needStore().patchAccount(active.id, { calendars });
          return toJson({ calendars });
        } catch (error) {
          throw failure(error);
        }
      });

      /**
       * 斷開：清掉日曆快取與所有 session。
       *
       * 對照表保留（使用者重連後還能續用），但這本帳號會被標成未連線，
       * 自動同步會因為 configured=false 而停下。密碼的刪除由介面負責
       * ——它在 Secrets 裡，後台碰不到。
       */
      ctx.rpc.register("disconnect", { input: loose, output: loose }, async () => {
        // 世代號一換，還在跑的那一輪同步就無法把結果寫回來。
        needStore().bumpGeneration();
        sessions.clear();
        const current = await needStore().read();
        await needStore().scrubLegacyCredentials();
        if (current.activeAccountId) {
          await needStore().patchAccount(current.activeAccountId, { calendars: undefined });
        }
        await needStore().write({ activeAccountId: undefined });
        return toJson({ ok: true });
      });

      /**
       * 讀一段時間內的日程，**一本一本回報**。
       *
       * 回傳的是結構化結果而不是扁平的 events + problems：
       * 「這本讀完了」與「這本讀失敗了」必須分得開。前端的破壞性動作
       * （刪本地日程、刪遠端日程、清對照表）只在 `ok === true` 的日曆上做。
       */
      ctx.rpc.register("events.list", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const hrefs = Array.isArray(raw.calendarHrefs) ? raw.calendarHrefs.map(String) : [];
        const startUtcMs = Number(raw.startUtcMs);
        const endUtcMs = Number(raw.endUtcMs);
        const fallbackTimeZone = optString(raw.timeZone) ?? "UTC";
        if (!hrefs.length) return toJson({ calendars: [], failure: null });
        if (!Number.isFinite(startUtcMs) || !Number.isFinite(endUtcMs))
          throw new Error(message("backend.missingRange"));

        let client: CalDavClient;
        try {
          client = await clientFor(raw);
        } catch (error) {
          // 沒有憑證時整批都讀不到：明確回報失敗，不要回空清單讓前端以為日曆空了。
          return toJson({
            calendars: hrefs.map(href => ({
              href,
              name: "",
              ok: false,
              events: [],
              warnings: [],
              failure: explain(error),
            })) satisfies CalendarRead[],
            failure: explain(error),
          });
        }

        const calendars: CalendarRead[] = [];
        for (const href of hrefs) {
          const result = await client.readCalendar(href, startUtcMs, endUtcMs, fallbackTimeZone);
          const name = (await calendarName(href)) ?? "";
          calendars.push({
            href,
            name,
            ok: result.failure === null,
            events: result.events,
            warnings: result.warnings,
            failure: result.failure,
          });
        }
        return toJson({ calendars, failure: null });
      });

      /** 寫入一筆日程（新建或更新）；回傳新的 ETag，不回傳 ICS。 */
      ctx.rpc.register("events.put", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const calendarHref = reqString(raw.calendarHref, message("field.calendar"));
        const event = raw.event as NormalizedEvent;
        if (!event || typeof event !== "object") throw new Error(message("backend.missingEvent"));
        const uid = optString(raw.uid) ?? event.uid;
        const href = optString(raw.href) ?? null;
        const etag = optString(raw.etag) ?? null;
        await assertCalendarOwned(calendarHref);
        if (href) await assertEventHrefOwned(href, calendarHref);
        const client = await clientFor(raw);
        const ics = buildIcs(event, { tauId: optString(raw.tauId), uid });
        const target = href ?? client.eventHref(calendarHref, uid);
        try {
          // 新建時帶 If-None-Match: *：避免蓋掉別人已經佔用的同名 .ics。
          const nextEtag = await client.putEvent(target, ics, etag, href === null);
          return toJson({ href: target, etag: nextEtag, uid });
        } catch (error) {
          throw failure(error);
        }
      });

      /** 刪除一筆日程。412 會以 precondition 失敗回報，呼叫端必須保留對照表。 */
      ctx.rpc.register("events.delete", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const href = reqString(raw.href, message("field.href"));
        const etag = optString(raw.etag) ?? null;
        await assertEventHrefOwned(href, optString(raw.calendarHref));
        const client = await clientFor(raw);
        try {
          const result = await client.deleteEvent(href, etag);
          return toJson({ ok: true, result });
        } catch (error) {
          throw failure(error);
        }
      });

      /** 對照表的讀寫：只讀寫「目前帳號」那一份。 */
      ctx.rpc.register("links.read", { input: loose, output: loose }, async () => {
        const active = await activeAccount();
        return toJson({
          links: active?.account.links ?? {},
          lastSyncAt: active?.account.lastSyncAt ?? null,
          accountId: active?.id ?? null,
          generation: needStore().generation(),
        });
      });

      ctx.rpc.register("links.save", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const active = await activeAccount();
        if (!active) throw new BackendFailure("no-account", message("backend.noAccount"));
        // 前端帶回開頭那一輪看到的世代號；對不上代表中途換過帳號，這份資料不能寫進來。
        const generation = Number(raw.generation);
        if (Number.isFinite(generation) && generation !== needStore().generation()) {
          throw new BackendFailure("account-changed", message("backend.accountChanged"));
        }
        if (typeof raw.accountId === "string" && raw.accountId !== active.id) {
          throw new BackendFailure("account-changed", message("backend.accountChanged"));
        }
        const links = asRecord(raw.links) as unknown as Record<string, EventLink>;
        await needStore().patchAccount(active.id, { links });
        return toJson({ ok: true, count: Object.keys(links).length });
      });

      ctx.rpc.register("lastSync.mark", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const at = Number(raw.at);
        const active = await activeAccount();
        if (active) await needStore().patchAccount(active.id, { lastSyncAt: Number.isFinite(at) ? at : Date.now() });
        return toJson({ ok: true });
      });

      /** 設定存在對照表旁邊的同一本帳號狀態裡；前端只鏡射顯示。 */
      ctx.rpc.register("config.read", { input: loose, output: loose }, async () => {
        const active = await activeAccount();
        const current = await needStore().read();
        const config = active?.account.config
          ? sanitizeConfig(active.account.config)
          : current.pendingConfig
            ? sanitizeConfig(current.pendingConfig)
            : null;
        return toJson({ config: config ? { ...config, mapping: active?.account.mapping ?? config.mapping } : null });
      });

      ctx.rpc.register("config.save", { input: loose, output: loose }, async input => {
        const raw = asRecord(input);
        const locale = optString(raw.locale);
        if (locale) setLocale(locale);
        const config = sanitizeConfig(raw.config);
        await saveConfig(config, locale);
        return toJson({ ok: true });
      });

      /**
       * 清掉這本帳號的同步狀態（對照表與配對）。
       *
       * 使用者要求「重新來過」時用。**不刪 Tau 或 iCloud 的任何日程**，
       * 只是讓下一次同步從頭比對。
       */
      ctx.rpc.register("account.reset", { input: loose, output: loose }, async () => {
        needStore().bumpGeneration();
        const active = await activeAccount();
        if (!active) return toJson({ ok: true });
        await needStore().clearAccount(active.id);
        return toJson({ ok: true });
      });
    }

    /** 日曆名稱查詢：拿目前帳號的快取，沒有就回 null。 */
    async function calendarName(href: string): Promise<string | null> {
      const active = await activeAccount();
      return active?.account.calendars?.find(item => item.href === href)?.name ?? null;
    }

    return {
      activate: register,
    };
  },
});

/** 把解析結果給測試用：後台不需要，但型別上留著。 */
export type { CalendarRead, NormalizedEvent, SyncConfig };
export { parseIcs, asRemoteEvents };
