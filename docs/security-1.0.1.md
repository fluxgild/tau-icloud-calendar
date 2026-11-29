# v1.0.1 安全加固报告

基準版本：v1.0.0（commit `ad9b7c4`）。本地候選：v1.0.1（commit `44022e9`）。
所有驗證都使用合成資料；沒有任何真實 iCloud 帳號參與測試。

## 1. 已確認的問題與風險等級

| # | 問題 | 風險 | 狀態 |
| --- | --- | --- | --- |
| P0-1 | 遠端讀取失敗（401/403/429/5xx/逾時/網路錯誤/XML 或 ICS 解析失敗）被當成「日曆是空的」，接著把 Tau 上的日程當成已刪除處理 | **Critical**（一次網路抖動可清空整本日曆） | 已修 |
| P0-1b | 沒有刪除上限，匯入範圍外的日程也會被判為刪除 | High | 已修 |
| P0-1c | 新使用者預設開啟「刪除回寫 iCloud」 | High | 已修（預設 false） |
| P0-2 | CalDAV 客戶端對伺服器給的 href 與重新導向沒有白名單，Basic Auth 可能被送去任意主機 | **Critical**（憑證外洩） | 已修 |
| P0-3 | 測試含真實 DSID、真實日程名稱、真實 Tau id，且已進入公開 repo 與 v1.0.0 Release | High（個人資料外洩） | 工作區已修；**Git 歷史未修**（見第 6 節） |
| P1-1 | DELETE 收到 412 被當成功，導致遠端還在、對照表已清空，下一輪重複建立 | High | 已修 |
| P1-2 | 換 Apple ID 時舊帳號的 mapping/links/cache 會殘留並被寫到新帳號 | High | 已修 |
| P1-3 | 密碼以明文存於 `icloud-calendar.json` | **Critical**（本機檔案可讀） | 已修（改用 Tau Secrets） |
| P1-4 | Store 併發寫入會 lost update；損毀時被當成空資料重建 | High | 已修 |
| P1-5 | 備註讀取失敗被當成空備註，可能清空 iCloud 描述 | High | 已修 |
| P2-1 | 錯誤訊息與同步結果帶出完整 Apple ID、DSID、href | Medium | 已修 |
| P2-2 | `events.put` 回傳原始 ICS；RPC 未驗證 href 是否屬於目前帳號 | Medium | 已修 |
| P2-3 | 沒有 secret scanning／最終 ZIP 檢查 | Medium | 已修 |

## 2. 修復內容與涉及檔案

### P0-1 讀取完整性與刪除保護
- `src/caldav/client.ts`：新增 `readCalendar()` 回傳 `CalendarReadResult { href, events, warnings, failure, complete }`；`parseMultistatus` 只在「完全不是 multistatus」時丟錯，空 `<multistatus/>` 視為合法的空日曆；整批 ICS 解析失敗時丟錯而不是回空陣列。
- `src/client/sync.ts`：`SyncGate.remoteTrusted` 為 false 時**整本日曆這一輪完全不動作**（不匯入、不改寫、不刪除、不更新 baseline），並在結果記一筆 skipped；`mayDelete()` 兩道閘門（`maxDeletesPerRun`、`maxDeleteRatio`）；收尾回讀失敗的條目**不更新 baseline hash**；`runSync` 回報 `incompleteCalendars`。
- `src/types.ts`：`DEFAULT_CONFIG.propagateDeletes = false`；新增 `DeleteGuard` 與 `DEFAULT_DELETE_GUARD = { maxDeletesPerRun: 20, maxDeleteRatio: 0.3 }`。
- `src/Settings.tsx` / `src/i18n/*`：新增「刪除保護」兩個選項與「重新來過」。

### P0-2 憑證不得離開 Apple
- 新增 `src/caldav/url.ts`：只允許 `caldav.icloud.com`、`caldav.icloud.com.cn` 與 `p<1-3位數>-caldav.icloud.com(.cn)` shard；強制 https；拒絕 userinfo、非 443 port、IP、localhost、protocol-relative。
- `src/caldav/client.ts`：`request()` 每次送出前 `resolveSafeUrl`、`send()` 內再 `assertSafeUrl` 一次；`redirect: "manual"` 逐跳驗證，最多 3 跳；302/303 改 GET 並清 body；401/403 → `CalDavAuthError`；429/5xx/逾時/取消各自成類；伺服器回傳的 principal/home/calendar/event href 都經過 `normalizeHref`（保留 `%2F`，不解碼）；不合法的單筆 href 跳過而不是讓整份清單失敗。
- 後台 `events.put`/`events.delete` 以 `assertCalendarOwned`/`assertEventHrefOwned` 驗證目標屬於目前帳號。

### P1-3 憑證儲存
- `src/client/api.ts`：密碼與 Apple ID 存在 `context.secrets`（`icloud-app-password`、`icloud-apple-id`）；安全儲存不可用時丟 `SecretStoreError`，**不退回明文**。
- `src/backend.ts`：後台不再持有任何 secrets 存取；改用一次性 `session.open` 取得 `randomBytes(24)` token，session 只活在後台記憶體（TTL 12 小時，`dispose` 時清空）；沒有 token 的操作丟 `backend.noSession`。
- 舊版明文遷移：`legacy.read` → 前端寫入 Secrets 成功 → `legacy.scrub`；遷移時舊檔先 `quarantine` 成 `.corrupt-<時間>`，再用 `stripPassword()` 清掉備份裡的 `password` 欄位，主檔與備份都不留明文。
- 若需要 Tau 作者配合：見第 7 節。

### P1-2 帳號隔離
- `src/backend/store.ts`：`StoreShape v2` 以 `accounts[accountId]` 分帳號存 `mapping`/`links`/`calendars`/`config`/`lastSyncAt`；`accountIdOf()` 為 FNV-1a 雜湊，不存 Apple ID 原文；世代號 `generation()`/`bumpGeneration()` 在 connect/disconnect/reset 時遞增，`links.save` 比對不符就丟 `backend.accountChanged`。
- `src/Settings.tsx`：換帳號需重新配對；斷開時 `resetSession()` 並停自動同步。

### P1-4 本機儲存
- `Store.enqueue()` 序列化所有讀寫；`mutateAccount()` 在同一個佇列節點內完成讀—改—寫；暫存檔名為 `<file>.<pid>.<seq>.tmp`；`flush()` 內 `chmod 0o600` 失敗不吞；`load()` 遇到壞 JSON/形狀不對/未知版本 → `quarantine()` 改名成 `.corrupt-<ISO>` 並丟 `StoreCorruptError`，**不覆寫成空**；`sanitizeConfig` 逐欄驗證範圍。

### P1-5 備註
- `LocalEvent.notesOk`：`content.read` 失敗或回 null 時為 false；`localToNormalizedNoNotes()` 提供不含備註的基準；`localChangedFor()` 在備註不可信時改用不含備註的 hash；`canPushLocal()` 擋掉「備註讀不到卻要推上 iCloud」；`EventLink.localHashNoNotes` 保存第二份基準。
- `remoteEvent.lossy`（RRULE/ATTENDEE 等不可回寫欄位）時，任何需要回寫遠端的情況都跳過，避免用殘缺 ICS 覆蓋原規則。

### P2 敏感資料與 RPC
- 新增 `src/backend/redact.ts`；`explain()`、同步結果、錯誤訊息都經過遮蔽；`incompleteCalendars` 不再帶 href。
- `events.put` 只回 `{ href, etag, uid }`，不再回 ICS。
- RPC input 一律 `asRecord` + 逐欄型別檢查，不再 loose cast。

### 5. 發佈流程
- `scripts/verify-package.mjs`：allowlist + 9 條內容規則；`build.mjs` 在打包前與產生 ZIP 後各驗一次，不通過就中止建置。
- `.github/workflows/release.yml`：新增 `gitleaks/gitleaks-action@v2`、解壓最終 ZIP 後執行 `node scripts/verify-package.mjs`；保留既有最小權限與 OIDC 發佈。

## 3. 未修復的問題與原因

| 問題 | 原因 |
| --- | --- |
| Tau 日程沒有 RRULE/ATTENDEE/UID/LOCATION 欄位 | Tau SDK 與 `calendar_event` 表沒有這些欄位（`docs/portability.md:83`）。目前以「重複日程展開 + 標記 lossy 不回寫」處理。 |
| 日曆頁無法放同步按鈕 | Tau 沒有日曆頁的插件插槽（`PLUGIN_ENTITY_PANEL_KINDS` 只有 card/article/document）。現以設定頁 + `⌘K` 命令替代。 |
| 「打開日曆時同步」 | Tau 只在整個視窗切換時派 `tau:app-foreground`，內部切頁不派事件。現以「回到 Tau 時同步」替代。 |
| 備註 markdown 往返失真（巢狀清單/粗體） | Tau 備註是編輯器節點 JSON，轉 markdown 會丟失結構；目前偵測到 `lossy` 才跳過，但備註本身仍可能被簡化。建議下一版改用節點 JSON 直接寫入。 |
| Git 歷史仍含真實 DSID 與日程名稱 | 需要 force push 改寫歷史，屬破壞性操作，需使用者明確確認（第 6 節）。 |

## 4. 測試結果

- 型別檢查：`./node_modules/.bin/tsc --noEmit` → 無錯誤。
- 單元／回歸測試：`node tests/build-and-run.mjs` → **72 項全綠**（v1.0.0 為 42 項，新增 30 項）。
- 新增覆蓋：401/403/429/5xx/逾時/網路錯誤/XML 壞掉/整批 ICS 解析失敗都不得算刪除；空日曆與讀取失敗可區分；備註讀不到不得清空遠端；刪除條數與比例閘門；非 Apple URL、http、userinfo、怪 port、IP、localhost、protocol-relative、惡意重新導向全部被拒；合法 shard 與相對路徑可用；`%2F` 不被解碼；DELETE 412 不算成功；PUT 新建帶 `If-None-Match: *`；遮蔽函式；`accountIdOf` 不含原文；存檔 0600；併發寫入不丟資料；損毀檔備份；設定壞值退回預設；舊版明文密碼遷移後主檔與備份都不含密碼。
- 建置：`node build.mjs` → `dist/fluxgild.taunote.icloud-calendar-1.0.1.zip`，內建兩道檢查通過。
- Secret scanning：本機無 gitleaks 執行檔，改以 `git grep` 掃過 `git rev-list --all` 全部 commit 的 `tests/`、`src/`、`manifest.json`：**沒有任何 App 專用密碼或 Apple ID 明文**；命中僅為舊 commit 的真實 DSID 與日程名稱（P0-3，見下）。CI 已配置 gitleaks 作為發布前關卡。

## 5. ZIP 掃描結果

`dist/fluxgild.taunote.icloud-calendar-1.0.1.zip`（9 個檔案）：

```
backend.js 486547  main.js 341917  main.css 1247  manifest.json 2053
README.md 5939  README.zh-TW.md 5938  README.en-US.md 6337
CHANGELOG.md 3382  LICENSE 1065
```

- 無 `node_modules`、`.git`、source map、測試檔、log、`.ics`、`.db`。
- 打包後 manifest 為 `formatVersion: 4`、`profile: desktop-v1`、`targets.desktop.minAppVersion: 0.68.0`、`integrity` 三筆。
- 內容掃描：無 `/Users/<name>/` 機器路徑、無 DSID 樣式、無私鑰、無 token。`backend.js` 中出現的 `password` 字樣全部是 i18n 文案。
- 執行檔連結確認：`secrets.set`、`secrets.get`、`session.open`、`legacy.scrub`、`account.reset`、`deleteGuard` 都在 `main.js`；`backend.js` 內**沒有** `ctx.secrets`。

## 6. Git 歷史清理方案（**需你確認後才執行**）

現況：`git rev-list --all` 只有 2 個舊 commit（`482987c` v1.0.0、`ad9b7c4` 建置腳本），兩者的 `tests/run.ts` 都含：

- 真實 iCloud DSID（CalDAV 路徑第一段的長數字，已遮蔽）：`/<DSID>/calendars/home/`
- 兩個真實日程名稱（已從本報告移除）
- 真實 Tau id 與 calendar id：`tauId: "482"`、`calendarId: "4"`

**沒有**洩漏 App 專用密碼或 Apple ID 明文。這些 commit 已 push 並發佈為 v1.0.0 Release。

建議方案（依風險排序）：

1. **只做前向修復（風險最低）**：保留歷史，v1.0.1 起不再含真實資料；v1.0.0 Release 標記為舊版。已曝光的是 DSID 與兩個日程名稱，DSID 不含密碼、無法單獨用於登入。
2. **改寫歷史（需要你明確同意）**：
   ```bash
   git filter-repo --replace-text <(printf '/1000******/==>1000000001\n<真實日程名>==>示例日程甲\n<真實日程名>==>示例日程乙\n')
   git push --force --all && git push --force --tags
   ```
   之後還需要：刪除並重建 v1.0.0 tag 與 Release、在插件中心撤回舊版、告知已 clone/fork 的人重新取得。
   注意：GitHub 會保留一段時間的 unreachable commit，其他人既有的 clone 與已下載的 Release ZIP 不會被改寫。
3. **完全重來**：刪除 repo 與 Release，用新的乾淨歷史重新提交。

我**沒有**執行任何改寫、force push、刪 tag 或刪 Release。

## 7. 需要 TauNote 作者支援的能力

1. **後台存取 Secrets**：`BackendContext` 沒有 `secrets`，目前只能由設定頁（主窗口）讀寫、再經一次性 session 交給後台。若 Tau 能讓後台直接讀 Secrets，就不需要 session 這一層。
2. **日曆頁插件掛載點**：沒有它就只能把同步入口放在設定頁與命令面板。
3. **頁面切換事件**：目前只有整個視窗的前景/背景事件，「打開日曆時同步」無法實現。
4. **日程的重複規則、UID、LOCATION、ATTENDEE 欄位**：沒有這些欄位，重複日程只能展開成單筆、地點只能併進備註、對照表只能自建 UID。

以上都不是本版可以靠外掛繞過的，且不影響 v1.0.1 的安全性修復。

## 8. 正式發布前仍需驗證

- 在真實 Tau 0.68.1 上完成一次「連線 → 首次同步 → 改一邊 → 再同步 → 斷開 → 重連」的完整流程（本版改變了憑證流向，必須實機確認 Secrets 讀寫與 session 續期）。
- 確認升級時舊版明文密碼會搬到 Secrets 並清掉（可用一個舊版後台資料檔實測）。
- 確認主窗口鎖住時 `probeSecrets()` 回 false，設定頁顯示的是「安全儲存不可用」而不是「未連線」。
- 確認 `gitleaks` 在 CI 的首次執行結果（本機無法執行）。
- 決定第 6 節的歷史處理方式後，再決定是否建立 `v1.0.1` tag 走正式發佈流程。
