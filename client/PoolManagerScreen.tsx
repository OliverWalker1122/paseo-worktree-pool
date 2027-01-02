import { useEffect, useRef, useState, type ReactNode } from "react";
import { View, Text, Pressable, Switch } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  usePaseo,
  useProjects,
  useRpc,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  SidebarRow,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  getProjectState,
  setProjectConfig,
  updatePool,
  resolveDirty,
  releaseLease,
  type PoolDto,
} from "../shared/contracts";
import { useT, managerId } from "./locale";
import { usePools, isLease } from "./store";
import { PoolList } from "./PoolList";
import { ProjectPicker } from "./ProjectPicker";
import {
  dirtyActions,
  reordered,
  shortBase,
  statusTone,
  resolveLiveProject,
  resolveProject,
  managerSelection,
} from "./presentation";
import {
  Button,
  Inline,
  DiskSize,
  sizeText,
  Divider,
  Status,
  Field,
  Label,
  Row,
  PoolDetails,
  usePoolCapacity,
  useFocusRing,
  useTheme,
} from "./ui";
import { PoolDialog, type Dialog } from "./PoolDialog";

export function PoolSidebar({
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const count = usePools((s) => s?.dirty ?? 0);
  return (
    <SidebarRow
      icon="FolderGit2"
      active={currentScreen?.screenId === managerId}
      trailing={
        count ? (
          <Text
            style={{
              color: theme.colors.statusWarning,
              backgroundColor: theme.colors.surface2,
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 10,
              fontWeight: "600",
              fontSize: theme.fontSize?.sm ?? 12,
            }}
          >
            {count}
          </Text>
        ) : null
      }
      onPress={() => openScreen({ screenId: managerId })}
    />
  );
}

type ManagerProps = PluginScreenProps & {
  openSettings: () => void;
  reconnect?: () => void;
};
export function PoolManagerScreen(props: ManagerProps) {
  const { host, params } = props;
  return (
    <Manager
      key={JSON.stringify([host.id, params.projectId, params.repoRoot])}
      {...props}
    />
  );
}

function Manager(props: ManagerProps) {
  const { params, host } = props;
  const t = useT();
  const paseo = usePaseo();
  const refs = useProjects({ hosts: [host.id] });
  const projects = useQuery({
    queryKey: ["worktree-pool", host.id, "projects", refs.map((p) => p.id)],
    queryFn: async () => (await paseo.projects.list()).projects,
    placeholderData: (previous) => previous,
    retry: false,
  });
  const [choice, choose] = useState<string>();
  const [timedOut, setTimedOut] = useState(false);
  const offline = usePools((s) => s?.offline);
  const wasOffline = useRef(false);
  const latestProjects = useRef({
    isError: projects.isError,
    refetch: projects.refetch,
  });
  latestProjects.current = {
    isError: projects.isError,
    refetch: projects.refetch,
  };
  useEffect(() => {
    if (
      wasOffline.current &&
      offline === false &&
      latestProjects.current.isError
    )
      void latestProjects.current.refetch();
    wasOffline.current = !!offline;
  }, [offline]);
  const list = projects.data ?? [];
  const project = usePools((snapshot) =>
    resolveProject(list, choice, params, snapshot),
  );
  const { projectId, nextChoice, waiting } = managerSelection(
    project,
    choice,
    params,
    offline,
    timedOut,
  );
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setTimedOut(true), 1500);
    return () => clearTimeout(timer);
  }, [waiting]);
  useEffect(() => {
    // A pending host list is not evidence that the selected project was removed.
    if (projects.data && !projects.isPlaceholderData && choice !== nextChoice)
      choose(nextChoice);
  }, [projects.data, projects.isPlaceholderData, choice, nextChoice]);
  const selector =
    projects.isPending || waiting ? (
      <Label>{t("loading")}</Label>
    ) : projects.error ? (
      <Row>
        <Label tone="statusDanger">
          {t("failed")} · {projects.error.message}
        </Label>
        <Button
          icon="RefreshCw"
          label={t("refresh")}
          onPress={() => {
            props.reconnect?.();
            void projects.refetch();
          }}
        />
      </Row>
    ) : !project ? (
      <Label>{t("noProject")}</Label>
    ) : (
      <ProjectPicker
        projects={list}
        refs={refs}
        current={project}
        choose={choose}
        compact={props.layout.compact}
      />
    );
  return (
    <ProjectManager
      key={projectId}
      {...props}
      projectId={projectId}
      offline={!!offline}
      selector={selector}
    />
  );
}

function ProjectManager({
  openSettings,
  reconnect,
  projectId,
  host,
  layout,
  navigation,
  params,
  theme,
  selector,
  offline,
}: ManagerProps & {
  projectId: string;
  selector: ReactNode;
  offline: boolean;
}) {
  const t = useT();
  const toast = useToast();
  const { colors } = theme;
  const [narrow, setNarrow] = useState(false);
  const compact = layout.compact || narrow;
  const read = useRpc(getProjectState);
  const configure = useRpc(setProjectConfig);
  const update = useRpc(updatePool);
  const release = useRpc(releaseLease);
  const resolve = useRpc(resolveDirty);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const ring = useFocusRing();
  const [expanded, expand] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [pendingOrder, setPendingOrder] = useState<{
    order: string;
    from: number;
    to: number;
  } | null>(null);
  const watchVersion = useRef(0);
  watchVersion.current = usePools((snapshot) => snapshot?.version ?? 0);
  const query = useQuery({
    queryKey: ["worktree-pool", host.id, "project", projectId],
    enabled: !!projectId,
    queryFn: async () => {
      const baseVersion = watchVersion.current;
      const data = await read({ projectId, includeDiskSize: true });
      return { ...data, watchVersion: baseVersion };
    },
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const wasOffline = useRef(false);
  const latestQuery = useRef({
    isError: query.isError,
    refetch: query.refetch,
  });
  latestQuery.current = { isError: query.isError, refetch: query.refetch };
  useEffect(() => {
    if (wasOffline.current && !offline && latestQuery.current.isError)
      void latestQuery.current.refetch();
    wasOffline.current = offline;
  }, [offline]);
  // An existing subscription can paint the rows before the initial disk RPC returns.
  const live = usePools((snapshot) =>
    resolveLiveProject(
      snapshot,
      {
        repoRoot: query.data?.repoRoot,
        watchVersion: query.data?.watchVersion,
        isPending: query.isPending,
      },
      projectId,
    ),
  );
  const root = query.data?.repoRoot ?? live?.repoRoot;
  const config = live === undefined ? query.data?.config : live;
  const source = (live === undefined ? query.data?.pools : live?.pools) ?? [];
  const order = JSON.stringify(source.map((p) => p.id));
  const ordered =
    pendingOrder?.order === order
      ? reordered(source, pendingOrder.from, pendingOrder.to)
      : source;
  useEffect(() => setPendingOrder(null), [order]);
  const capacity = usePoolCapacity(ordered, query.data?.pools);
  const { rows: pools, queried } = capacity;
  // A new or restored tree is absent from the last measurement batch.
  const added = source
    .filter(
      (p) =>
        p.status !== "missing" &&
        (!queried.has(p.id) || queried.get(p.id)?.status === "missing"),
    )
    .map((p) => p.id)
    .join(",");
  const refetch = query.refetch;
  useEffect(() => {
    if (added && !query.isPending) void refetch({ cancelRefetch: false });
  }, [added, query.isPending, refetch]);
  const action = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSuccess: () => {
      setDialog(null);
      if (live === undefined) void query.refetch();
    },
    onError: (error) => {
      setPendingOrder(null);
      toast.error(t("failed") + " · " + error.message);
      if (live === undefined) void query.refetch();
    },
  });
  const busy = action.isPending;
  const run = action.mutate;
  const base = config?.defaultBaseRef ?? "";
  const branch = shortBase(
    base ||
      query.data?.defaultBranch ||
      pools[0]?.baseRef ||
      t("defaultBranch"),
  );
  const refresh = (
    <Button
      tone="quiet"
      iconOnly
      icon="RefreshCw"
      label={t(query.isFetching ? "loading" : "refresh")}
      disabled={query.isFetching || busy}
      onPress={() => {
        reconnect?.();
        void query.refetch();
      }}
    />
  );
  const createActions = (
    <Row>
      <Button
        compact={compact}
        icon="Plus"
        label={t(pools.length ? "add" : "first")}
        tone="primary"
        disabled={busy}
        onPress={() => setDialog({ kind: "add" })}
      />
      <Button
        compact={compact}
        icon="FolderSearch"
        label={t("scan")}
        disabled={busy}
        onPress={() => setDialog({ kind: "scan" })}
      />
      {pools.length > 0 && refresh}
    </Row>
  );
  function actions(pool: PoolDto) {
    if (!root) return null;
    const key = { repoRoot: root, poolId: pool.id };
    const open = (kind: "edit" | "remove" | "more") =>
      setDialog({ kind, poolId: pool.id, status: pool.status });
    const owner = pool.ownerWorkspaces[0];
    const missing = pool.status === "missing";
    const { releaseLabel } = dirtyActions(pool);
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          minWidth: 0,
          flexShrink: 1,
          flexWrap: "wrap",
          gap: compact ? 4 : 8,
          maxWidth: "100%",
        }}
      >
        {pool.status === "leased" ? (
          <>
            <Button
              compact={compact}
              icon="ArrowUpRight"
              label={t("jump")}
              disabled={busy || !owner || !navigation}
              onPress={() =>
                navigation?.openWorkspace({ workspaceId: owner.id })
              }
            />
            {pool.ownerWorkspaces.length === 1 && isLease(owner) && (
              <Button
                compact={compact}
                icon="Undo2"
                label={t("returnWorktree")}
                disabled={busy}
                onPress={() => run(() => release({ workspaceId: owner.id }))}
              />
            )}
          </>
        ) : pool.status === "dirty" ? (
          <>
            <Button
              compact={compact}
              icon={compact ? undefined : "FolderOpen"}
              label={t("reopen")}
              disabled={busy || pool.isBuilding}
              onPress={() =>
                run(async () => {
                  const result = await resolve({
                    ...key,
                    projectId,
                    action: "reopen_workspace",
                  });
                  if (result.reopenedWorkspaceId)
                    navigation?.openWorkspace({
                      workspaceId: result.reopenedWorkspaceId,
                    });
                })
              }
            />
            {releaseLabel && (
              <Button
                compact={compact}
                icon={
                  compact
                    ? undefined
                    : releaseLabel === "keepBranchRelease"
                      ? "GitBranch"
                      : "ArchiveRestore"
                }
                label={t(releaseLabel)}
                tone="quiet"
                disabled={busy || pool.isBuilding}
                onPress={() =>
                  run(() =>
                    resolve({ ...key, projectId, action: "stash_and_release" }),
                  )
                }
              />
            )}
          </>
        ) : (
          <Button
            compact={compact}
            icon="Pencil"
            iconOnly={!missing}
            tone="quiet"
            label={t("edit")}
            disabled={busy}
            onPress={() => open("edit")}
          />
        )}
        {missing ? (
          <Button
            compact={compact}
            icon="Trash2"
            label={t("remove")}
            tone="danger"
            disabled={busy || !!owner}
            onPress={() => open("remove")}
          />
        ) : (
          <Button
            compact={compact}
            icon="MoreHorizontal"
            iconOnly
            tone="quiet"
            label={t("more")}
            disabled={busy}
            onPress={() => open("more")}
          />
        )}
      </View>
    );
  }
  return (
    <ScrollView
      style={{
        flex: 1,
        minWidth: 0,
        maxWidth: "100%",
        backgroundColor: colors.surface0,
      }}
      onLayout={({ nativeEvent }) => setNarrow(nativeEvent.layout.width < 680)}
      scrollEnabled={!draggingId}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        padding: compact ? 12 : 24,
        gap: 16,
        minWidth: 0,
        width: "100%",
        alignSelf: "center",
        maxWidth: 980,
      }}
    >
      {offline && (
        <Row>
          <Label tone="statusWarning">{t("offline")}</Label>
          <Button
            tone="quiet"
            icon="RefreshCw"
            label={t("refresh")}
            onPress={() => {
              reconnect?.();
              void query.refetch();
            }}
          />
        </Row>
      )}
      <View
        style={{
          minWidth: 0,
          maxWidth: "100%",
          backgroundColor: colors.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          paddingHorizontal: compact ? 12 : 18,
          paddingVertical: 12,
          gap: 10,
        }}
      >
        <View
          style={{
            minWidth: 0,
            width: "100%",
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "stretch" : "center",
            gap: 8,
          }}
        >
          <View
            style={{
              flex: compact ? undefined : 1,
              minWidth: 0,
              width: compact ? "100%" : undefined,
            }}
          >
            {selector}
          </View>
          {root && (
            <View
              style={{
                minWidth: 0,
                width: compact ? "100%" : undefined,
                flexShrink: 1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <Label>{t("enable")}</Label>
              <Switch
                accessibilityLabel={t("enable")}
                trackColor={{ false: colors.border, true: colors.accent }}
                {...(layout.platform === "web" && {
                  activeThumbColor: colors.accentForeground,
                })}
                thumbColor={
                  config?.enabled ? colors.accentForeground : colors.surface0
                }
                ios_backgroundColor={colors.border}
                value={config?.enabled ?? false}
                disabled={busy}
                onValueChange={(enabled) =>
                  run(() => configure({ projectId, patch: { enabled } }))
                }
              />
            </View>
          )}
          <Button
            compact
            icon="SlidersHorizontal"
            label={t("globalSettings")}
            onPress={openSettings}
          />
        </View>
        {root && (
          <>
            <Divider />
            <Pressable
              {...ring.handlers}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => expand(!expanded)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minWidth: 0,
                maxWidth: "100%",
                ...ring.style,
                minHeight: 30,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                color={colors.foregroundMuted}
                size={15}
              />
              <Text
                style={{
                  color: colors.foregroundMuted,
                  flexShrink: 0,
                  fontSize: theme.fontSize?.base ?? 14,
                }}
              >
                {t("projectSettings")}
              </Text>
              {!expanded && (
                <View
                  style={{ minWidth: 0, flex: 1, alignItems: "flex-start" }}
                >
                  <Inline code icon="GitBranch" label={branch} />
                </View>
              )}
            </Pressable>
            {!config?.enabled && (
              <View
                style={{
                  backgroundColor: colors.surface2,
                  borderRadius: 6,
                  padding: 10,
                }}
              >
                <Label tone="foregroundMuted">{t("disabledHint")}</Label>
              </View>
            )}
            {expanded && (
              <BaseField
                key={base}
                base={base}
                placeholder={shortBase(
                  query.data?.defaultBranch ?? t("defaultBranch"),
                )}
                busy={busy}
                save={(value) =>
                  run(() =>
                    configure({
                      projectId,
                      patch: { defaultBaseRef: value || null },
                    }),
                  )
                }
              />
            )}
          </>
        )}
      </View>
      {projectId &&
        !root &&
        (query.isPending ? (
          <Label>{t("loading")}</Label>
        ) : (
          <Row>
            <Label tone="statusDanger">
              {query.error?.message ?? t("notGit")}
            </Label>
            {refresh}
          </Row>
        ))}
      {root && (
        <>
          {query.error && (
            <Label tone="statusDanger">
              {t("failed")} · {query.error.message}
            </Label>
          )}
          <View
            style={{
              minWidth: 0,
              width: "100%",
              backgroundColor: colors.surface1,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            {!pools.length ? (
              <View style={{ padding: compact ? 14 : 22, gap: 12 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Label heading>{t("total", { count: 0 })}</Label>
                  {refresh}
                </View>
                <Label tone="foregroundMuted">{t("empty")}</Label>
                {createActions}
              </View>
            ) : (
              <>
                <Summary
                  capacity={capacity}
                  compact={compact}
                  measuring={
                    query.isFetching || pools.some((p) => p.diskPending)
                  }
                  actions={createActions}
                />
                <PoolList
                  pools={pools}
                  selected={params.poolId}
                  compact={compact}
                  busy={busy || !!pendingOrder}
                  setDraggingId={setDraggingId}
                  move={(from, to) => {
                    setPendingOrder({ order, from, to });
                    run(() =>
                      update({
                        repoRoot: root,
                        poolId: pools[from].id,
                        patch: { moveOrder: to },
                      }),
                    );
                  }}
                  render={(pool) => (
                    <PoolDetails
                      key={pool.path}
                      pool={pool}
                      root={root}
                      compact={compact}
                      actions={actions(pool)}
                      measuring={query.isFetching}
                      error={!!query.error || offline}
                    />
                  )}
                />
              </>
            )}
          </View>
          {dialog && (
            <PoolDialog
              dialog={dialog}
              pools={pools}
              projectId={projectId}
              repoRoot={root}
              busy={busy}
              run={run}
              compact={compact}
              close={() => setDialog(null)}
              open={setDialog}
              jump={
                navigation
                  ? (workspaceId) => navigation.openWorkspace({ workspaceId })
                  : undefined
              }
              refresh={(poolId) =>
                run(async () => {
                  const result = await read({
                    projectId,
                    poolId,
                    includeDiskSize: true,
                  });
                  const pool = result.pools.find((p) => p.id === poolId);
                  if (pool?.diskPending === false && pool.diskBytes === null)
                    toast.error(t("unknownSize"));
                })
              }
            />
          )}
        </>
      )}
    </ScrollView>
  );
}

function Summary({
  capacity,
  compact,
  measuring,
  actions,
}: {
  capacity: ReturnType<typeof usePoolCapacity>;
  compact: boolean;
  measuring: boolean;
  actions: ReactNode;
}) {
  const t = useT();
  const { colors } = useTheme();
  const { rows, counts, bytes, unknown } = capacity;
  const disk =
    bytes !== null
      ? unknown
        ? t("diskPartial", { size: sizeText(bytes), count: unknown })
        : t("diskTotal", { size: sizeText(bytes) })
      : unknown
        ? t(measuring ? "measuring" : "unknownSize")
        : null;
  return (
    <View style={{ padding: compact ? 12 : 16, gap: 10, minWidth: 0 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          minWidth: 0,
        }}
      >
        <Row>
          <Label heading>{t("total", { count: rows.length })}</Label>
          {disk && (
            <Row>
              <Icon name="HardDrive" color={colors.foregroundMuted} size={14} />
              <DiskSize label={disk} />
            </Row>
          )}
        </Row>
        {actions}
      </View>
      <View
        style={{
          flexDirection: "row",
          gap: Math.min(3, 100 / rows.length),
          height: 6,
        }}
      >
        {rows.map(({ id, status }) => (
          <View
            key={id}
            style={{
              flex: 1,
              borderRadius: 2,
              backgroundColor: colors[statusTone[status]],
            }}
          />
        ))}
      </View>
      <Row>
        {(["free", "leased", "dirty", "missing"] as const).map(
          (status) =>
            counts[status] > 0 && (
              <Status
                key={status}
                tone={statusTone[status]}
                label={
                  counts[status] +
                  " " +
                  t(status === "dirty" ? "pending" : status)
                }
              />
            ),
        )}
      </Row>
    </View>
  );
}

function BaseField({
  base,
  placeholder,
  busy,
  save,
}: {
  base: string;
  placeholder: string;
  busy: boolean;
  save: (value: string) => void;
}) {
  const [value, setValue] = useState(base);
  const t = useT();
  return (
    <View style={{ gap: 8 }}>
      <Field
        label={t("base")}
        value={value}
        onChange={setValue}
        placeholder={placeholder}
      />
      {value.trim() !== base && (
        <Row>
          <Button
            label={t("save")}
            disabled={busy}
            onPress={() => save(value.trim())}
          />
          <Button
            label={t("cancel")}
            disabled={busy}
            onPress={() => setValue(base)}
          />
        </Row>
      )}
    </View>
  );
}
