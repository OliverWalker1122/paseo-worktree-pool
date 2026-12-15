import { LANGUAGE_IDS } from "../shared/languages";
import { GlobalSettingsSchema, type GlobalSettings } from "../shared/settings";

export function settingsDraft(initial: GlobalSettings) {
  return {
    ...initial,
    autoCreateMaxPools: String(initial.autoCreateMaxPools),
    autoCleanSizeThresholdGb: String(initial.autoCleanSizeThresholdGb),
    autoCleanMaxAgeDays: String(initial.autoCleanMaxAgeDays),
  };
}

export function checkDraft(
  initial: GlobalSettings,
  draft: ReturnType<typeof settingsDraft>,
) {
  const number = (text: string) => (text.trim() ? Number(text) : NaN);
  const result = GlobalSettingsSchema.safeParse({
    ...draft,
    autoCreateMaxPools: number(draft.autoCreateMaxPools),
    autoCleanSizeThresholdGb: number(draft.autoCleanSizeThresholdGb),
    autoCleanMaxAgeDays: number(draft.autoCleanMaxAgeDays),
  });
  const keys = Object.keys(initial) as (keyof GlobalSettings)[];
  const isDirty =
    !result.success ||
    keys.some((key) =>
      key === "cleanLanguages"
        ? LANGUAGE_IDS.some(
            (id) =>
              result.data.cleanLanguages[id] !== initial.cleanLanguages[id],
          )
        : result.data[key] !== initial[key],
    );
  return { result, isDirty };
}
