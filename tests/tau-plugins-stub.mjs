/**
 * 測試用的 @tau/plugins 替身。
 *
 * 真正的 @tau/plugins 在宿主外會直接丟錯（runtime.js），而測試只需要 i18n 的
 * 定義物件能建出來，不進宿主。用 esbuild 的 alias 指到這裡即可。
 */
export function defineI18n(config) {
  return {
    ...config,
    ref: (key, values) => ({ key, values }),
  };
}

export function useI18n(definition) {
  const locale = definition.fallbackLocale;
  const dictionary = definition.resources[locale] ?? {};
  const format = (text, values) =>
    values
      ? text.replace(/\{\{(\w+)\}\}/g, (match, name) =>
          name in values ? String(values[name]) : match
        )
      : text;
  return {
    locale,
    t: (key, values) => format(dictionary[key] ?? key, values),
    resolve: value => (typeof value === "string" ? value : value),
  };
}
