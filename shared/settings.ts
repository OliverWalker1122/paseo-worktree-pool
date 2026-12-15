import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import type { LanguageId } from "./languages";
export const defaultLanguages: Record<LanguageId, boolean> = {
  rust: true,
  node: true,
  python: true,
};
export const GlobalSettingsSchema = z.object({
  cleanLanguages: z
    .object({
      rust: z.boolean().default(true),
      node: z.boolean().default(true),
      python: z.boolean().default(true),
    })
    .default(defaultLanguages),
  autoCreateOnFull: z.boolean().default(false),
  autoCreateMaxPools: z.int().min(0).max(64).default(8),
  autoCleanBuildArtifacts: z.boolean().default(false),
  autoCleanSizeThresholdGb: z.number().min(1).max(500).default(20),
  autoCleanMaxAgeDays: z.int().min(1).max(365).default(7),
});
export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;
export const globalSettingsDef = defineSettings({
  id: "global",
  scope: "host",
  version: 1,
  schema: GlobalSettingsSchema,
});
