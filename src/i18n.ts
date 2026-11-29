/**
 * 介面文案。
 *
 * fallbackLocale 是简体中文：Tau 的界面语言是 zh-CN 时直接命中，繁体（zh-TW /
 * zh-HK / zh-MO）与英文各有一份完整词典。词典本体在 i18n/resources.ts，
 * 因为后台进程也要用同一份（它载入不了 @tau/plugins）。
 */
import { defineI18n } from "@tau/plugins";
import { resources } from "./i18n/resources.js";

export { resources };
export type { MessageKey } from "./i18n/resources.js";

export const messages = defineI18n({
  fallbackLocale: "zh-CN",
  resources,
});
