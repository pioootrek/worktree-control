/** A record's date in the reader's language, or "" when the record has none that can be read. */
export function recordDate(value: string | undefined, locale: string, withTime = false): string {
  const date = new Date(value ?? "");
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, withTime ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium" }).format(date);
}
