import { useState } from "react";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsSection,
  SettingsCard,
  SettingsInput,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { globalSettingsDef, type GlobalSettings } from "../shared/settings";
import { LANGUAGE_PRESETS } from "../shared/languages";
import { useT } from "./locale";
import { Button, Label, ActionBar } from "./ui";
import { settingsDraft, checkDraft } from "./settingsDraft";

export function PoolSettingsScreen({
  layout,
  theme,
  manage,
}: PluginSurfaceProps & { manage: () => void }) {
  const settings = useSettings(globalSettingsDef);
  const t = useT();
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        maxWidth: 760,
        width: "100%",
        alignSelf: "center",
        padding: layout.compact ? 12 : 24,
        gap: 18,
      }}
    >
      {settings.status === "ready" ? (
        <SettingsForm
          key={settings.revision}
          manage={manage}
          initial={settings.values}
          saving={settings.saving}
          save={(values) => settings.save(values, settings.revision)}
        />
      ) : settings.status === "loading" ? (
        <Label>{t("loading")}</Label>
      ) : (
        <>
          <Label tone="statusDanger">{settings.error}</Label>
          <Button
            icon="RefreshCw"
            label={t("refresh")}
            onPress={() => void settings.reload()}
          />
        </>
      )}
      {settings.saveError && (
        <Label tone="statusDanger">{settings.saveError}</Label>
      )}
      {settings.status !== "ready" && (
        <Button icon="Settings2" label={t("manage")} onPress={manage} />
      )}
    </ScrollView>
  );
}

function SettingsForm({
  manage,
  initial,
  saving,
  save,
}: {
  manage: () => void;
  initial: GlobalSettings;
  saving: boolean;
  save: (values: GlobalSettings) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(() => settingsDraft(initial));
  const t = useT();
  const toast = useToast();
  const { result, isDirty } = checkDraft(initial, draft);
  const canSave = isDirty && result.success && !saving;
  function toggle(
    key: "autoCreateOnFull" | "autoCleanBuildArtifacts",
    hint: string,
  ) {
    return (
      <SettingsSwitch
        label={t(key)}
        hint={hint}
        value={draft[key]}
        disabled={saving}
        onValueChange={(value) =>
          setDraft((prev) => ({ ...prev, [key]: value }))
        }
      />
    );
  }
  function input(
    key:
      "autoCreateMaxPools" | "autoCleanSizeThresholdGb" | "autoCleanMaxAgeDays",
    hint: string,
  ) {
    return (
      <SettingsInput
        label={t(key)}
        hint={hint}
        initialValue={String(initial[key])}
        disabled={saving}
        error={
          result.error?.issues.some((i) => i.path[0] === key)
            ? t("invalid")
            : null
        }
        onChangeText={(value) =>
          setDraft((prev) => ({ ...prev, [key]: value }))
        }
      />
    );
  }
  return (
    <>
      <SettingsSection title={t("expand")}>
        <SettingsCard>
          {toggle("autoCreateOnFull", t("expandHint"))}
          {input("autoCreateMaxPools", t("limitHint"))}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("cleanup")}>
        <SettingsCard>
          {toggle("autoCleanBuildArtifacts", t("cleanupHint"))}
          {input("autoCleanSizeThresholdGb", t("thresholdHint"))}
          {input("autoCleanMaxAgeDays", t("ageHint"))}
          {LANGUAGE_PRESETS.map(({ id, labelKey, hintKey }) => (
            <SettingsSwitch
              key={id}
              label={t(labelKey)}
              hint={t(hintKey)}
              value={draft.cleanLanguages[id]}
              disabled={saving}
              onValueChange={(value) =>
                setDraft((prev) => ({
                  ...prev,
                  cleanLanguages: { ...prev.cleanLanguages, [id]: value },
                }))
              }
            />
          ))}
        </SettingsCard>
      </SettingsSection>
      <ActionBar spread>
        <Button icon="Settings2" label={t("manage")} onPress={manage} />
        <Button
          icon="Check"
          label={t("saveChanges")}
          tone={canSave ? "primary" : "normal"}
          disabled={!canSave}
          onPress={async () => {
            if (canSave && (await save(result.data))) toast.show(t("saved"));
          }}
        />
      </ActionBar>
    </>
  );
}
