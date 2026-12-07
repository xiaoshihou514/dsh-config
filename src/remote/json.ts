/**
 * 变成纯 JSON：Remote 只接受无损 JSON 值，值为 undefined 的可选字段要先去掉。
 */
export function plain<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}
