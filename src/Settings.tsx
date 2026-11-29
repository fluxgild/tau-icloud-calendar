/**
 * 設定面板（顯示在插件詳情頁的「設定」分區）。
 *
 * Tau 的日曆頁沒有給插件插按鈕的位置，所以帳號、配對、同步行為與「立即同步」
 * 全部收在這一頁。同步結果由同頁的 SyncCard 顯示。
 */
import { useCallback, useEffect, useState } from "react";
import type { PluginSettingsProps } from "@tau/plugins";
import { useI18n } from "@tau/plugins";
import { Button, Input, Panel, PanelNote, PanelTitle, Select, Switch, toast } from "@tau/ui";
import { messages } from "./i18n.js";
import { api, adoptLegacy, explain, isBackendUnavailable } from "./client/api.js";
import type { RemoteCalendar, SyncConfig } from "./types.js";
import { DEFAULT_CONFIG } from "./types.js";
import { SyncCard } from "./SyncCard.js";
import { invalidateAutoSyncConfig } from "./client/autoSync.js";

interface TauCalendar {
  id: string;
  title: string;
}

/** 取錯誤原文；權限例外要能被認出來，所以不吃掉 name。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

export function Settings({ context }: PluginSettingsProps) {
  const { t } = useI18n(messages);
  const [config, setConfig] = useState<SyncConfig>(DEFAULT_CONFIG);
  const [calendars, setCalendars] = useState<RemoteCalendar[]>([]);
  const [tauCalendars, setTauCalendars] = useState<TauCalendar[]>([]);
  const [tauError, setTauError] = useState<string | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [appleId, setAppleId] = useState("");
  const [password, setPassword] = useState("");
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backendMissing, setBackendMissing] = useState(false);
  /** Tau 有沒有加密儲存；沒有時這裡要說清楚為什麼不能存密碼。 */
  const [canStoreSecrets, setCanStoreSecrets] = useState(true);

  /** 讀 Tau 自己的日曆。權限未給時要明確顯示，不能靜靜留空——否則配對區會是一片空白。 */
  const loadTauCalendars = useCallback(async () => {
    try {
      // 目錄查詢的 limit 上限是 100（不是記錄查詢的 200），超過會被宿主直接拒絕。
      const page = await context.data.calendars.query({ limit: 100 });
      setTauCalendars(page.items.map(item => ({ id: item.id, title: item.title })));
      setNeedsPermission(false);
      setTauError(null);
    } catch (loadError) {
      const permission = errorText(loadError);
      const denied = /PluginPermissionError|权限|權限/.test(permission);
      setNeedsPermission(denied);
      setTauError(denied ? null : permission);
      setTauCalendars([]);
    }
  }, [context]);

  const load = useCallback(async () => {
    try {
      const status = await api.status(context);
      setCanStoreSecrets(status.canStoreSecrets);
      // 舊版把密碼存在一般檔案裡：搬進系統鑰匙圈，成功後才讓後台刪掉舊檔。
      // 失敗（主窗口鎖住）就維持原狀，下一輪再試，絕不會兩邊都沒有。
      if (status.legacyPending && status.canStoreSecrets) {
        const adopted = await adoptLegacy(context);
        if (adopted) {
          const next = await api.status(context);
          setConnected(next.configured);
          setAppleId(next.appleId ?? "");
          setCalendars(next.calendars ?? []);
          const saved = await api.readConfig(context);
          if (saved) setConfig({ ...DEFAULT_CONFIG, ...saved });
          setBackendMissing(false);
          await loadTauCalendars();
          return;
        }
      }
      setConnected(status.configured);
      setAppleId(status.appleId ?? "");
      setCalendars(status.calendars ?? []);
      const saved = await api.readConfig(context);
      if (saved) setConfig({ ...DEFAULT_CONFIG, ...saved });
      setBackendMissing(false);
    } catch (loadError) {
      setBackendMissing(isBackendUnavailable(loadError));
      setError(explain(loadError));
    }
    await loadTauCalendars();
  }, [context, loadTauCalendars]);

  useEffect(() => {
    void load();
  }, [load]);

  const grantPermission = useCallback(async () => {
    setBusy("permission");
    try {
      const granted = await context.permissions.request(["calendar:read", "calendar:write"]);
      if (granted) await loadTauCalendars();
      else setNeedsPermission(true);
    } catch (grantError) {
      setTauError(explain(grantError));
    } finally {
      setBusy(null);
    }
  }, [context, loadTauCalendars]);

  const save = useCallback(
    async (next: SyncConfig) => {
      setConfig(next);
      try {
        await api.saveConfig(context, next);
        // 自動同步的快取要立刻作廢，否則改了間隔要等五分鐘才生效。
        invalidateAutoSyncConfig(context);
      } catch (saveError) {
        setError(explain(saveError));
      }
    },
    [context]
  );

  const connect = useCallback(async () => {
    setBusy("connect");
    setError(null);
    try {
      const result = await api.connect(context, appleId.trim(), password);
      setCalendars(result.calendars);
      setPassword("");
      setConnected(true);
      await save({ ...config, appleId: result.appleId, hasPassword: true });
      toast.success(t("account.connected"));
    } catch (connectError) {
      setError(explain(connectError));
    } finally {
      setBusy(null);
    }
  }, [appleId, config, context, password, save, t]);

  const disconnect = useCallback(async () => {
    setBusy("disconnect");
    try {
      await api.disconnect(context);
      setConnected(false);
      setPassword("");
      await save({ ...config, hasPassword: false });
      toast.success(t("account.disconnected"));
    } catch (disconnectError) {
      setError(explain(disconnectError));
    } finally {
      setBusy(null);
    }
  }, [config, context, save, t]);

  const resetTables = useCallback(async () => {
    setBusy("reset");
    try {
      await api.resetAccount(context);
      invalidateAutoSyncConfig(context);
      toast.success(t("behavior.resetDone"));
      await load();
    } catch (resetError) {
      setError(explain(resetError));
    } finally {
      setBusy(null);
    }
  }, [context, load, t]);

  if (backendMissing) {
    return (
      <Panel variant="outline">
        <PanelTitle>{t("backend.missingTitle")}</PanelTitle>
        <PanelNote>{t("backend.missingBody")}</PanelNote>
      </Panel>
    );
  }

  return (
    <div className="ic-root">
      <Panel variant="outline">
        <PanelTitle>{t("account.title")}</PanelTitle>
        <PanelNote>{t("account.note")}</PanelNote>
        <div className="ic-field">
          <span className="ic-label">{t("account.appleId")}</span>
          <Input
            value={appleId}
            placeholder="you@icloud.com"
            onChange={event => setAppleId(event.target.value)}
          />
        </div>
        <div className="ic-field">
          <span className="ic-label">{t("account.password")}</span>
          <Input
            type="password"
            value={password}
            placeholder={
              connected ? t("account.passwordSaved") : t("account.passwordPlaceholder")
            }
            onChange={event => setPassword(event.target.value)}
          />
        </div>
        <div className="ic-actions">
          <Button
            onClick={() => void connect()}
            loading={busy === "connect"}
            disabled={!appleId.trim() || !password.trim()}
          >
            {connected ? t("account.reconnect") : t("account.connect")}
          </Button>
          {connected ? (
            <Button
              variant="ghost"
              onClick={() => void disconnect()}
              loading={busy === "disconnect"}
            >
              {t("account.disconnect")}
            </Button>
          ) : null}
        </div>
        {!canStoreSecrets ? (
          <PanelNote className="ic-error">{t("account.noSecretStore")}</PanelNote>
        ) : null}
        <PanelNote>{t("account.reconnectHint")}</PanelNote>
        {error ? <PanelNote className="ic-error">{error}</PanelNote> : null}
      </Panel>

      <Panel variant="outline">
        <PanelTitle>{t("pairing.title")}</PanelTitle>
        <PanelNote>{t("pairing.note")}</PanelNote>
        {needsPermission ? (
          <div className="ic-field">
            <PanelNote>{t("pairing.permissionNote")}</PanelNote>
            <div className="ic-actions">
              <Button onClick={() => void grantPermission()} loading={busy === "permission"}>
                {t("pairing.permissionButton")}
              </Button>
            </div>
          </div>
        ) : null}
        {tauError ? (
          <PanelNote className="ic-error">{t("pairing.readError", { error: tauError })}</PanelNote>
        ) : null}
        {tauCalendars.length === 0 ? (
          needsPermission ? null : <PanelNote>{t("pairing.empty")}</PanelNote>
        ) : (
          tauCalendars.map(calendar => (
            <div key={calendar.id} className="ic-field ic-row">
              <span className="ic-label">{calendar.title}</span>
              <Select
                value={config.mapping[calendar.id] ?? ""}
                options={[
                  { value: "", label: t("pairing.none") },
                  ...calendars.map(remote => ({
                    value: remote.href,
                    label: remote.readonly
                      ? t("pairing.readonly", { name: remote.name })
                      : remote.name,
                    disabled: remote.readonly,
                  })),
                ]}
                onValueChange={value => {
                  const next = { ...config.mapping };
                  if (!value) delete next[calendar.id];
                  else next[calendar.id] = String(value);
                  void save({ ...config, mapping: next });
                }}
              />
            </div>
          ))
        )}
        <div className="ic-actions">
          <Button variant="ghost" onClick={() => void loadTauCalendars()}>
            {t("pairing.reloadLocal")}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setBusy("refresh");
              void api
                .refreshCalendars(context)
                .then(list => {
                  setCalendars(list);
                  toast.success(t("pairing.remoteLoaded", { count: list.length }));
                })
                .catch((refreshError: unknown) => setError(explain(refreshError)))
                .finally(() => setBusy(null));
            }}
            loading={busy === "refresh"}
          >
            {t("pairing.reloadRemote")}
          </Button>
        </div>
        {calendars.length ? (
          <PanelNote>
            {t("pairing.remoteList", {
              count: calendars.length,
              names: calendars.map(item => item.name).join("、"),
            })}
          </PanelNote>
        ) : null}
      </Panel>

      <Panel variant="outline">
        <PanelTitle>{t("behavior.title")}</PanelTitle>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("behavior.importDays")}</span>
          <Select
            value={String(config.importDays)}
            options={[
              { value: "30", label: t("behavior.days30") },
              { value: "90", label: t("behavior.days90") },
              { value: "365", label: t("behavior.days365") },
              { value: "0", label: t("behavior.daysAll") },
            ]}
            onValueChange={value => void save({ ...config, importDays: Number(value) })}
          />
        </div>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("behavior.conflict")}</span>
          <Select
            value={config.conflict}
            options={[
              { value: "remote", label: t("behavior.conflictRemote") },
              { value: "local", label: t("behavior.conflictLocal") },
              { value: "duplicate", label: t("behavior.conflictBoth") },
            ]}
            onValueChange={value =>
              void save({ ...config, conflict: value as SyncConfig["conflict"] })
            }
          />
        </div>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("behavior.propagateDeletes")}</span>
          <Switch
            checked={config.propagateDeletes}
            onCheckedChange={value => void save({ ...config, propagateDeletes: value })}
          />
        </div>
        <PanelTitle>{t("behavior.deleteGuard")}</PanelTitle>
        <PanelNote>{t("behavior.deleteGuardNote")}</PanelNote>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("behavior.maxDeletes")}</span>
          <Select
            value={String(config.deleteGuard.maxDeletesPerRun)}
            options={[5, 10, 20, 50, 100].map(count => ({
              value: String(count),
              label: t("behavior.maxDeletesValue", { count }),
            }))}
            onValueChange={value =>
              void save({
                ...config,
                deleteGuard: { ...config.deleteGuard, maxDeletesPerRun: Number(value) },
              })
            }
          />
        </div>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("behavior.maxDeleteRatio")}</span>
          <Select
            value={String(config.deleteGuard.maxDeleteRatio)}
            options={["0.1", "0.3", "0.5", "1"].map(ratio => ({
              value: ratio,
              label: `${Math.round(Number(ratio) * 100)}%`,
            }))}
            onValueChange={value =>
              void save({
                ...config,
                deleteGuard: { ...config.deleteGuard, maxDeleteRatio: Number(value) },
              })
            }
          />
        </div>
      </Panel>

      <Panel variant="outline">
        <PanelTitle>{t("auto.title")}</PanelTitle>
        <PanelNote>{t("auto.note")}</PanelNote>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("auto.foreground")}</span>
          <Switch
            checked={config.syncOnForeground}
            onCheckedChange={value => void save({ ...config, syncOnForeground: value })}
          />
        </div>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("auto.localChange")}</span>
          <Switch
            checked={config.syncOnLocalChange}
            onCheckedChange={value => void save({ ...config, syncOnLocalChange: value })}
          />
        </div>
        <PanelNote>{t("auto.localChangeNote")}</PanelNote>
        <div className="ic-field ic-row">
          <span className="ic-label">{t("auto.interval")}</span>
          <Select
            value={String(config.intervalMinutes)}
            options={[
              { value: "0", label: t("auto.intervalOff") },
              { value: "15", label: t("auto.interval15") },
              { value: "30", label: t("auto.interval30") },
              { value: "60", label: t("auto.interval60") },
              { value: "180", label: t("auto.interval180") },
            ]}
            onValueChange={value => void save({ ...config, intervalMinutes: Number(value) })}
          />
        </div>
        <PanelNote>{t("auto.intervalNote")}</PanelNote>
      </Panel>

      <Panel variant="outline">
        <PanelTitle>{t("behavior.resetTitle")}</PanelTitle>
        <PanelNote>{t("behavior.resetNote")}</PanelNote>
        <div className="ic-actions">
          <Button variant="ghost" loading={busy === "reset"} onClick={() => void resetTables()}>
            {t("behavior.resetButton")}
          </Button>
        </div>
      </Panel>

      <SyncCard context={context} config={config} />

      <Panel variant="outline">
        <PanelTitle>{t("about.title")}</PanelTitle>
        <PanelNote>{t("about.twoWay")}</PanelNote>
        <PanelNote>{t("about.recurrence")}</PanelNote>
      </Panel>
    </div>
  );
}
