/**
 * 自動同步：定時、回到 Tau、剛開啟 Tau、以及 Tau 這邊改了日程之後。
 *
 * 為什麼不是「打開日曆頁就同步」：Tau 只在切回整個視窗時派發 `tau:app-foreground`，
 * 應用內部換頁（包括切到日曆頁）不會派發任何事件，插件收不到通知
 * （docs/portability.md：「Tau 内部切换页面不算离开前台」）。所以最接近的替代是
 * 「回到 Tau 就同步一次」。
 *
 * 為什麼要有單飛（single-flight）：自動與手動會撞在一起。兩邊同時跑會讀到同一份
 * 舊對照表，接著各自寫回，後寫的把先寫的蓋掉。所以全部經過 runSyncShared，
 * 進行中的那一輪會被共用。
 */
import type { PluginContext } from "@tau/plugins";
import { api } from "./api.js";
import { runSync, type SyncOptions } from "./sync.js";
import { DEFAULT_CONFIG, type SyncConfig, type SyncReport } from "../types.js";

/** 會觸發自動同步的四種原因。 */
export type SyncReason = "interval" | "foreground" | "startup" | "local-change";

const inFlight = new WeakMap<PluginContext, Promise<SyncReport>>();
const listeners = new WeakMap<PluginContext, Set<(report: SyncReport) => void>>();
/** 設定一改就作廢快取，否則使用者改了間隔還要等下一次重讀才生效。 */
const invalidators = new WeakMap<PluginContext, Set<() => void>>();

/** 各觸發原因的最短間隔（毫秒）。定時的間隔由使用者設定，不在這張表裡。 */
export const MIN_GAP: Record<Exclude<SyncReason, "interval">, number> = {
  // 反覆切視窗不該一直連 iCloud。
  foreground: 2 * 60 * 1000,
  // 「剛開啟 Tau」只會發生一次，不用擋。
  startup: 0,
  // 使用者連續改好幾筆日程時，等他們停手再跑。
  "local-change": 20 * 1000,
};

/**
 * 這一刻該不該真的送出同步。抽成純函式是因為時間判斷最容易寫錯，
 * 而寫錯的表現是「有時候同步、有時候不動」，在實機上很難查。
 */
export function shouldSync(input: {
  reason: SyncReason;
  config: SyncConfig;
  lastAttempt: number;
  now: number;
}): boolean {
  const { reason, config, lastAttempt, now } = input;
  if (reason === "interval") {
    if (config.intervalMinutes <= 0) return false;
    return now - lastAttempt >= config.intervalMinutes * 60 * 1000;
  }
  if (reason === "foreground" || reason === "startup") {
    if (!config.syncOnForeground) return false;
  }
  if (reason === "local-change" && !config.syncOnLocalChange) return false;
  return now - lastAttempt >= MIN_GAP[reason];
}

/** 手動與自動共用同一個進行中的請求；已經在跑就直接回那一輪的結果。 */
export function runSyncShared(
  context: PluginContext,
  config: SyncConfig,
  options: SyncOptions = {}
): Promise<SyncReport> {
  const current = inFlight.get(context);
  if (current) return current;
  // 自動同步永遠是「非互動」：半夜觸發的那一輪不該因為使用者設定了高門檻就放手刪。
  const promise = runSync(context, config, { ...options, interactive: options.interactive === true }).finally(() => {
    if (inFlight.get(context) === promise) inFlight.delete(context);
  });
  inFlight.set(context, promise);
  void promise.then(
    report => listeners.get(context)?.forEach(listener => listener(report)),
    () => undefined
  );
  return promise;
}

/** 有沒有同步正在跑。 */
export function isSyncing(context: PluginContext): boolean {
  return inFlight.has(context);
}

/** 訂閱「有一輪同步跑完了」；回傳取消訂閱。 */
export function onSyncFinished(
  context: PluginContext,
  listener: (report: SyncReport) => void
): () => void {
  let set = listeners.get(context);
  if (!set) {
    set = new Set();
    listeners.set(context, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

/** 設定被改動時呼叫：下一輪重新讀取，不必等快取過期。 */
export function invalidateAutoSyncConfig(context: PluginContext): void {
  invalidators.get(context)?.forEach(run => run());
}

/** 啟動後等這麼久做第一次同步：讓 Tau 先把資料庫與後台準備好。 */
const STARTUP_DELAY_MS = 20 * 1000;
/** 多久重讀一次設定。後台是 idle 生命週期，不該每分鐘把它叫醒。 */
const CONFIG_TTL_MS = 5 * 60 * 1000;
/** 檢查定時同步的週期。設定改了最多一分鐘內生效。 */
const TICK_MS = 60 * 1000;
/** Tau 改了日程後，等這麼久沒有新改動才同步。 */
const LOCAL_CHANGE_DEBOUNCE_MS = 6 * 1000;
/**
 * 同步剛結束後的這段時間內，忽略日程變更事件。
 * 同步自己寫進 Tau 的日程也會發事件，不加這個會變成「同步→事件→再同步」多跑一輪。
 */
const SELF_WRITE_GRACE_MS = 2 * 1000;

export function startAutoSync(context: PluginContext): { dispose(): void } {
  let disposed = false;
  let busy = false;
  let config: SyncConfig | null = null;
  let configAt = 0;
  /** 上一次真的送出同步的時間，用來擋重複觸發。 */
  let lastAttempt = 0;
  /** 上一次同步結束的時間，用來吃掉我們自己寫入造成的事件。 */
  let lastFinished = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const startupTimers: ReturnType<typeof setTimeout>[] = [];

  const readConfig = async (force: boolean): Promise<SyncConfig | null> => {
    if (!force && config && Date.now() - configAt < CONFIG_TTL_MS) return config;
    try {
      const saved = await api.readConfig(context);
      config = saved ? { ...DEFAULT_CONFIG, ...saved } : DEFAULT_CONFIG;
      configAt = Date.now();
      return config;
    } catch {
      // 後台還沒被授權、或正在重啟：這一輪先跳過，下一輪再試。
      return null;
    }
  };

  const ready = (value: SyncConfig | null): value is SyncConfig =>
    Boolean(value && value.hasPassword && Object.keys(value.mapping).length > 0);

  const pump = async (reason: SyncReason): Promise<void> => {
    if (disposed || busy || context.signal.aborted) return;
    busy = true;
    try {
      const current = await readConfig(reason !== "interval");
      if (!ready(current)) return;
      if (!shouldSync({ reason, config: current, lastAttempt, now: Date.now() })) return;
      lastAttempt = Date.now();
      // 自動同步不彈提示、不顯示進度：使用者沒有主動要求，安靜更新就好。
      await runSyncShared(context, current, { signal: context.signal });
      lastFinished = Date.now();
    } catch {
      // 失敗保持安靜，下一輪再試；真正的錯誤由設定頁的手動同步顯示。
    } finally {
      busy = false;
    }
  };

  const tick = setInterval(() => void pump("interval"), TICK_MS);

  // 設定頁存檔後直接叫它重讀，使用者不必等快取過期。
  let setInvalidator = invalidators.get(context);
  if (!setInvalidator) {
    setInvalidator = new Set();
    invalidators.set(context, setInvalidator);
  }
  const invalidate = () => {
    config = null;
    configAt = 0;
  };
  setInvalidator.add(invalidate);

  const onForeground = () => void pump("foreground");
  window.addEventListener("tau:app-foreground", onForeground);

  // 「剛開啟 Tau」不會收到 tau:app-foreground（文件明寫），所以另外補一次。
  startupTimers.push(setTimeout(() => void pump("startup"), STARTUP_DELAY_MS));

  // Tau 這邊改了日程：等使用者停手幾秒再推上去。
  const changes = context.events.on(["event.created", "event.updated", "event.deleted"], () => {
    // 同步自己寫進 Tau 的日程也會發事件：正在跑或剛跑完都忽略，免得自己餵自己。
    if (isSyncing(context)) return;
    if (Date.now() - lastFinished < SELF_WRITE_GRACE_MS) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void pump("local-change");
    }, LOCAL_CHANGE_DEBOUNCE_MS);
  });

  return {
    dispose() {
      disposed = true;
      clearInterval(tick);
      if (debounceTimer) clearTimeout(debounceTimer);
      startupTimers.forEach(clearTimeout);
      window.removeEventListener("tau:app-foreground", onForeground);
      setInvalidator.delete(invalidate);
      void changes.dispose();
    },
  };
}
