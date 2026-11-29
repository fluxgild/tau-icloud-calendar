/**
 * 三份詞典的原始資料。
 *
 * 為什麼跟 defineI18n 分開：後台進程不能載入 `@tau/plugins`（那是宿主注入的模組，
 * 在後台 bundle 裡不存在），但它也要用同一份文案。所以原始 JSON 放這裡，
 * 介面層另外用 i18n.ts 包成 defineI18n。
 */
import zhCN from "./zh-CN.json";
import zhTW from "./zh-TW.json";
import enUS from "./en-US.json";

export const resources = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  "en-US": enUS,
} as const;

/** 簡中是型別來源：少翻一條、拼錯 key 都會在編譯期被抓到。 */
export type MessageKey = keyof typeof resources["zh-CN"];
