import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { messages } from "../shared/i18n";

export const translations = defineTranslations({ resources: messages });
export function useT() {
  return useTranslation(translations).t;
}
export const managerId = "pool-manager";
