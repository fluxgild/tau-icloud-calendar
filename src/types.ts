/**
 * 同步的共用型別。
 *
 * 三層分工：
 *  - RemoteEvent：CalDAV 那邊的一個 VEVENT（已正規化成 UTC 毫秒）；
 *  - LocalEvent：Tau 這邊的一條日程（同樣正規化）；
 *  - EventLink：兩者的對照表，靠它判斷「哪一邊改了」。
 *
 * 正規化是關鍵：兩邊的原始形狀差很多（一邊是 ICS 文字、一邊是 ISO 字串＋IANA 時區），
 * 只有先換成同一個可比對的形狀，才能用 hash 判斷有沒有變。
 */

/**
 * 刪除保護：一輪同步最多容許刪掉幾條日程。
 *
 * 為什麼要有這個：判斷「遠端刪了」的唯一依據是「這次沒讀到它」。只要讀取曾經不完整
 * （逾時、401、解析失敗、分頁沒讀完），所有沒讀到的日程都會被當成已刪除。
 * 0 表示不限制，但介面上不會提供 0 以外的輕鬆修改入口。
 */
export interface DeleteGuard {
  /** 一輪同步最多刪幾條；超過就整本日曆停下來，等使用者確認。 */
  maxDeletesPerRun: number;
  /** 一輪同步刪除比例上限（0–1）；例如 0.3 表示刪掉三成以上就停。 */
  maxDeleteRatio: number;
}

/** 使用者可調的同步設定。 */
export interface SyncConfig {
  /** 顯示用的 Apple ID（遮蔽後）；後台不保存明文密碼。 */
  appleId: string;
  /** 是否已有可用憑證（由 Secrets 或舊版檔案提供）。 */
  hasPassword: boolean;
  /** 每個 Tau 日曆對應到哪本 iCloud 日曆；key 是 Tau 日曆 id。 */
  mapping: Record<string, string>;
  /** 衝突時誰贏。 */
  conflict: "remote" | "local" | "duplicate";
  /** 匯入時只看最近幾天；0 表示不限制。 */
  importDays: number;
  /** 同步時要不要把 Tau 端刪掉的日程也從 iCloud 刪掉。 */
  propagateDeletes: boolean;
  /** 排程同步的間隔（分鐘）；0 表示不定時同步。 */
  intervalMinutes: number;
  /** 回到 Tau（或剛開啟 Tau）時要不要同步一次。 */
  syncOnForeground: boolean;
  /** 在 Tau 改動日程後，等使用者停手幾秒就推上去。 */
  syncOnLocalChange: boolean;
  /** 刪除保護門檻。 */
  deleteGuard: DeleteGuard;
}

/** iCloud 上一本日曆。 */
export interface RemoteCalendar {
  /** 伺服器路徑，例如 /123456789/calendars/work/ */
  href: string;
  name: string;
  color: string | null;
  /** true 表示這本日曆是唯讀（CalendarServer 的 privileges 判定）。 */
  readonly: boolean;
}

/** 正規化後的一個日程。 */
export interface NormalizedEvent {
  /** iCalendar UID；重複日程的每一次會加上 recurrenceId 組成複合鍵。 */
  uid: string;
  /** 重複日程的這一刻，例如 20261201T020000Z；非重複日程為 null。 */
  recurrenceId: string | null;
  summary: string;
  description: string;
  location: string;
  /** 全天用 true，此時 startUtcMs/endUtcMs 是當天零點的毫秒（僅作排序用）。 */
  allDay: boolean;
  startUtcMs: number;
  endUtcMs: number;
  /** 全天日程的日期，YYYY-MM-DD；end 不含當天。 */
  startDate: string;
  endDate: string;
  /** IANA 時區名稱；全天或浮動時間為 undefined。 */
  startTimeZone?: string;
  endTimeZone?: string;
  /** 提醒，單位是「開始時刻減提醒時刻」的毫秒。 */
  alarms: number[];
  /**
   * 這一筆含有 Tau 表達不了、來回一次就會被沖掉的欄位
   * （RRULE、ATTENDEE、ORGANIZER、其他與會者資料）。
   *
   * 有這個標記的日程只做「讀取」，不回寫遠端：寫回去等於用一份殘缺的 ICS
   * 覆蓋掉與會者、重複規則。
   */
  lossy?: boolean;
}

/** 從 CalDAV 取得的一筆日程，比 NormalizedEvent 多出伺服器資訊。 */
export interface RemoteEvent extends NormalizedEvent {
  /** 伺服器路徑，PUT/DELETE 都靠它。 */
  href: string;
  /** 版本標記；下次寫入時用 If-Match 防止蓋掉別人的修改。 */
  etag: string | null;
  /** 這筆是否來自重複日程的展開；展開的實例只做單向同步。 */
  expanded: boolean;
  /** 原始 ICS 的 hash，用來判斷遠端有沒有變。 */
  hash: string;
}

/** 對照表的一列。 */
export interface EventLink {
  /** 複合鍵：`${calendarHref}|${uid}`，重複實例再加 `|${recurrenceId}`。 */
  key: string;
  calendarHref: string;
  uid: string;
  recurrenceId: string | null;
  /** Tau 那邊的日程 id。 */
  tauId: string;
  /** 遠端路徑。 */
  href: string;
  etag: string | null;
  /** 上次同步時兩邊的 hash，用來判斷哪一邊變了。 */
  localHash: string;
  remoteHash: string;
  /**
   * 不含備註的本地 hash。
   *
   * 備註讀取失敗時，localHash 會用「讀不到就當空白」算出來，跟真正空白的日程長得一樣，
   * 於是下一輪會被判成「本地改了」而把遠端描述清空。多存一份不含備註的 hash，
   * 讀取失敗時改比這一份，就不會把「讀不到」誤判成「使用者清空了備註」。
   */
  localHashNoNotes?: string;
  /** 上次同步時間（毫秒）。 */
  syncedAt: number;
  /** remote-only 的列不會回寫遠端（重複日程展開出來的實例）。 */
  remoteOnly: boolean;
}

export type SyncAction =
  | "created-remote"
  | "created-local"
  | "updated-remote"
  | "updated-local"
  | "deleted-remote"
  | "deleted-local"
  | "unchanged"
  | "conflict-kept-both"
  | "skipped";

/** 同步結果的一列，給使用者看。 */
export interface SyncEntry {
  title: string;
  when: string;
  action: SyncAction;
  detail?: string;
  error?: boolean;
}

export interface SyncReport {
  entries: SyncEntry[];
  startedAt: number;
  finishedAt: number;
  /** 因為 Tau 表達不了而跳過的項目說明（重複日程、與會者）。 */
  notes: string[];
  /** 這一輪有沒有日曆因為讀取不完整而被跳過（沒有做任何破壞性操作）。 */
  incompleteCalendars: string[];
}

/** 一本日曆這次讀取的結果：成功、部分、失敗三種情況分得開。 */
export interface CalendarRead {
  /** 伺服器路徑。 */
  href: string;
  /** 日曆名稱（伺服器給的 displayname）。 */
  name: string;
  ok: boolean;
  /** 讀到的日程；`ok === false` 時不代表「沒有日程」，呼叫端不得據此刪除。 */
  events: RemoteEvent[];
  /** 非致命提示（某筆重複日程被展開、缺 UID…）。 */
  warnings: string[];
  /** 讀取失敗的原因（已經是給使用者看的句子）；成功時為 null。 */
  failure: string | null;
}

export const DEFAULT_DELETE_GUARD: DeleteGuard = {
  // 一輪刪超過 20 條就先停：正常使用不會一次刪這麼多，超過多半是讀取壞了。
  maxDeletesPerRun: 20,
  maxDeleteRatio: 0.3,
};

export const DEFAULT_CONFIG: SyncConfig = {
  appleId: "",
  hasPassword: false,
  mapping: {},
  conflict: "remote",
  importDays: 365,
  // 預設關閉：第一次同步時如果遠端剛好讀不完整，開著這個選項等於一次清空 Tau。
  // 要開啟必須由使用者在設定頁明確打開。
  propagateDeletes: false,
  intervalMinutes: 0,
  syncOnForeground: true,
  syncOnLocalChange: true,
  deleteGuard: DEFAULT_DELETE_GUARD,
};
