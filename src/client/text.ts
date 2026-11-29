/**
 * 給後台與純函式用的文案轉接。
 *
 * 為什麼要多一層：sync.ts / ical / caldav 這些地方拿不到 React Hook，也沒有
 * context。但錯誤訊息與同步結果要跟介面同語言。所以由介面層在啟動時把
 * context.i18n.t 放進來，後台與純函式透過 message() 取用。
 *
 * 為什麼要 fallback 回簡中：後台是獨立進程，可能比介面先啟動（例如只有命令
 * 觸發同步時）。那時沒有介面提供的翻譯器，寧可顯示簡中，也不要顯示 key。
 */
import { resources, type MessageKey } from "../i18n/resources.js";

type Translate = (key: string, values?: Record<string, string | number | boolean>) => string;

/** 詞典是逐鍵的物件，語言名是外部字串，索引時要先收窄。 */
type Dictionary = Partial<Record<MessageKey, string>>;
const dictionaryFor = (locale: string | null | undefined): Dictionary =>
  (resources as Record<string, Dictionary>)[locale ?? ""] ?? resources["zh-CN"];

let translate: Translate | null = null;

/** 介面層啟動時呼叫；傳 null 表示介面已卸載。 */
export function setTranslator(next: Translate | null): void {
  translate = next;
}

/**
 * 用內建詞典組一個翻譯器，給拿不到 context.i18n 的地方用（後台進程）。
 * 找不到對應語言時退回簡中，跟 fallbackLocale 一致。
 */
export function translatorFor(locale: string | null | undefined): Translate {
  const dictionary = dictionaryFor(locale);
  return (key, values) => {
    const template = dictionary[key as MessageKey] ?? resources["zh-CN"][key as MessageKey];
    if (!template) return key;
    if (!values) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (match: string, name: string) => {
      const value = values[name];
      return value === undefined ? match : String(value);
    });
  };
}

/** 後台用：依介面回報的語言切換翻譯器。 */
export function setLocale(locale: string | null | undefined): void {
  translate = locale ? translatorFor(locale) : null;
}

/** 取一條文案。沒有翻譯器時用簡中詞典，連 key 都沒有時原樣回傳。 */
export function message(key: MessageKey, values?: Record<string, string | number | boolean>): string {
  if (translate) {
    try {
      return translate(key, values);
    } catch {
      // 翻譯器失效（介面正在卸載）：退回內建詞典。
    }
  }
  const template = resources["zh-CN"][key];
  if (!template) return key;
  if (!values) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match: string, name: string) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}
