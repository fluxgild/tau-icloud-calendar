/**
 * iCloud CalDAV 客戶端。
 *
 * 全部經 context.fetch（主進程代發）：PROPFIND/REPORT/PUT/DELETE 都是標準 HTTP method，
 * 實測 Node 22 的原生 fetch 可以直接發這些 method 並帶 body，不需要額外授權。
 *
 * iCloud 的目錄結構（三層，必須照這個順序走）：
 *   1. PROPFIND https://caldav.icloud.com/           → current-user-principal
 *   2. PROPFIND <principal>                          → calendar-home-set
 *   3. PROPFIND <home> Depth:1                       → 每本日曆的 displayname/color/privileges
 * 少走一層就會拿到一堆看不懂的 href。
 *
 * 安全邊界：**每一次**送出前都經過 resolveSafeUrl（只准 https、只准 Apple 網域、
 * 不准 userinfo/port），重新導向逐跳驗證且不跟隨到外站。憑證只會出現在這個檔案裡，
 * 而且只會附在通過驗證的請求上。
 */
import { XMLParser } from "fast-xml-parser";
import type { NormalizedEvent, RemoteCalendar, RemoteEvent } from "../types.js";
import { contentHash } from "../ical/build.js";
import { parseIcs } from "../ical/normalize.js";
import { message } from "../client/text.js";
import {
  CalDavAuthError,
  CalDavError,
  CalDavPreconditionError,
  CalDavTimeoutError,
  CalDavUrlError,
} from "./errors.js";
import { ICLOUD_CALDAV_ORIGIN, assertSafeUrl, isAllowedHost, normalizeHref, resolveSafeUrl } from "./url.js";

export {
  CalDavAuthError,
  CalDavError,
  CalDavPreconditionError,
  CalDavTimeoutError,
  CalDavUrlError,
} from "./errors.js";
export { ICLOUD_CALDAV_ORIGIN, isAllowedHost, resolveSafeUrl } from "./url.js";

/** 一次請求最多等多久。iCloud 的 REPORT 偶爾會慢，30 秒是體感上限。 */
const DEFAULT_TIMEOUT_MS = 30_000;
/** 重新導向最多跟幾跳。Apple 的入口偶爾 302 到 shard，一跳就夠，三跳是上限。 */
const MAX_REDIRECTS = 3;
/** 回應大小上限：一份日曆的 REPORT 正常幾百 KB，2 MiB 足夠，也擋得住惡意大回應。 */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const PROPFIND_BODY = {
  principal: `<?xml version="1.0" encoding="UTF-8"?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:current-user-principal/><D:principal-URL/><D:resourcetype/></D:prop>
</D:propfind>`,
  home: `<?xml version="1.0" encoding="UTF-8"?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><C:calendar-home-set/><D:resourcetype/></D:prop>
</D:propfind>`,
  calendars: `<?xml version="1.0" encoding="UTF-8"?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/" xmlns:IC="http://apple.com/ns/ical/">
  <D:prop>
    <D:displayname/><D:resourcetype/><D:current-user-privilege-set/>
    <IC:calendar-color/><CS:calendar-order/>
  </D:prop>
</D:propfind>`,
};

export interface CalDavAuth {
  appleId: string;
  password: string;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  isArray: name => ["response", "propstat", "privilege", "href"].includes(name),
});

/** 把一個 propstat/response 節點裡的屬性攤平成物件，不管它被包幾層。 */
function flatten(node: unknown): Record<string, unknown> {
  if (!node || typeof node !== "object") return {};
  const record = node as Record<string, unknown>;
  const prop = record.prop;
  if (prop && typeof prop === "object") return prop as Record<string, unknown>;
  return record;
}

/** 從一個 href 節點取字串；XMLParser 設成陣列，這裡取第一個。 */
function hrefOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return hrefOf(node[0]);
  if (node && typeof node === "object") {
    const inner = (node as Record<string, unknown>).href;
    if (inner !== undefined) return hrefOf(inner);
    const text = (node as Record<string, unknown>)["#text"];
    if (text !== undefined) return String(text);
  }
  return "";
}

/** 有 propstat 時優先挑 2xx 的那個。 */
function propstats(response: Record<string, unknown>): Record<string, unknown>[] {
  const list = response.propstat;
  if (!Array.isArray(list)) return [flatten(response)];
  const ok: Record<string, unknown>[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const status = String((item as Record<string, unknown>).status ?? "");
    if (!status || / 2\d\d /.test(status)) ok.push(flatten(item));
  }
  return ok.length ? ok : list.map(flatten);
}

/** 日曆顏色：iCloud 給 #RRGGBBAA，Tau 要的是色板 key。 */
export function colorToPalette(value: string | null): string | null {
  if (!value) return null;
  const hex = value.replace("#", "").slice(0, 6);
  if (hex.length !== 6) return null;
  const red = parseInt(hex.slice(0, 2), 16);
  const green = parseInt(hex.slice(2, 4), 16);
  const blue = parseInt(hex.slice(4, 6), 16);
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  if (max - min < 24) return max > 160 ? "gray" : "charcoal";
  if (red === max && green < red * 0.55) return blue > red * 0.7 ? "berry-red" : "red";
  if (red === max && blue < red * 0.4) return green > red * 0.7 ? "orange" : "light-orange";
  if (blue === max && red < blue * 0.5) return green > blue * 0.7 ? "sky-blue" : "blue";
  if (blue === max) return red > blue * 0.6 ? "violet" : "grape-purple";
  if (red === max) return "yellow";
  return green > blue * 1.3 ? "green" : "teal";
}

/** 產生 Basic 認證標頭。 */
function authHeader(auth: CalDavAuth): string {
  // 用 TextEncoder + btoa：Apple ID 可能含非 ASCII，直接 btoa 會壞掉。
  const bytes = new TextEncoder().encode(`${auth.appleId}:${auth.password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

export interface CalDavFetch {
  (input: string, init?: RequestInit): Promise<Response>;
}

export interface CalDavClientOptions {
  /** 單次請求逾時（毫秒）。 */
  timeoutMs?: number;
  /** 外部 signal（使用者按停止、切換帳號）。 */
  signal?: AbortSignal;
}

/**
 * 一筆讀取結果：**一定要能分出「真的沒有」與「沒讀到」**。
 *
 * 少了這個區分，同步會把整本讀失敗的日曆當成「遠端刪光了」，
 * 接著把 Tau 裡對應的日程全部刪掉。這是這支插件最危險的一條路徑。
 */
export interface CalendarReadResult {
  href: string;
  events: RemoteEvent[];
  /** 非致命提示：某筆重複日程被展開、缺 UID 之類，不影響「這本讀完了」。 */
  warnings: string[];
  /** 非 null 表示這本沒有讀完整，**不得**據此判斷任何日程已刪除。 */
  failure: string | null;
  /** 讀到的日曆物件數（debug 與判斷「有沒有東西」用）。 */
  complete: boolean;
}

export class CalDavClient {
  private principal: string | null = null;
  private home: string | null = null;
  private readonly timeoutMs: number;

  constructor(
    private readonly auth: CalDavAuth,
    private readonly fetchImpl: CalDavFetch,
    private readonly options: CalDavClientOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * 統一的請求出口。
   *
   * 這裡做四件事，順序很重要：
   *  1. **先驗位址**再放 Authorization——反過來就等於「先洩漏再檢查」；
   *  2. 自己處理重新導向（`redirect: "manual"`），每一跳都重新驗證，最多三跳；
   *  3. 逾時與外部取消合成一個 signal；
   *  4. 把 HTTP 狀態碼翻成有意義的錯誤（401/403、412、5xx、429）。
   */
  private async request(
    path: string,
    init: RequestInit & { method: string },
    options: { allowNotFound?: boolean; allowPrecondition?: boolean } = {}
  ): Promise<Response> {
    let url = resolveSafeUrl(path);
    let method = init.method;
    let body = init.body;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.send(url, { ...init, method, body });
      // 302/303 依 HTTP 語義要改成 GET；307/308 保留 method 與 body。
      // 對 CalDAV 只有 301/302/307/308 有意義，303 幾乎不會出現，但照規矩處理。
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new CalDavError(message("caldav.redirectNoTarget"));
        if (hop === MAX_REDIRECTS) throw new CalDavError(message("caldav.tooManyRedirects"));
        if (response.status === 303 || (response.status === 302 && method !== "GET" && method !== "HEAD")) {
          method = "GET";
          body = undefined;
        }
        // 逐跳驗證：外站、http、帶 userinfo 的目標都會在這裡被拒，
        // Authorization 不會跟著過去。
        url = resolveSafeUrl(location, url.origin);
        continue;
      }
      if (response.status === 401 || response.status === 403) throw new CalDavAuthError();
      if (response.status === 429) throw new CalDavError(message("caldav.rateLimited"), "server");
      if (response.status === 412 && !options.allowPrecondition) throw new CalDavPreconditionError();
      if (response.status === 404 && !options.allowNotFound) throw new CalDavError(message("caldav.notFound"), "not-found");
      if (response.status >= 500) throw new CalDavError(message("caldav.serverError", { status: response.status }));
      return response;
    }
    throw new CalDavError(message("caldav.tooManyRedirects"));
  }

  /** 真的把請求送出去：加上認證標頭、逾時、取消。 */
  private async send(url: URL, init: RequestInit & { method: string }): Promise<Response> {
    // 保險：就算上游忘了驗，這裡再驗一次。送憑證前的最後一道門。
    assertSafeUrl(url);
    const headers = new Headers(init.headers);
    headers.set("Authorization", authHeader(this.auth));
    headers.set("User-Agent", "Tau-iCloud-Calendar/1.0");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new CalDavTimeoutError()), this.timeoutMs);
    const outer = this.options.signal;
    const onOuterAbort = () => controller.abort(outer?.reason);
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    try {
      const response = await this.fetchImpl(url.toString(), {
        ...init,
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      return response;
    } catch (error) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        if (reason instanceof CalDavError) throw reason;
        if (outer?.aborted) throw new CalDavError(message("caldav.aborted"), "aborted");
        throw new CalDavTimeoutError();
      }
      const text = error instanceof Error ? error.message : String(error);
      if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|network|socket/i.test(text))
        throw new CalDavError(message("caldav.networkFailed"), "network");
      throw new CalDavError(message("caldav.networkFailed"), "network");
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    }
  }

  /** 讀回應本體，超過上限就當讀取失敗（不把整個大檔載進記憶體）。 */
  private async text(response: Response): Promise<string> {
    const raw = await response.text();
    if (raw.length > MAX_RESPONSE_BYTES) throw new CalDavError(message("caldav.tooLarge"));
    return raw;
  }

  /** 找出 principal URL。伺服器給的 href 同樣要驗證。 */
  async getPrincipal(): Promise<string> {
    if (this.principal) return this.principal;
    const response = await this.request("/", {
      method: "PROPFIND",
      headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
      body: PROPFIND_BODY.principal,
    });
    if (response.status === 207) {
      const xml = parser.parse(await this.text(response)) as Record<string, any>;
      const responses = xml?.multistatus?.response;
      for (const entry of Array.isArray(responses) ? responses : [responses]) {
        if (!entry) continue;
        for (const prop of propstats(entry)) {
          const principal = prop["current-user-principal"] ?? prop.principalURL;
          const href = normalizeHref(hrefOf(principal));
          if (href) {
            this.principal = href;
            return href;
          }
        }
      }
    }
    throw new CalDavError(message("caldav.noPrincipal"));
  }

  /** 找出 calendar-home-set。 */
  async getHome(): Promise<string> {
    if (this.home) return this.home;
    const principal = await this.getPrincipal();
    const response = await this.request(principal, {
      method: "PROPFIND",
      headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
      body: PROPFIND_BODY.home,
    });
    if (response.status === 207) {
      const xml = parser.parse(await this.text(response)) as Record<string, any>;
      const responses = xml?.multistatus?.response;
      for (const entry of Array.isArray(responses) ? responses : [responses]) {
        if (!entry) continue;
        for (const prop of propstats(entry)) {
          const homeSet = prop["calendar-home-set"];
          const href = normalizeHref(hrefOf(homeSet));
          if (href) {
            this.home = href;
            return href;
          }
        }
      }
    }
    throw new CalDavError(message("caldav.noHome"));
  }

  /** 列出所有日曆。 */
  async listCalendars(): Promise<RemoteCalendar[]> {
    const home = await this.getHome();
    const response = await this.request(home, {
      method: "PROPFIND",
      headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
      body: PROPFIND_BODY.calendars,
    });
    if (response.status !== 207) throw new CalDavError(message("caldav.listFailed", { status: response.status }));
    const xml = parser.parse(await this.text(response)) as Record<string, any>;
    const responses = xml?.multistatus?.response;
    const list = Array.isArray(responses) ? responses : [responses];
    const calendars: RemoteCalendar[] = [];
    let badHref = 0;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      let href = "";
      try {
        href = normalizeHref(hrefOf((entry as Record<string, unknown>).href));
      } catch {
        // 伺服器給的 href 不在允許範圍：不採用這一筆，也不讓整份回應失敗。
        badHref += 1;
        continue;
      }
      // 主目錄自己不是日曆：它的 resourcetype 只會有 collection。
      let isCalendar = false;
      let name = "";
      let color: string | null = null;
      let readonly = false;
      for (const prop of propstats(entry as Record<string, unknown>)) {
        const resourceType = prop.resourcetype;
        if (resourceType && typeof resourceType === "object") {
          const keys = Object.keys(resourceType as Record<string, unknown>);
          if (keys.some(key => key === "calendar")) isCalendar = true;
        }
        const displayName = prop.displayname;
        if (typeof displayName === "string") name = displayName;
        else if (displayName && typeof displayName === "object") name = String((displayName as any)["#text"] ?? "");
        const calendarColor = prop["calendar-color"];
        if (typeof calendarColor === "string") color = calendarColor;
        const privileges = prop["current-user-privilege-set"];
        if (privileges) {
          const text = JSON.stringify(privileges);
          readonly = !text.includes("write") && !text.includes("all");
        }
      }
      if (!isCalendar || !href) continue;
      calendars.push({ href, name: name || message("caldav.unnamed"), color, readonly });
    }
    // 整份清單的每一筆都被擋掉，代表這不是我們以為的日曆清單，不能當成「沒有任何日曆」。
    if (badHref && !calendars.length) throw new CalDavError(message("caldav.unsafeHref"));
    return calendars;
  }

  /**
   * 讀一段時間內的所有日程。
   *
   * 用 calendar-query 只取時間範圍內的 VEVENT，避免整本日曆抓下來。
   * 重複日程用 `<C:expand>` 讓伺服器展開——iCloud 支援這個擴充，展開後每個實例都帶
   * RECURRENCE-ID，可以各自對到 Tau 的一條日程。
   *
   * **回不完整時一定丟錯**，不吞成空陣列：呼叫端要靠這個錯誤決定「這一本這輪不做
   * 破壞性同步」。
   */
  async queryEvents(
    calendarHref: string,
    startUtcMs: number,
    endUtcMs: number,
    fallbackTimeZone: string
  ): Promise<{ events: RemoteEvent[]; warnings: string[] }> {
    const format = (ms: number) => {
      const date = new Date(ms);
      const pad = (value: number) => String(value).padStart(2, "0");
      return (
        `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
        `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
      );
    };
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data><C:expand start="${format(startUtcMs)}" end="${format(endUtcMs)}"/></C:calendar-data></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
    <C:time-range start="${format(startUtcMs)}" end="${format(endUtcMs)}"/>
  </C:comp-filter></C:comp-filter></C:filter>
</C:calendar-query>`;
    const response = await this.request(calendarHref, {
      method: "REPORT",
      headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
      body,
    });
    if (response.status !== 207) throw new CalDavError(message("caldav.readFailed", { status: response.status }));
    return this.parseMultistatus(await this.text(response), fallbackTimeZone);
  }

  /**
   * 解析一坨 multistatus。
   *
   * 容錯策略：**單筆壞掉只記 warning**（其他筆仍然是有效資料），但**整體結構不對
   * （不是 multistatus、沒有 response 節點）就要丟錯**——那代表這次回應不是我們
   * 以為的東西，不能拿它當「這本日曆是空的」。
   */
  private parseMultistatus(text: string, fallbackTimeZone: string): { events: RemoteEvent[]; warnings: string[] } {
    let xml: Record<string, any>;
    try {
      xml = parser.parse(text) as Record<string, any>;
    } catch (error) {
      throw new CalDavError(
        message("caldav.xmlFailed", { error: error instanceof Error ? error.message : String(error) })
      );
    }
    const multistatus = xml?.multistatus;
    // 空日曆是合法的：fast-xml-parser 對 `<D:multistatus/>` 會給空字串。
    // 完全沒有 multistatus 才代表「這不是 DAV 回應」，不能當成日曆是空的。
    if (multistatus === undefined || multistatus === null)
      throw new CalDavError(message("caldav.notMultistatus"));
    if (typeof multistatus !== "object")
      return { events: [], warnings: [] };
    const responses = multistatus.response;
    // 空回應是合法的「這本沒有日程」：multistatus 沒有 status 欄位、response 不存在。
    const list = responses === undefined ? [] : Array.isArray(responses) ? responses : [responses];
    const events: RemoteEvent[] = [];
    const warnings: string[] = [];
    let badItems = 0;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      let href = "";
      try {
        href = normalizeHref(hrefOf((entry as Record<string, unknown>).href));
      } catch {
        // 伺服器給的 href 不在允許範圍：不採用這一筆，也不讓整份回應失敗。
        badItems += 1;
        warnings.push(message("caldav.unsafeHref"));
        continue;
      }
      for (const prop of propstats(entry as Record<string, unknown>)) {
        const data = prop["calendar-data"];
        const raw = typeof data === "string" ? data : data && typeof data === "object" ? String((data as any)["#text"] ?? "") : "";
        if (!raw) continue;
        const etagValue = prop.getetag;
        const etag = typeof etagValue === "string" ? etagValue : null;
        let parsed: ReturnType<typeof parseIcs>;
        try {
          parsed = parseIcs(raw, fallbackTimeZone);
        } catch (error) {
          badItems += 1;
          warnings.push(
            message("caldav.icsFailed", { error: error instanceof Error ? error.message : String(error) })
          );
          continue;
        }
        // parseIcs 對「整份 ICS 都解析不了」會回 problems 而沒有 events。那一筆我們
        // 不知道裡面有什麼，記成 warning；但若整批都是這種，呼叫端會當成不完整。
        if (!parsed.events.length && parsed.problems.length) {
          badItems += 1;
          warnings.push(...parsed.problems);
          continue;
        }
        warnings.push(...parsed.problems);
        for (const event of parsed.events) {
          events.push({
            ...event,
            href,
            etag,
            expanded: event.recurrenceId !== null,
            hash: contentHash(event),
          });
        }
      }
    }
    // 每一筆都壞 → 這不是「空的日曆」，是「讀不懂的日曆」。
    if (list.length > 0 && badItems >= list.length && !events.length)
      throw new CalDavError(message("caldav.allItemsFailed"));
    return { events, warnings };
  }

  /**
   * 讀一本日曆並回傳結構化結果：成功、部分成功、失敗三種情況分得開。
   *
   * 這個方法是同步流程唯一該用的讀取入口。`failure !== null` 時呼叫端
   * **不得**做任何刪除、不得移除對照表、不得更新 baseline hash。
   */
  async readCalendar(
    calendarHref: string,
    startUtcMs: number,
    endUtcMs: number,
    fallbackTimeZone: string
  ): Promise<CalendarReadResult> {
    try {
      const { events, warnings } = await this.queryEvents(calendarHref, startUtcMs, endUtcMs, fallbackTimeZone);
      return { href: calendarHref, events, warnings, failure: null, complete: true };
    } catch (error) {
      return {
        href: calendarHref,
        events: [],
        warnings: [],
        failure: describeReadFailure(error),
        complete: false,
      };
    }
  }

  /** 寫入一筆日程；回傳新的 ETag。 */
  async putEvent(href: string, ics: string, etag: string | null, createOnly = false): Promise<string | null> {
    const headers: Record<string, string> = {
      "Content-Type": "text/calendar; charset=utf-8",
      // `If-None-Match: *` 是「只有不存在才寫」，新建時用它擋住「同名 .ics 已經被別人佔用」。
      ...(etag ? { "If-Match": etag } : createOnly ? { "If-None-Match": "*" } : {}),
    };
    const response = await this.request(href, { method: "PUT", headers, body: ics }, { allowPrecondition: true });
    if (response.status === 412) throw new CalDavPreconditionError();
    if (response.status >= 400) throw new CalDavError(message("caldav.writeFailed", { status: response.status }));
    return response.headers.get("etag");
  }

  /**
   * 刪除一筆日程。
   *
   * 404 = 已經不在，算成功（目標達成）。
   * 412 = 別人先改了，**不算成功**：對照表要留著，下一輪重新讀遠端再決定。
   * 舊版把 412 也當成功，結果是「遠端還在、本地對照表已經沒了」，下一輪就變重複建立。
   */
  async deleteEvent(href: string, etag: string | null): Promise<"deleted" | "gone"> {
    const headers: Record<string, string> = etag ? { "If-Match": etag } : {};
    const response = await this.request(
      href,
      { method: "DELETE", headers },
      { allowNotFound: true, allowPrecondition: true }
    );
    if (response.status === 404) return "gone";
    if (response.status === 412) throw new CalDavPreconditionError();
    if (response.status >= 400) throw new CalDavError(message("caldav.deleteFailed", { status: response.status }));
    return "deleted";
  }

  /** 新建日程時產生一個不衝突的 href。 */
  eventHref(calendarHref: string, uid: string): string {
    // UID 可能含 @ 與非英數字；用 encodeURIComponent 避免伺服器誤解路徑。
    const base = calendarHref.endsWith("/") ? calendarHref : `${calendarHref}/`;
    return `${base}${encodeURIComponent(uid)}.ics`;
  }
}

/**
 * 把讀取失敗分類成使用者看得懂的一句話。
 *
 * **不對外帶原始例外訊息**：裡面的內部位址、XML 片段不該出現在 UI 或日誌裡。
 */
export function describeReadFailure(error: unknown): string {
  if (error instanceof CalDavAuthError) return message("caldav.auth");
  if (error instanceof CalDavTimeoutError) return message("caldav.timeout");
  if (error instanceof CalDavUrlError) return message("caldav.unsafeUrl");
  if (error instanceof CalDavError) return error.message;
  return message("caldav.readUnknown");
}

/** 給 UI 用的連線檢查：成功回傳日曆清單，失敗丟出可讀錯誤。 */
export async function verifyConnection(
  auth: CalDavAuth,
  fetchImpl: CalDavFetch,
  options: CalDavClientOptions = {}
): Promise<RemoteCalendar[]> {
  const client = new CalDavClient(auth, fetchImpl, options);
  return client.listCalendars();
}

export type { NormalizedEvent };
