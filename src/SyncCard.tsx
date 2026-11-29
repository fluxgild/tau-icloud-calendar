/**
 * 同步區塊：看狀態、按同步、看結果。
 *
 * 放在設定頁裡——Tau 沒有給日曆頁插按鈕的地方（SDK 的 views 只支援
 * card/article/document，日曆頁沒有任何插件掛載點），所以同步入口收進插件設定。
 *
 * 為什麼結果要逐列列出而不是只給一句「完成」：雙向同步最怕安靜地做錯事，
 * 使用者需要看到「哪一筆被誰蓋掉」。所以每一列都寫明方向與原因。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginContext } from "@tau/plugins";
import { useI18n } from "@tau/plugins";
import { Button, EmptyNote, Panel, PanelNote, PanelTitle, toast } from "@tau/ui";
import { messages, type MessageKey } from "./i18n.js";
import { api, explain, isBackendUnavailable } from "./client/api.js";
import { onSyncFinished, runSyncShared } from "./client/autoSync.js";
import { message } from "./client/text.js";
import type { SyncConfig, SyncEntry, SyncReport } from "./types.js";

const ACTION_KEY: Record<SyncEntry["action"], MessageKey> = {
  "created-remote": "action.createdRemote",
  "created-local": "action.createdLocal",
  "updated-remote": "action.updatedRemote",
  "updated-local": "action.updatedLocal",
  "deleted-remote": "action.deletedRemote",
  "deleted-local": "action.deletedLocal",
  unchanged: "action.unchanged",
  "conflict-kept-both": "action.keptBoth",
  skipped: "action.skipped",
};

/**
 * 跑完一輪同步後給使用者看的一句話。
 * 命令面板與設定頁共用，避免兩邊講法不一致。
 */
export function summarizeReport(report: SyncReport): string {
  const changed = report.entries.filter(entry => entry.action !== "skipped" && !entry.error);
  const failed = report.entries.filter(entry => entry.error);
  if (report.incompleteCalendars.length) {
    return message("summary.incomplete", { count: report.incompleteCalendars.length });
  }
  if (failed.length)
    return message("summary.changedAndFailed", { count: changed.length, failed: failed.length });
  return changed.length
    ? message("summary.changed", { count: changed.length })
    : message("summary.upToDate");
}

export function formatTime(ms: number | null): string {
  if (!ms) return message("time.never");
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface SyncCardProps {
  context: PluginContext;
  config: SyncConfig;
}

export function SyncCard({ context, config }: SyncCardProps) {
  const { t } = useI18n(messages);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [report, setReport] = useState<SyncReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const status = await api.status(context);
      setLastSyncAt(status.lastSyncAt);
      setError(null);
    } catch (loadError) {
      setError(isBackendUnavailable(loadError) ? t("card.backendUnavailable") : explain(loadError));
    }
  }, [context, t]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // 自動同步（定時／回到 Tau）跑完時，讓這一頁的結果跟著更新，
  // 否則使用者只會看到「上次同步」停在舊時間。
  useEffect(() => {
    return onSyncFinished(context, report => {
      setReport(report);
      setError(null);
      void loadStatus();
    });
  }, [context, loadStatus]);

  const start = useCallback(async () => {
    if (running) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setError(null);
    setReport(null);
    setProgress(t("card.syncing"));
    try {
      const result = await runSyncShared(context, config, {
        // 使用者就在旁邊按的：刪除超過門檻時可以繼續（比例上限仍然生效）。
        interactive: true,
        signal: controller.signal,
        onProgress: (done, total, label) => setProgress(t("label.syncLabel", { done, total, label })),
      });
      setReport(result);
      toast.success(summarizeReport(result));
      await loadStatus();
    } catch (syncError) {
      if (controller.signal.aborted) {
        toast.info(t("card.stopped"));
      } else {
        setError(explain(syncError));
        toast.error(t("card.failed"));
      }
    } finally {
      setRunning(false);
      setProgress("");
      abortRef.current = null;
    }
  }, [config, context, loadStatus, running, t]);

  const paired = Object.keys(config.mapping).length;
  const ready = Boolean(config.hasPassword) && paired > 0;

  return (
    <Panel variant="outline">
      <PanelTitle>{t("card.title")}</PanelTitle>
      <PanelNote>
        {t("card.status", { time: formatTime(lastSyncAt), count: paired })}
        {ready ? t("card.commandHint") : ""}
      </PanelNote>
      {!config.hasPassword ? <PanelNote>{t("card.needAccount")}</PanelNote> : null}
      {config.hasPassword && paired === 0 ? <PanelNote>{t("card.needPairing")}</PanelNote> : null}
      {error ? <PanelNote className="ic-error">{error}</PanelNote> : null}
      <div className="ic-actions">
        <Button onClick={() => void start()} loading={running} disabled={!ready}>
          {t("card.syncNow")}
        </Button>
        {running ? (
          <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
            {t("card.stop")}
          </Button>
        ) : null}
        {progress ? <span className="ic-progress">{progress}</span> : null}
      </div>

      {report ? (
        <div className="ic-field">
          <span className="ic-label">{t("card.resultTitle")}</span>
          {report.entries.length === 0 ? (
            <EmptyNote>{t("card.resultEmpty")}</EmptyNote>
          ) : (
            <ul className="ic-list">
              {report.entries.map((entry, index) => (
                <li
                  key={`${entry.title}-${index}`}
                  className={entry.error ? "ic-item ic-item-error" : "ic-item"}
                >
                  <span className="ic-item-action">{t(ACTION_KEY[entry.action])}</span>
                  <span className="ic-item-title">{entry.title}</span>
                  <span className="ic-item-when">{entry.when}</span>
                  {entry.detail ? <span className="ic-item-detail">{entry.detail}</span> : null}
                </li>
              ))}
            </ul>
          )}
          {report.incompleteCalendars.length ? (
            <div className="ic-notes">
              <PanelNote>{t("card.incompleteTitle")}</PanelNote>
              <ul className="ic-list">
                {report.incompleteCalendars.map((name, index) => (
                  <li key={index} className="ic-note">
                    {t("card.incompleteItem", { name })}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {report.notes.length ? (
            <div className="ic-notes">
              <PanelNote>{t("card.notesTitle")}</PanelNote>
              <ul className="ic-list">
                {report.notes.map((note, index) => (
                  <li key={index} className="ic-note">
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}
