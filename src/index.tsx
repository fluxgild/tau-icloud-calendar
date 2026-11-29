/**
 * iCloud 日曆雙向同步。
 *
 * 為什麼需要本機後台：CalDAV 要用 PROPFIND/REPORT 這類非標準 method，而且憑證
 * 不能放在會隨資料庫同步的 context.storage。後台負責網路與憑證，介面層負責寫 Tau
 * 的日程——context.data 只有介面層有。
 *
 * 為什麼沒有獨立頁面：Tau 的日曆頁沒有給插件插按鈕的位置（SDK 的 views 只支援
 * 卡片、文章、項目文檔；日曆頁沒有任何掛載點）。所以設定、配對、同步全部收在
 * 插件設定頁，另外給一條命令讓使用者不必開任何頁面就能立即同步。
 */
import { definePlugin } from "@tau/plugins";
import "./styles.css";
import { messages } from "./i18n.js";
import { Settings } from "./Settings.js";
import { api } from "./client/api.js";
import { runSyncShared, startAutoSync } from "./client/autoSync.js";
import { setTranslator } from "./client/text.js";
import { summarizeReport } from "./SyncCard.js";
import { DEFAULT_CONFIG } from "./types.js";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

export default definePlugin({
  ...__PLUGIN_META__,
  i18n: messages,
  create: () => ({
    activate(context) {
      // 後台與純函式拿不到 context，翻譯器由這裡交出去。
      setTranslator(context.i18n.t);
      context.register({ dispose: () => setTranslator(null) });

      context.settings.register({
        id: "settings",
        title: messages.ref("settings.title"),
        description: messages.ref("settings.description"),
        component: Settings,
      });

      // 自動同步：定時、回到 Tau、剛啟動各一次。設定改了最多一分鐘內生效。
      const auto = startAutoSync(context);
      context.register({ dispose: () => auto.dispose() });

      // 命令面板的「立即同步」：不用開設定頁就能跑一輪，結果用通知回報。
      let running = false;
      context.commands.register({
        id: "sync-now",
        title: messages.ref("command.syncNow"),
        run: async () => {
          if (running) return null;
          running = true;
          const notice = context.notifications.send({
            title: context.i18n.t("notice.syncingTitle"),
            body: context.i18n.t("notice.syncingBody"),
            sticky: true,
          });
          try {
            const saved = await api.readConfig(context);
            const config = saved ? { ...DEFAULT_CONFIG, ...saved } : DEFAULT_CONFIG;
            if (!config.hasPassword) {
              notice.dispose();
              context.notifications.send({
                title: context.i18n.t("notice.notConnectedTitle"),
                body: context.i18n.t("notice.notConnectedBody"),
                tone: "danger",
              });
              return null;
            }
            if (Object.keys(config.mapping).length === 0) {
              notice.dispose();
              context.notifications.send({
                title: context.i18n.t("notice.notPairedTitle"),
                body: context.i18n.t("notice.notPairedBody"),
                tone: "danger",
              });
              return null;
            }
            // 跟自動同步共用同一輪：正在跑就等它，不重開一輪。
            const report = await runSyncShared(context, config, {
              interactive: true,
              signal: context.signal,
            });
            notice.dispose();
            context.notifications.send({
              title: context.i18n.t("notice.syncingTitle"),
              body: summarizeReport(report),
              tone: report.entries.some(entry => entry.error) ? "danger" : "ok",
            });
          } catch (error) {
            notice.dispose();
            context.notifications.send({
              title: context.i18n.t("notice.failedTitle"),
              body: error instanceof Error ? error.message : String(error),
              tone: "danger",
            });
          } finally {
            running = false;
          }
          return null;
        },
      });
    },
  }),
});
