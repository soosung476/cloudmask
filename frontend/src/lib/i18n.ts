import ko from "../../messages/ko.json";
import en from "../../messages/en.json";

export type Locale = "ko" | "en";

export const MESSAGES = { ko, en } as const;

export function getMessages(locale: Locale = "ko") {
  return MESSAGES[locale] ?? MESSAGES.ko;
}
