import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ProjectRef } from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, TextInput } from "@getpaseo/plugin/client/ui";
import { useT } from "./locale";
import { filterProjects, type Project } from "./presentation";
import { usePools } from "./store";
import { ChoiceRow, Label, PluginModal, useFocusRing, useTheme } from "./ui";

type Props = {
  projects: Project[];
  refs: readonly ProjectRef[];
  current: Project;
  choose: (id: string) => void;
  compact: boolean;
};

function name(project: Project) {
  return project.projectCustomName || project.projectDisplayName;
}

export function ProjectPicker({
  projects,
  refs,
  current,
  choose,
  compact,
}: Props) {
  const t = useT();
  const { colors, fontSize } = useTheme();
  const ring = useFocusRing();
  const [open, setOpen] = useState(false);
  const [focused, focus] = useState(false);
  const [search, setSearch] = useState("");
  const byProject = usePools((s) => (open ? s?.byProject : undefined));
  const icons = new Map(refs.map((ref) => [ref.id, ref]));
  function projectIcon(p: Project, size: number) {
    const ref = icons.get(p.projectId);
    return ref ? (
      <ProjectIcon project={ref} displayName={name(p)} size={size} />
    ) : (
      <Icon name="Folder" size={size} color={colors.foregroundMuted} />
    );
  }
  const matches = filterProjects(projects, search);
  return (
    <>
      <Pressable
        {...ring.handlers}
        accessibilityRole="button"
        accessibilityLabel={t("project") + " · " + name(current)}
        accessibilityState={{ expanded: open }}
        onPress={() => {
          setSearch("");
          setOpen(true);
        }}
        style={({ pressed }) => ({
          ...ring.style,
          alignSelf: "flex-start",
          minWidth: 0,
          maxWidth: "100%",
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          minHeight: 42,
          paddingHorizontal: 8,
          borderRadius: 9,
          backgroundColor: pressed ? colors.surface2 : undefined,
        })}
      >
        <View style={{ flexShrink: 0 }}>{projectIcon(current, 26)}</View>
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={{
            minWidth: 0,
            flexShrink: 1,
            color: colors.foreground,
            fontWeight: "600",
            fontSize: fontSize?.lg ?? 16,
          }}
        >
          {name(current)}
        </Text>
        <View style={{ flexShrink: 0 }}>
          <Icon name="ChevronDown" color={colors.foregroundMuted} size={16} />
        </View>
      </Pressable>
      {open && (
        <PluginModal
          open
          title={t("project")}
          onOpenChange={setOpen}
          icon={<Icon name="Folders" size={18} color={colors.foreground} />}
          contentContainerStyle={{ padding: compact ? 14 : 20, gap: 12 }}
        >
          <View
            style={{
              flexDirection: "row",
              gap: 8,
              alignItems: "center",
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: focused ? colors.accent : colors.border,
              borderRadius: 10,
              paddingHorizontal: 12,
            }}
          >
            <Icon name="Search" size={16} color={colors.foregroundMuted} />
            <TextInput
              onFocus={() => focus(true)}
              onBlur={() => focus(false)}
              value={search}
              onChangeText={setSearch}
              accessibilityLabel={t("searchProjects")}
              placeholder={t("searchProjects")}
              placeholderTextColor={colors.foregroundMuted}
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 42,
                color: colors.foreground,
                fontSize: fontSize?.base ?? 14,
              }}
            />
          </View>
          {!matches.length && (
            <Label tone="foregroundMuted">{t("noMatches")}</Label>
          )}
          <View style={{ gap: 4 }}>
            {matches.map((p) => {
              const config = byProject?.get(p.projectId);
              return (
                <ChoiceRow
                  key={p.projectId}
                  icon={projectIcon(p, 23)}
                  label={name(p)}
                  selected={p.projectId === current.projectId}
                  hint={
                    config
                      ? t(config.enabled ? "poolEnabled" : "poolDisabled", {
                          count: config.pools.length,
                        })
                      : p.projectRootPath
                  }
                  onPress={() => {
                    setOpen(false);
                    choose(p.projectId);
                  }}
                />
              );
            })}
          </View>
        </PluginModal>
      )}
    </>
  );
}
