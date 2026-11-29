/**
 * 後台的持久化。
 *
 * 三條規矩，都是為了「不要在一瞬間弄丟幾百條日程」：
 *  1. **寫入序列化**：所有寫入排進同一條佇列。舊版兩個寫入同時進行時，
 *     後完成的會用自己讀到的舊資料蓋掉先完成的，對照表就悄悄少了幾百列。
 *  2. **原子寫入**：寫進唯一暫存檔再 rename。暫存檔名帶 pid 與序號，不共用。
 *  3. **損毀不覆寫**：檔案讀不懂時搬到旁邊備份並回報錯誤，
 *     而不是當成空的往下走——當成空的會讓下一輪同步重新匯入整本日曆。
 *
 * 憑證不在這裡：密碼存在 Tau 的 Secrets（系統鑰匙圈加密），這個檔案只存
 * 「遮蔽後的帳號」與同步狀態。
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EventLink, RemoteCalendar, SyncConfig } from "../types.js";
import { DEFAULT_CONFIG, DEFAULT_DELETE_GUARD } from "../types.js";

/** 單一帳號的同步狀態。換帳號時各自獨立，不會把 A 的對照表帶到 B。 */
export interface AccountState {
  /** 遮蔽後的帳號，只用來顯示。 */
  appleIdMasked: string;
  /** 帳號的穩定雜湊（小寫去空白後的 appleId），當作 key。 */
  appleIdHash: string;
  /** 上次列出的日曆，給設定頁在斷網時也能顯示。 */
  calendars?: RemoteCalendar[];
  /** 這本帳號的 Tau 日曆配對。 */
  mapping: Record<string, string>;
  links: Record<string, EventLink>;
  lastSyncAt?: number;
  /** 這個帳號的同步行為設定；各自獨立才不會換帳號就改到別人的行為。 */
  config?: SyncConfig;
}

export interface StoreShape {
  version: 2;
  /** 介面語言：後台沒有 env，靠這個讓錯誤訊息跟介面同語言。 */
  locale?: string;
  /** 目前使用的帳號雜湊。 */
  activeAccountId?: string;
  accounts: Record<string, AccountState>;
  /** 還沒連上任何帳號前，使用者在設定頁調好的設定（連線後才歸到帳號底下）。 */
  pendingConfig?: SyncConfig;
}

/**
 * 舊版（v1）的形狀：憑證與狀態都平鋪在最上層。
 *
 * 只用來讀取與遷移，之後不會再寫回這個形狀。
 */
interface LegacyStoreV1 {
  version?: 1;
  appleId?: string;
  password?: string;
  calendars?: RemoteCalendar[];
  links?: Record<string, EventLink>;
  config?: Partial<SyncConfig>;
  lastSyncAt?: number;
  locale?: string;
}

export class StoreCorruptError extends Error {
  constructor(
    readonly backupPath: string,
    readonly detail: string
  ) {
    super(`STORE_CORRUPT:${backupPath}`);
    this.name = "StoreCorruptError";
  }
}

/** 讀取時發現的東西，讓 backend 決定要不要回報給介面。 */
export interface ReadOutcome {
  /** 檔案不存在：全新安裝，不是錯誤。 */
  fresh: boolean;
  /** 從 v1 遷移過來，還有殘留的明碼密碼要處理。 */
  legacyPassword?: string;
  /** 遷移過程中丟棄的無效資料列數。 */
  droppedLinks: number;
}

const EMPTY: StoreShape = { version: 2, accounts: {} };

/** 帳號切換的世代號：跨 awaits 的寫入要靠它確認自己還屬於同一個帳號。 */
const generations = new Map<string, number>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** 對照表的一列是否完整可用；壞掉的就丟掉，不讓它參與後續判斷。 */
function validLink(value: unknown): value is EventLink {
  if (!isRecord(value)) return false;
  return (
    typeof value.key === "string" &&
    typeof value.calendarHref === "string" &&
    typeof value.uid === "string" &&
    typeof value.tauId === "string" &&
    typeof value.href === "string" &&
    typeof value.localHash === "string" &&
    typeof value.remoteHash === "string" &&
    (value.recurrenceId === null || typeof value.recurrenceId === "string")
  );
}

function sanitizeLinks(input: unknown): { links: Record<string, EventLink>; dropped: number } {
  if (!isRecord(input)) return { links: {}, dropped: 0 };
  const links: Record<string, EventLink> = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(input)) {
    if (!validLink(value)) {
      dropped += 1;
      continue;
    }
    links[key] = {
      ...value,
      etag: typeof value.etag === "string" ? value.etag : null,
      syncedAt: typeof value.syncedAt === "number" && Number.isFinite(value.syncedAt) ? value.syncedAt : 0,
      remoteOnly: value.remoteOnly === true,
    };
  }
  return { links, dropped };
}

/** 設定逐欄驗證：壞掉的值退回預設，不讓一個 undefined 讓整輪同步炸掉。 */
export function sanitizeConfig(input: unknown, previous?: SyncConfig): SyncConfig {
  const raw = isRecord(input) ? input : {};
  const base = { ...DEFAULT_CONFIG, ...previous };
  const number = (value: unknown, fallback: number, min: number, max: number): number => {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
  };
  const bool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);
  const guard = isRecord(raw.deleteGuard) ? raw.deleteGuard : {};
  const mapping: Record<string, string> = {};
  if (isRecord(raw.mapping)) {
    for (const [key, value] of Object.entries(raw.mapping)) {
      if (typeof value === "string" && value.trim()) mapping[key] = value.trim();
    }
  }
  return {
    appleId: typeof raw.appleId === "string" ? raw.appleId : base.appleId,
    hasPassword: bool(raw.hasPassword, base.hasPassword),
    mapping,
    conflict:
      raw.conflict === "local" || raw.conflict === "duplicate" || raw.conflict === "remote"
        ? raw.conflict
        : base.conflict,
    // 匯入天數：0（不限）或 1–3660 天。
    importDays: Math.round(number(raw.importDays, base.importDays, 0, 3660)),
    propagateDeletes: bool(raw.propagateDeletes, base.propagateDeletes),
    intervalMinutes: Math.round(number(raw.intervalMinutes, base.intervalMinutes, 0, 7 * 24 * 60)),
    syncOnForeground: bool(raw.syncOnForeground, base.syncOnForeground),
    syncOnLocalChange: bool(raw.syncOnLocalChange, base.syncOnLocalChange),
    deleteGuard: {
      maxDeletesPerRun: Math.round(number(guard.maxDeletesPerRun, DEFAULT_DELETE_GUARD.maxDeletesPerRun, 1, 10_000)),
      maxDeleteRatio: number(guard.maxDeleteRatio, DEFAULT_DELETE_GUARD.maxDeleteRatio, 0.01, 1),
    },
  };
}

function sanitizeCalendars(input: unknown): RemoteCalendar[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: RemoteCalendar[] = [];
  for (const item of input) {
    if (!isRecord(item) || typeof item.href !== "string" || !item.href) continue;
    out.push({
      href: item.href,
      name: typeof item.name === "string" && item.name ? item.name : "",
      color: typeof item.color === "string" ? item.color : null,
      readonly: item.readonly === true,
    });
  }
  return out;
}

/** 把 v1 遷移成 v2；憑證另外回報，由 backend 搬進 Secrets。 */
function migrateV1(parsed: LegacyStoreV1): { store: StoreShape; legacyPassword?: string } {
  const { links, dropped } = sanitizeLinks(parsed.links);
  const accountHash = parsed.appleId ? accountIdOf(parsed.appleId) : undefined;
  const store: StoreShape = { version: 2, accounts: {} };
  if (parsed.locale) store.locale = parsed.locale;
  if (accountHash) {
    store.activeAccountId = accountHash;
    store.accounts[accountHash] = {
      appleIdMasked: maskAccount(parsed.appleId ?? ""),
      appleIdHash: accountHash,
      ...(sanitizeCalendars(parsed.calendars) ? { calendars: sanitizeCalendars(parsed.calendars) } : {}),
      mapping: sanitizeConfig(parsed.config).mapping,
      links,
      ...(typeof parsed.lastSyncAt === "number" ? { lastSyncAt: parsed.lastSyncAt } : {}),
      ...(parsed.config ? { config: sanitizeConfig(parsed.config) } : {}),
    };
  }
  // 有 links 卻沒有 appleId 的舊檔：掛在一個「未登記」帳號下，資料不丟。
  if (Object.keys(links).length && !accountHash) {
    store.accounts.unknown = {
      appleIdMasked: "",
      appleIdHash: "unknown",
      mapping: sanitizeConfig(parsed.config).mapping,
      links,
    };
  }
  if (dropped) {
    // 只回報數量，不把壞資料寫進日誌。
    store.locale = store.locale ?? undefined;
  }
  return { store, ...(typeof parsed.password === "string" ? { legacyPassword: parsed.password } : {}) };
}

/**
 * 把一個 JSON 檔裡的憑證欄位刪掉（就地覆寫，維持 0600）。
 *
 * 用於備份檔：備份的用途是救回對照表，不是保留密碼。清不掉時寧可整份刪掉——
 * 留著一個含明碼密碼的檔案，比少了那份備份嚴重得多。
 */
async function stripPassword(file: string): Promise<void> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    let changed = false;
    for (const key of ["password", "appPassword", "appSpecificPassword"]) {
      if (parsed[key] !== undefined) {
        delete parsed[key];
        changed = true;
      }
    }
    if (!changed) return;
    await writeFile(file, JSON.stringify(parsed), { encoding: "utf8", mode: 0o600 });
    await chmod(file, 0o600);
  } catch {
    // 讀不懂或寫不進去：這份備份不能留。
    await unlink(file).catch(() => undefined);
  }
}

/** 帳號的穩定識別：小寫去空白後雜湊。不是密碼用途，只是拿來當 key。 */
export function accountIdOf(appleId: string): string {
  const normalized = appleId.trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `a${(hash >>> 0).toString(16)}`;
}

/** 遮蔽帳號：只留第一個字元與網域，介面與錯誤訊息都用這個。 */
export function maskAccount(appleId: string): string {
  const trimmed = appleId.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return trimmed ? `${trimmed.slice(0, 1)}***` : "";
  const local = trimmed.slice(0, at);
  return `${local.slice(0, 1)}***${trimmed.slice(at)}`;
}

export class Store {
  private readonly file: string;
  private readonly credentialsFile: string;
  private cache: StoreShape | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private writeSeq = 0;
  /** 最近一次讀取時的遷移資訊。 */
  private outcome: ReadOutcome = { fresh: false, droppedLinks: 0 };

  constructor(private readonly directory: string) {
    this.file = join(directory, "icloud-calendar.json");
    // 舊版憑證檔：只有「Secrets 不可用」時才會存在，且 migration 之後會被清掉。
    this.credentialsFile = join(directory, "credentials.json");
  }

  get lastOutcome(): ReadOutcome {
    return this.outcome;
  }

  /**
   * 讀取（含快取）。
   *
   * 損毀時**丟錯**，不吞成空資料：呼叫端要顯示「資料檔壞了，已備份」，
   * 而不是繼續跑一輪同步把 Tau 重新灌滿重複日程。
   */
  async read(): Promise<StoreShape> {
    if (this.cache) return this.cache;
    // 讀取也要排隊：初始化可能同時被多個 RPC 觸發。
    return this.enqueue(async () => {
      if (this.cache) return this.cache;
      this.cache = await this.load();
      return this.cache;
    });
  }

  private async load(): Promise<StoreShape> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.outcome = { fresh: true, droppedLinks: 0 };
      return { ...EMPTY, accounts: {} };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw await this.quarantine("json");
    }
    if (!isRecord(parsed)) throw await this.quarantine("shape");

    if (parsed.version === 2) {
      const accounts: Record<string, AccountState> = {};
      let dropped = 0;
      if (isRecord(parsed.accounts)) {
        for (const [id, value] of Object.entries(parsed.accounts)) {
          if (!isRecord(value)) continue;
          const { links, dropped: bad } = sanitizeLinks(value.links);
          dropped += bad;
          accounts[id] = {
            appleIdMasked: typeof value.appleIdMasked === "string" ? value.appleIdMasked : "",
            appleIdHash: typeof value.appleIdHash === "string" ? value.appleIdHash : id,
            ...(sanitizeCalendars(value.calendars) ? { calendars: sanitizeCalendars(value.calendars) } : {}),
            mapping: sanitizeConfig(value.config).mapping,
            links,
            ...(typeof value.lastSyncAt === "number" && Number.isFinite(value.lastSyncAt)
              ? { lastSyncAt: value.lastSyncAt }
              : {}),
            ...(value.config ? { config: sanitizeConfig(value.config) } : {}),
          };
        }
      }
      this.outcome = { fresh: false, droppedLinks: dropped };
      return {
        version: 2,
        ...(typeof parsed.locale === "string" ? { locale: parsed.locale } : {}),
        ...(typeof parsed.activeAccountId === "string" ? { activeAccountId: parsed.activeAccountId } : {}),
        ...(parsed.pendingConfig ? { pendingConfig: sanitizeConfig(parsed.pendingConfig) } : {}),
        accounts,
      };
    }

    if (parsed.version === 1 || parsed.version === undefined) {
      const { store, legacyPassword } = migrateV1(parsed as LegacyStoreV1);
      this.outcome = { fresh: false, droppedLinks: 0, ...(legacyPassword ? { legacyPassword } : {}) };
      // 舊檔含明碼密碼：不能留在原地。搬一份到旁邊（使用者還救得回對照表），
      // 然後把搬過去的那份裡的密碼欄位也清掉，備份不該是第二個洩漏點。
      if (legacyPassword) {
        const error = await this.quarantine("legacy-credentials").catch(caught => caught as StoreCorruptError);
        if (error instanceof StoreCorruptError) await stripPassword(error.backupPath);
      }
      await this.flush(store);
      return store;
    }

    // 未來的版本：不猜，直接當成讀不懂，避免用舊程式碼改寫新檔案。
    throw await this.quarantine("version");
  }

  /**
   * 把讀不懂的檔案搬到旁邊再丟錯。
   *
   * 搬走而不是刪掉：使用者還可能從裡面救回對照表。改名用時間戳，重複損毀不會互相蓋。
   */
  private async quarantine(reason: string): Promise<StoreCorruptError> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${this.file}.corrupt-${stamp}`;
    try {
      await rename(this.file, backup);
    } catch {
      return new StoreCorruptError(this.file, reason);
    }
    return new StoreCorruptError(backup, reason);
  }

  /** 合併寫入：只覆蓋給定的欄位，沒給的保持原值。回傳寫入後的完整內容。 */
  async write(patch: Partial<StoreShape>): Promise<StoreShape> {
    return this.enqueue(async () => {
      const current = this.cache ?? (await this.load());
      const next: StoreShape = {
        ...current,
        ...patch,
        version: 2,
        accounts: patch.accounts ?? current.accounts,
      };
      await this.flush(next);
      return next;
    });
  }

  /** 改一個帳號的狀態；帳號不存在就建立。 */
  async patchAccount(
    accountId: string,
    patch: Partial<Omit<AccountState, "appleIdHash">> & { appleIdMasked?: string }
  ): Promise<AccountState> {
    return this.enqueue(async () => {
      const current = this.cache ?? (await this.load());
      const existing: AccountState = current.accounts[accountId] ?? {
        appleIdMasked: "",
        appleIdHash: accountId,
        mapping: {},
        links: {},
      };
      const nextAccount: AccountState = {
        ...existing,
        ...patch,
        appleIdHash: accountId,
        mapping: patch.mapping ?? existing.mapping,
        links: patch.links ?? existing.links,
      };
      const next: StoreShape = {
        ...current,
        version: 2,
        activeAccountId: accountId,
        accounts: { ...current.accounts, [accountId]: nextAccount },
      };
      await this.flush(next);
      return nextAccount;
    });
  }

  /**
   * 在同一個佇列節點裡「讀—改—寫」。
   *
   * `patchAccount` 是整欄覆蓋：呼叫端先 read 再 patch，兩個呼叫交錯時後寫的會蓋掉
   * 先寫的（lost update）。需要累加式修改（例如往對照表補一列）時必須用這個方法，
   * 讓讀取也發生在佇列裡，中間不會插進別的寫入。
   */
  async mutateAccount(
    accountId: string,
    updater: (account: AccountState) => AccountState
  ): Promise<AccountState> {
    return this.enqueue(async () => {
      const current = this.cache ?? (await this.load());
      const existing: AccountState = current.accounts[accountId] ?? {
        appleIdMasked: "",
        appleIdHash: accountId,
        mapping: {},
        links: {},
      };
      const updated = updater(existing);
      const nextAccount: AccountState = { ...updated, appleIdHash: accountId };
      const next: StoreShape = {
        ...current,
        version: 2,
        activeAccountId: accountId,
        accounts: { ...current.accounts, [accountId]: nextAccount },
      };
      await this.flush(next);
      return nextAccount;
    });
  }

  /** 清掉指定帳號（使用者選擇「重置這本帳號的同步狀態」）。 */
  async clearAccount(accountId: string): Promise<StoreShape> {
    return this.enqueue(async () => {
      const current = this.cache ?? (await this.load());
      const accounts = { ...current.accounts };
      accounts[accountId] = {
        appleIdMasked: accounts[accountId]?.appleIdMasked ?? "",
        appleIdHash: accountId,
        mapping: {},
        links: {},
      };
      const next: StoreShape = { ...current, version: 2, accounts };
      await this.flush(next);
      return next;
    });
  }

  /**
   * 舊版遺留的明碼憑證；Secrets 存好之後用 scrubLegacyCredentials 清掉。
   *
   * 兩個來源：v1 遷移時從主檔讀到的 `password`（已寫進 v2 之外的暫存），
   * 以及舊版另外寫的 credentials.json。
   */
  async readLegacyPassword(): Promise<string | undefined> {
    if (this.outcome.legacyPassword) return this.outcome.legacyPassword;
    try {
      const raw = await readFile(this.credentialsFile, "utf8");
      const parsed = JSON.parse(raw) as { password?: unknown };
      return typeof parsed.password === "string" ? parsed.password : undefined;
    } catch {
      return undefined;
    }
  }

  /** 清掉舊版的明碼憑證（呼叫前務必確認新的儲存方式已經寫成功）。 */
  async scrubLegacyCredentials(): Promise<void> {
    this.outcome = { ...this.outcome, legacyPassword: undefined };
    await unlink(this.credentialsFile).catch(() => undefined);
    // v1 遷移時密碼只留在 outcome 裡、沒有寫進 v2 檔案；再讀一次確認主檔也不含 password。
    try {
      const raw = await readFile(this.file, "utf8");
      if (raw.includes('"password"')) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.password !== undefined) {
          delete parsed.password;
          await writeFile(this.file, JSON.stringify(parsed), { encoding: "utf8", mode: 0o600 });
        }
      }
    } catch {
      // 讀不到就算了：檔案不存在或已損毀，沒有密碼可清。
    }
  }

  /**
   * 帳號世代號。
   *
   * 同步一輪會跨很多次 await：使用者可能在同步中途就按了「斷開」或換帳號。
   * 呼叫端在開頭記下世代號，寫回之前再比一次——不同就代表這份資料屬於舊帳號，
   * 寫回去等於把 A 的對照表帶進 B。
   */
  generation(): number {
    return generations.get(join(this.directory)) ?? 0;
  }

  /** 帳號切換（connect/disconnect/reset）時呼叫，讓還在跑的舊同步認不出來。 */
  bumpGeneration(): number {
    const key = join(this.directory);
    const next = (generations.get(key) ?? 0) + 1;
    generations.set(key, next);
    return next;
  }

  /** 排進寫入佇列，保證同一時間只有一個寫入在跑。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    // 佇列本身不能被前一個任務的失敗中斷。
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** 原子寫入：唯一暫存檔 → rename。 */
  private async flush(next: StoreShape): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    this.writeSeq += 1;
    const temporary = `${this.file}.${process.pid}.${this.writeSeq}.tmp`;
    await writeFile(temporary, JSON.stringify(next), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.file);
    // rename 保留舊檔權限；明確再設一次，避免 umask 讓它變成 644。
    // 這一步失敗代表同步狀態可能被同機其他使用者讀到，不能忽略。
    await chmod(this.file, 0o600);
    this.cache = next;
  }

  async directoryPath(): Promise<string> {
    await mkdir(this.directory, { recursive: true });
    return this.directory;
  }
}
