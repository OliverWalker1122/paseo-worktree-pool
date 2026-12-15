import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useMemo,
  type ReactNode,
} from "react";
import { View, Text, Pressable, Platform, StyleSheet } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Modal,
  TextInput,
  copyText,
  useToast,
  type ModalContentProps,
  type ModalProps,
} from "@getpaseo/plugin/client/ui";
import type { PoolDto } from "../shared/contracts";
import { PoolContext } from "./store";
import {
  branchLabel,
  dirtyFilesPreview,
  pendingOriginLabel,
  relativePath,
  statusTone,
  poolCapacity,
} from "./presentation";
import { useT } from "./locale";

export const Theme = createContext<PluginTheme | null>(null);
export function useTheme() {
  const theme = useContext(Theme);
  if (!theme) throw Error("Missing plugin theme");
  return theme;
}

// Host modals render through a portal on mobile, breaking plugin React context.
export function PluginModal({
  children,
  contentStyle,
  contentContainerStyle,
  scrollable,
  ...props
}: Omit<ModalProps, "children"> & {
  children: ReactNode;
  contentStyle?: ModalContentProps["style"];
  contentContainerStyle?: ModalContentProps["contentContainerStyle"];
  scrollable?: ModalContentProps["scrollable"];
}) {
  const theme = useTheme();
  const store = useContext(PoolContext);
  const bridged = store ? (
    <PoolContext.Provider value={store}>
      <Theme.Provider value={theme}>{children}</Theme.Provider>
    </PoolContext.Provider>
  ) : (
    <Theme.Provider value={theme}>{children}</Theme.Provider>
  );
  return (
    <Modal {...props}>
      <Modal.Content
        style={contentStyle}
        contentContainerStyle={contentContainerStyle}
        scrollable={scrollable}
      >
        {bridged}
      </Modal.Content>
    </Modal>
  );
}
export function useFocusRing() {
  const { colors } = useTheme();
  const [focused, focus] = useState(false);
  return {
    handlers: { onFocus: () => focus(true), onBlur: () => focus(false) },
    style: focused
      ? {
          outlineColor: colors.accent,
          outlineWidth: 2,
          outlineOffset: 1,
          outlineStyle: "solid" as const,
        }
      : undefined,
  };
}

export function Label({
  children,
  tone = "foreground",
  heading = false,
}: {
  children: ReactNode;
  tone?: keyof PluginTheme["colors"];
  heading?: boolean;
}) {
  const theme = useTheme();
  return (
    <Text
      selectable
      style={{
        minWidth: 0,
        flexShrink: 1,
        color: theme.colors[tone],
        fontWeight: heading ? "600" : "400",
        fontSize: heading
          ? (theme.fontSize?.lg ?? 16)
          : (theme.fontSize?.base ?? 14),
      }}
    >
      {children}
    </Text>
  );
}
export function Row({ children }: { children: ReactNode }) {
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        minWidth: 0,
        flexShrink: 1,
        maxWidth: "100%",
        alignItems: "center",
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}
export function ActionBar({
  children,
  spread = false,
}: {
  children: ReactNode;
  spread?: boolean;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: spread ? "space-between" : "flex-end",
        minWidth: 0,
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}

export function Button({
  hint,
  stretch,
  label,
  icon,
  iconOnly,
  onPress,
  disabled = false,
  tone = "normal",
  sheet = false,
  compact = false,
}: {
  label: string;
  hint?: string;
  stretch?: boolean;
  icon?: string;
  iconOnly?: boolean;
  onPress: () => void;
  disabled?: boolean;
  tone?: "normal" | "primary" | "danger" | "quiet";
  sheet?: boolean;
  compact?: boolean;
}) {
  const { colors, fontSize } = useTheme();
  const ring = useFocusRing();
  const color =
    tone === "primary"
      ? colors.accentForeground
      : tone === "danger"
        ? colors.statusDanger
        : tone === "quiet"
          ? colors.foregroundMuted
          : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      {...ring.handlers}
      onPress={onPress}
      hitSlop={compact ? 2 : 3}
      style={({ pressed }) => ({
        opacity: disabled ? 0.5 : pressed ? 0.75 : 1,
        backgroundColor:
          tone === "primary"
            ? colors.accent
            : pressed || (!sheet && tone === "normal")
              ? colors.surface2
              : undefined,
        borderRadius: 8,
        ...ring.style,
        paddingHorizontal: iconOnly ? 8 : compact ? 5 : 11,
        maxWidth: "100%",
        minWidth: 0,
        flex: stretch ? 1 : undefined,
        flexShrink: iconOnly ? 0 : 1,
        paddingVertical: hint ? 9 : 5,
        minHeight: sheet ? 44 : compact ? 38 : 34,
        flexDirection: "row",
        alignItems: "center",
        gap: sheet ? 10 : 6,
        justifyContent: sheet ? "flex-start" : "center",
      })}
    >
      {icon && (
        <Icon name={icon} color={color} size={sheet || iconOnly ? 17 : 15} />
      )}
      {!iconOnly && (
        <View style={{ minWidth: 0, flexShrink: 1, gap: 3 }}>
          <Text
            style={{
              color,
              textAlign: sheet ? "left" : "center",
              fontSize: compact ? (fontSize?.sm ?? 12) : (fontSize?.base ?? 14),
              fontWeight: hint ? "600" : "500",
            }}
          >
            {label}
          </Text>
          {hint && (
            <Text
              style={{
                color: tone === "primary" ? color : colors.foregroundMuted,
                fontSize: fontSize?.sm ?? 12,
              }}
            >
              {hint}
            </Text>
          )}
        </View>
      )}
    </Pressable>
  );
}
export function Field({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const { colors, fontSize } = useTheme();
  const ring = useFocusRing();
  return (
    <View style={{ gap: 5 }}>
      <Label tone="foregroundMuted">{label}</Label>
      <TextInput
        {...ring.handlers}
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        style={{
          ...ring.style,
          color: colors.foreground,
          fontSize: fontSize?.base ?? 14,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 8,
          padding: 10,
          backgroundColor: colors.surface0,
        }}
      />
    </View>
  );
}
export function sizeText(bytes: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (
    (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][unit]
  );
}
type Tone = keyof PluginTheme["colors"];
const mono = Platform.OS === "ios" ? "Menlo" : "monospace";

export function Divider() {
  const { colors } = useTheme();
  return <View style={{ height: 1, backgroundColor: colors.border }} />;
}

export function Tint({ tone }: { tone: Tone }) {
  const { colors } = useTheme();
  return (
    <View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        { backgroundColor: colors[tone], opacity: 0.12 },
      ]}
    />
  );
}

function Dot({ tone }: { tone: Tone }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: colors[tone],
      }}
    />
  );
}

export function Inline({
  label,
  tone = "foregroundMuted",
  icon,
  code = false,
}: {
  label: string;
  tone?: Tone;
  icon?: string;
  code?: boolean;
}) {
  const { colors, fontSize } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        minWidth: 0,
        maxWidth: "100%",
        flexShrink: 1,
        gap: 5,
      }}
    >
      {icon && <Icon name={icon} color={colors[tone]} size={14} />}
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={{
          minWidth: 0,
          flexShrink: 1,
          color: colors[tone],
          fontFamily: code ? mono : undefined,
          fontSize: fontSize?.sm ?? 12,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function Status({ label, tone }: { label: string; tone: Tone }) {
  const { colors, fontSize } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        minWidth: 0,
        maxWidth: "100%",
      }}
    >
      <Dot tone={tone} />
      <Text
        style={{
          color: colors.foreground,
          fontWeight: "500",
          flexShrink: 1,
          fontSize: fontSize?.sm ?? 12,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function DiskSize({ label }: { label: string }) {
  const { colors, fontSize } = useTheme();
  return (
    <Text
      style={{
        color: colors.foregroundMuted,
        fontSize: fontSize?.sm ?? 12,
        fontVariant: ["tabular-nums"],
        flexShrink: 0,
        textAlign: "right",
        maxWidth: "100%",
      }}
    >
      {label}
    </Text>
  );
}

export function PoolPath({ root, path }: { root: string; path: string }) {
  const { colors, fontSize } = useTheme();
  const t = useT();
  const toast = useToast();
  const ring = useFocusRing();
  return (
    <Pressable
      {...ring.handlers}
      accessibilityRole="button"
      accessibilityLabel={t("copy") + " · " + path}
      hitSlop={3}
      onPress={() =>
        void copyText(path).then(
          () => toast.show(t("copied")),
          () => toast.error(t("copyFailed")),
        )
      }
      style={({ pressed }) => ({
        ...ring.style,
        flexDirection: "row",
        alignSelf: "flex-start",
        alignItems: "center",
        gap: 6,
        minWidth: 0,
        minHeight: 24,
        flexShrink: 1,
        maxWidth: "100%",
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={{
          minWidth: 0,
          flexShrink: 1,
          color: colors.foregroundMuted,
          fontFamily: mono,
          fontSize: fontSize?.sm ?? 12,
        }}
      >
        {relativePath(root, path)}
      </Text>
      <Icon name="Copy" color={colors.foregroundMuted} size={13} />
    </Pressable>
  );
}

export function PoolHeading({ pool }: { pool: PoolDto }) {
  const t = useT();
  const { colors, fontSize } = useTheme();
  return (
    <Row>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minWidth: 0,
          maxWidth: "100%",
        }}
      >
        <Text
          selectable
          numberOfLines={1}
          ellipsizeMode="middle"
          style={{
            flexShrink: 1,
            minWidth: 0,
            fontWeight: "600",
            color: colors.foreground,
            fontSize: fontSize?.lg ?? 16,
          }}
        >
          {pool.name}
        </Text>
        <Status label={t(pool.status)} tone={statusTone[pool.status]} />
      </View>
      {pool.isBuilding && (
        <View
          style={{
            borderRadius: 5,
            paddingVertical: 3,
            paddingHorizontal: 6,
            maxWidth: "100%",
            overflow: "hidden",
          }}
        >
          <Tint tone="accent" />
          <Inline
            icon="Hammer"
            tone="accent"
            label={[t("building"), pool.buildProcess]
              .filter(Boolean)
              .join(" · ")}
          />
        </View>
      )}
    </Row>
  );
}

// Keep the last reading for this path through a transient null snapshot.
// The summary and displayed rows must use the same readings.
export function usePoolCapacity(pools: PoolDto[], batch?: PoolDto[]) {
  const queried = useMemo(
    () => new Map(batch?.map((pool) => [pool.id, pool])),
    [batch],
  );
  const previous = useRef<ReadonlyMap<string, PoolDto> | undefined>(undefined);
  const capacity = useMemo(
    () => poolCapacity(pools, queried, previous.current),
    [pools, queried],
  );
  useEffect(() => {
    previous.current = new Map(capacity.rows.map((pool) => [pool.id, pool]));
  }, [capacity.rows]);
  return { ...capacity, queried };
}

export function PoolDetails({
  pool,
  root,
  actions,
  compact,
  measuring = false,
  error = false,
  hideUnknownDisk = false,
}: {
  pool: PoolDto;
  root: string;
  actions?: ReactNode;
  compact?: boolean;
  measuring?: boolean;
  error?: boolean;
  hideUnknownDisk?: boolean;
}) {
  const t = useT();
  const { colors, fontSize } = useTheme();
  const bytes = pool.diskBytes;
  const unavailable = !measuring && (error || pool.diskPending === false);
  const bottomActions = compact && pool.status !== "free";
  const owner = pool.status === "leased" && pool.ownerWorkspaces[0];
  const origin =
    pool.status === "dirty" && pool.lastOwner
      ? pendingOriginLabel(pool.lastOwner, t)
      : "";
  const filesPreview =
    pool.status === "dirty"
      ? dirtyFilesPreview(
          pool.dirtyFiles,
          pool.dirtyFileCount,
          t,
          compact ? 2 : 3,
        )
      : null;
  return (
    <View style={{ gap: 5, minWidth: 0, width: "100%" }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          minWidth: 0,
          alignItems: "center",
          gap: 8,
        }}
      >
        <View
          style={{
            flexGrow: 1,
            flexShrink: 1,
            minWidth: 0,
            flexBasis: 150,
            maxWidth: "100%",
          }}
        >
          <PoolHeading pool={pool} />
        </View>
        {!bottomActions && actions}
      </View>
      {owner && (
        <Inline
          icon="CornerDownRight"
          tone="foreground"
          label={owner.title.trim() || owner.id}
        />
      )}
      {!!origin && <Inline icon="History" tone="foreground" label={origin} />}
      {pool.status !== "missing" && (
        <Row>
          <Inline
            icon="GitBranch"
            code={!!pool.branch}
            tone={pool.branch ? "foreground" : "foregroundMuted"}
            label={branchLabel(pool, t)}
          />
          {pool.dirtyFileCount > 0 && (
            <Inline
              icon="FilePenLine"
              label={t("files", { count: pool.dirtyFileCount })}
            />
          )}
          {pool.unmergedCount > 0 && (
            <Inline
              icon="GitCommitHorizontal"
              label={t("commits", { count: pool.unmergedCount })}
            />
          )}
        </Row>
      )}
      {filesPreview && (
        <Inline
          icon="FileText"
          code
          tone="foregroundMuted"
          label={filesPreview}
        />
      )}
      <View style={{ minWidth: 0, gap: 3 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minWidth: 0,
          }}
        >
          <PoolPath root={root} path={pool.path} />
          {pool.status !== "missing" &&
            (!hideUnknownDisk || bytes !== null) && (
              <DiskSize
                label={
                  bytes !== null
                    ? sizeText(bytes)
                    : t(unavailable ? "unknownSize" : "measuring")
                }
              />
            )}
        </View>
        {!!pool.notes.trim() && (
          <Text
            selectable
            style={{
              minWidth: 0,
              maxWidth: "100%",
              color: colors.foregroundMuted,
              fontSize: fontSize?.base ?? 14,
            }}
          >
            {pool.notes}
          </Text>
        )}
      </View>
      {bottomActions && actions}
    </View>
  );
}

export function ChoiceRow({
  icon,
  label,
  hint,
  selected,
  disabled = false,
  onPress,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { colors, fontSize } = useTheme();
  const ring = useFocusRing();
  return (
    <Pressable
      {...ring.handlers}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled }}
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => ({
        ...ring.style,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 9,
        minHeight: 46,
        borderRadius: 9,
        overflow: "hidden",
        backgroundColor: pressed ? colors.surface2 : undefined,
        opacity: disabled ? 0.6 : 1,
      })}
    >
      {selected && <Tint tone="accent" />}
      {icon}
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={{
            color: colors.foreground,
            fontSize: fontSize?.base ?? 14,
            fontWeight: selected ? "600" : "500",
          }}
        >
          {label}
        </Text>
        {hint && (
          <Text
            numberOfLines={1}
            ellipsizeMode="middle"
            style={{
              color: colors.foregroundMuted,
              fontSize: fontSize?.sm ?? 12,
            }}
          >
            {hint}
          </Text>
        )}
      </View>
      {selected && <Icon name="Check" size={18} color={colors.accent} />}
    </Pressable>
  );
}
