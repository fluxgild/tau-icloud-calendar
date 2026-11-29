/**
 * 前端呼叫後台的薄包裝。
 *
 * 三個職責：把 RPC 的錯誤翻成人話、把回傳值收窄成型別、把「後台還沒授權」
 * 這種狀態跟真正的錯誤分開（前者要顯示授權提示，後者是紅字）。
 *
 * **憑證為什麼在前端**：`context.secrets` 只有渲染進程拿得到，後台是獨立的
 * Node 子進程，`BackendContext` 上沒有 secrets。所以密碼存在 Tau 用系統鑰匙圈
 * 加密的 plugin-secrets.sqlite，由這裡讀出來，開一個一次性 session 交給後台；
 * 後台只把它留在記憶體，進程一結束就沒有了，永遠不落磁碟。
 */
import type { PluginContext } from "@tau/plugins";
import type {
  CalendarRead,
  EventLink,
  NormalizedEvent,
  RemoteCalendar,
  SyncConfig,
} from "../types.js";
import { message } from "./text.js";

const SECRET_PASSWORD = "icloud-app-password";
const SECRET_APPLE_ID = "icloud-apple-id";

export interface BackendStatus {
  /** 帳號已經登記、而且本機有密碼。 */
  configured: boolean;
  appleId: string | null;
  calendars: RemoteCalendar[] | null;
  linkCount: number;
  lastSyncAt: number | null;
  config: SyncConfig | null;
  /** Tau 的安全儲存能不能用（不能就完全無法記住密碼）。 */
  canStoreSecrets: boolean;
  /** 舊版留在磁碟上的明碼密碼還沒搬進安全儲存。 */
  legacyPending: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** 後台沒被授權時 Tau 會丟這個；UI 要顯示「允許自動運行」而不是紅字。 */
export function isBackendUnavailable(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /后台|後台.*(未|沒有|还没)|not.*(authorized|available)|backend/i.test(text);
}

/** 系統安全儲存用不了（主窗口不在、被鎖住、Linux 只有 basic_text）。 */
export class SecretStoreError extends Error {
  constructor(readonly cause?: unknown) {
    super(message("account.secretUnavailable"));
    this.name = "SecretStoreError";
  }
}

/** 本機沒有可用的憑證：使用者要先連線一次。 */
export class NoCredentialError extends Error {
  constructor() {
    super(message("account.needConnect"));
    this.name = "NoCredentialError";
  }
}

export function explain(error: unknown): string {
  if (error instanceof SecretStoreError || error instanceof NoCredentialError) return error.message;
  const text = error instanceof Error ? error.message : String(error);
  // Tau 的 RPC 錯誤會帶前綴，切掉它使用者才看得懂。
  return text.replace(/^插件「[^」]+」的[^：]*：/, "").replace(/^Error:\s*/, "");
}

async function call<T>(context: PluginContext, method: string, input: unknown, signal?: AbortSignal): Promise<T> {
  const value = await context.backend.call(method, input as never, signal ? { signal } : undefined);
  return value as T;
}

/** 後台的 session 是否已經失效（進程被回收、或使用者中途斷開）。 */
function isSessionGone(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /session|会话|會話/i.test(text);
}

async function readSecrets(context: PluginContext): Promise<{ appleId: string; password: string } | null> {
  try {
    const password = await context.secrets.get(SECRET_PASSWORD);
    if (!password) return null;
    const appleId = (await context.secrets.get(SECRET_APPLE_ID)) ?? "";
    return { appleId, password };
  } catch (error) {
    // 不能靜默退回明文：說清楚是安全儲存用不了。
    throw new SecretStoreError(error);
  }
}

async function writeSecrets(context: PluginContext, appleId: string, password: string): Promise<void> {
  try {
    await context.secrets.set(SECRET_APPLE_ID, appleId);
    await context.secrets.set(SECRET_PASSWORD, password);
  } catch (error) {
    throw new SecretStoreError(error);
  }
}

/**
 * 舊版留在磁碟上的明碼密碼：讀出來搬進安全儲存，成功後才讓後台清掉。
 *
 * 順序很重要——先寫進 Secrets、確認成功，才叫後台刪舊檔。反過來的話，
 * 中途失敗就兩邊都沒有了。
 */
export async function adoptLegacy(
  context: PluginContext
): Promise<{ appleId: string; password: string } | null> {
  let payload: { pending: boolean; appleId?: string; password?: string };
  try {
    payload = asRecord(await call<unknown>(context, "legacy.read", null)) as never;
  } catch {
    return null;
  }
  if (payload.pending !== true || !payload.password) return null;
  const appleId = String(payload.appleId ?? "");
  const password = payload.password;
  await writeSecrets(context, appleId, password);
  // 寫進去了才清舊檔；失敗就留著，下次再試。
  await call(context, "legacy.scrub", null).catch(() => undefined);
  return { appleId, password };
}

/** 後台進程內的 session token；進程被回收後會失效，那時重開一次就行。 */
let sessionToken: string | null = null;

async function openSession(context: PluginContext, appleId: string, password: string): Promise<string> {
  const result = asRecord(await call<unknown>(context, "session.open", { appleId, password }));
  const token = String(result.token ?? "");
  if (!token) throw new NoCredentialError();
  sessionToken = token;
  return token;
}

async function ensureSession(context: PluginContext): Promise<string> {
  if (sessionToken) return sessionToken;
  let credentials = await readSecrets(context);
  if (!credentials) credentials = await adoptLegacy(context);
  if (!credentials) throw new NoCredentialError();
  return openSession(context, credentials.appleId, credentials.password);
}

/** 需要憑證的呼叫：自動帶 session；後台重啟導致的失效會重開一次再重試。 */
async function callWithSession<T>(
  context: PluginContext,
  method: string,
  input: unknown,
  signal?: AbortSignal
): Promise<T> {
  const token = await ensureSession(context);
  try {
    return await call<T>(context, method, { ...asRecord(input), session: token }, signal);
  } catch (error) {
    if (!isSessionGone(error)) throw error;
    sessionToken = null;
    const fresh = await ensureSession(context);
    return await call<T>(context, method, { ...asRecord(input), session: fresh }, signal);
  }
}

/** 清掉快取的 token；斷開帳號、換帳號時呼叫。 */
export function resetSession(): void {
  sessionToken = null;
}

/** 這台機器上有沒有存過密碼（不讀出內容）。 */
export async function hasCredential(context: PluginContext): Promise<boolean> {
  try {
    return Boolean(await context.secrets.get(SECRET_PASSWORD));
  } catch {
    return false;
  }
}

/**
 * 安全儲存到底能不能用。
 *
 * 跟 `hasCredential` 分開問：沒存過密碼（回 undefined）與「系統鑰匙圈鎖住／
 * 主窗口不在」（丟錯）是兩件事，介面要顯示的訊息完全不同。
 */
export async function probeSecrets(context: PluginContext): Promise<boolean> {
  try {
    await context.secrets.get(SECRET_PASSWORD);
    return true;
  } catch {
    return false;
  }
}

export const api = {
  status: async (context: PluginContext, signal?: AbortSignal): Promise<BackendStatus> => {
    const result = asRecord(await call<unknown>(context, "status", null, signal));
    const [stored, secretsUsable] = await Promise.all([hasCredential(context), probeSecrets(context)]);
    return {
      configured: result.configured === true && stored,
      appleId: typeof result.appleId === "string" && result.appleId ? result.appleId : null,
      calendars: Array.isArray(result.calendars) ? (result.calendars as RemoteCalendar[]) : null,
      linkCount: Number(result.linkCount) || 0,
      lastSyncAt: typeof result.lastSyncAt === "number" ? result.lastSyncAt : null,
      config: Object.keys(asRecord(result.config)).length ? (result.config as unknown as SyncConfig) : null,
      canStoreSecrets: secretsUsable,
      legacyPending: result.legacyPending === true,
    };
  },

  /**
   * 連線：先讓後台用這組憑證驗一次，成功才存進安全儲存。
   *
   * 存不進去（沒有系統鑰匙圈）就退回未連線狀態——絕不把密碼寫進一般檔案。
   */
  connect: async (context: PluginContext, appleId: string, password: string) => {
    const result = asRecord(await call<unknown>(context, "connect", { appleId, password }));
    const calendars = (Array.isArray(result.calendars) ? result.calendars : []) as RemoteCalendar[];
    // 後台已經驗過連線並登记了帳號，現在才把密碼交給系統鑰匙圈。
    try {
      await writeSecrets(context, appleId, password);
    } catch (error) {
      await call(context, "disconnect", null).catch(() => undefined);
      resetSession();
      throw error;
    }
    sessionToken = typeof result.token === "string" ? result.token : null;
    return { appleId: String(result.appleId ?? appleId), calendars };
  },

  refreshCalendars: async (context: PluginContext) => {
    const result = asRecord(await callWithSession<unknown>(context, "calendars.refresh", null));
    return (Array.isArray(result.calendars) ? result.calendars : []) as RemoteCalendar[];
  },

  /** 斷開：先清安全儲存，再叫後台收掉帳號狀態。 */
  disconnect: async (context: PluginContext) => {
    resetSession();
    await context.secrets.delete(SECRET_PASSWORD).catch(() => undefined);
    await context.secrets.delete(SECRET_APPLE_ID).catch(() => undefined);
    return call<{ ok: boolean }>(context, "disconnect", null);
  },

  /**
   * 讀一段時間內的日程。回傳**每本日曆**的結果。
   *
   * 呼叫端必須看 `ok`：只有 ok 為 true 的日曆才代表「這本真的讀完了」，
   * 其餘一律不能拿來判定日程被刪。
   */
  listEvents: async (
    context: PluginContext,
    input: { calendarHrefs: string[]; startUtcMs: number; endUtcMs: number; timeZone: string },
    signal?: AbortSignal
  ): Promise<{ calendars: CalendarRead[] }> => {
    const result = asRecord(await callWithSession<unknown>(context, "events.list", input, signal));
    const calendars: CalendarRead[] = [];
    for (const item of Array.isArray(result.calendars) ? result.calendars : []) {
      const record = asRecord(item);
      if (typeof record.href !== "string") continue;
      calendars.push({
        href: record.href,
        name: typeof record.name === "string" ? record.name : "",
        ok: record.ok === true,
        events: (Array.isArray(record.events) ? record.events : []) as CalendarRead["events"],
        warnings: Array.isArray(record.warnings) ? record.warnings.map(String) : [],
        failure: typeof record.failure === "string" ? record.failure : null,
      });
    }
    return { calendars };
  },

  // 只回傳 ETag 與位置：ICS 內容對介面沒有用，傳回來只多一份外洩面。
  putEvent: async (
    context: PluginContext,
    input: {
      calendarHref: string;
      href?: string | null;
      etag?: string | null;
      uid?: string;
      tauId?: string;
      event: NormalizedEvent;
    }
  ) => {
    const result = asRecord(await callWithSession<unknown>(context, "events.put", input));
    return {
      href: String(result.href ?? ""),
      etag: typeof result.etag === "string" ? result.etag : null,
      uid: String(result.uid ?? input.uid ?? ""),
    };
  },

  deleteEvent: (context: PluginContext, href: string, etag: string | null) =>
    callWithSession<{ ok: boolean; result?: string }>(context, "events.delete", { href, etag }),

  readLinks: async (context: PluginContext) => {
    const result = asRecord(await call<unknown>(context, "links.read", null));
    const links = asRecord(result.links);
    return {
      links: links as unknown as Record<string, EventLink>,
      lastSyncAt: typeof result.lastSyncAt === "number" ? result.lastSyncAt : null,
      accountId: typeof result.accountId === "string" ? result.accountId : null,
      generation: typeof result.generation === "number" ? result.generation : null,
    };
  },

  /**
   * 存回對照表。
   *
   * 一起帶回開頭讀到的 `accountId` 與 `generation`：同步中途換了帳號或按了斷開時，
   * 後台會拒絕這份資料，而不是把它算到新帳號頭上。
   */
  saveLinks: (
    context: PluginContext,
    links: Record<string, EventLink>,
    guard: { accountId: string | null; generation: number | null }
  ) => call<{ ok: boolean; count: number }>(context, "links.save", { links, ...guard }),

  markSync: (context: PluginContext, at: number) => call<{ ok: boolean }>(context, "lastSync.mark", { at }),

  readConfig: async (context: PluginContext) => {
    const result = asRecord(await call<unknown>(context, "config.read", null));
    const config = asRecord(result.config);
    return Object.keys(config).length ? (config as unknown as SyncConfig) : null;
  },

  // 順便把介面語言帶過去：後台是獨立進程，沒有 env 可以問。
  saveConfig: (context: PluginContext, config: SyncConfig) =>
    call<{ ok: boolean }>(context, "config.save", { config, locale: context.environment.locale }),

  /** 清掉對照表與配對（不刪任何一方的日程）。 */
  resetAccount: (context: PluginContext) => call<{ ok: boolean }>(context, "account.reset", null),
};
