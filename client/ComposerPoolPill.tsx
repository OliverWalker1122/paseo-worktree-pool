import { useState, type ComponentType } from "react";
import { View } from "react-native";
import {
  useRpc,
  useSettings,
  useAgent,
  useWorkspace,
  usePaseo,
  openExternalUrl,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useMutation } from "@tanstack/react-query";
import { globalSettingsDef } from "../shared/settings";
import { getProjectState, releaseLease } from "../shared/contracts";
import { usePools, isLease } from "./store";
import {
  localTarget,
  selectAgent,
  leasesForAgent,
  expansionHint,
  blankWorkspace,
} from "./local-pool";
import { useWorkspacePool } from "./WorkspaceBadge";
import { managerId, useT } from "./locale";
import { assignmentChoices, relativePath } from "./presentation";
import {
  Button,
  Label,
  PoolDetails,
  usePoolCapacity,
  Row,
  Divider,
  Status,
  ActionBar,
  ChoiceRow,
} from "./ui";

export function ComposerPoolPill({
  workspaceId,
  agentId,
  LocalPopover,
  openPopover,
  Popover,
}: PluginComposerPillItemProps & {
  LocalPopover: ComponentType<PluginComposerPillPopoverProps>;
  Popover: ComponentType<PluginComposerPillPopoverProps>;
}) {
  const t = useT();
  const match = useWorkspacePool(workspaceId);
  if (!match)
    return (
      <LocalPill
        workspaceId={workspaceId}
        agentId={agentId}
        open={() => openPopover(LocalPopover)}
      />
    );
  const building = typeof match !== "string" && match.pool.isBuilding;
  const name = typeof match === "string" ? match : match.pool.name;
  return (
    <ComposerPill
      icon={building ? "Hammer" : "FolderGit2"}
      label={building ? name + " · " + t("building") : name}
      onPress={() => openPopover(Popover)}
    />
  );
}

function openWorkspace(host: string, id: string) {
  return openExternalUrl(
    "paseo://h/" +
      encodeURIComponent(host) +
      "/workspace/" +
      encodeURIComponent(id),
  );
}

function ReturnButton({ id, close }: { id: string; close: () => void }) {
  const t = useT();
  const toast = useToast();
  const release = useRpc(releaseLease);
  const action = useMutation({
    mutationFn: () => release({ workspaceId: id }),
    onSuccess: () => close(),
    onError: (error) => toast.error(t("failed") + " · " + error.message),
  });
  return (
    <Button
      compact
      stretch
      icon="Undo2"
      label={t("returnWorktree")}
      disabled={action.isPending}
      onPress={() => action.mutate()}
    />
  );
}

export function PoolStatusPopover({
  workspaceId,
  host,
  layout,
  theme,
  openScreen,
  close,
}: PluginComposerPillPopoverProps) {
  const t = useT();
  const match = useWorkspacePool(workspaceId);
  const target = typeof match === "string" ? null : match;
  const read = useRpc(getProjectState);
  const pool = target?.pool;
  const disk = useQuery({
    queryKey: ["worktree-pool", host.id, "disk", target?.repoRoot, pool?.id],
    enabled: !!pool && pool.status !== "missing",
    queryFn: async () => {
      if (!target) return null;
      const state = await read({
        repoRoot: target.repoRoot,
        poolId: target.pool.id,
        includeDiskSize: true,
      });
      return state.pools.find((p) => p.id === target.pool.id) ?? null;
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnMount: "always",
  });
  const { rows } = usePoolCapacity(
    pool ? [pool] : [],
    disk.data ? [disk.data] : undefined,
  );
  return (
    <View
      style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
    >
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ gap: 12, padding: layout.compact ? 14 : 18 }}
      >
        {pool ? (
          <>
            <PoolDetails
              pool={rows[0]}
              root={target.repoRoot}
              measuring={disk.isFetching}
              error={!!disk.error}
            />
            {disk.error && (
              <Label tone="statusDanger">
                {t("failed")} · {disk.error.message}
              </Label>
            )}
          </>
        ) : (
          <Label>{typeof match === "string" ? match : t("unavailable")}</Label>
        )}
        <Divider />
        {isLease(pool?.ownerWorkspaces.find((w) => w.id === workspaceId)) && (
          <ActionBar>
            <ReturnButton id={workspaceId} close={close} />
          </ActionBar>
        )}
        <ActionBar>
          {pool && pool.status !== "missing" && (
            <Button
              compact
              stretch
              icon="RefreshCw"
              label={t(disk.isFetching ? "measuring" : "refreshDisk")}
              disabled={disk.isFetching}
              onPress={() => void disk.refetch()}
            />
          )}
          <Button
            compact
            stretch
            icon="Settings2"
            label={t("manage")}
            onPress={() => {
              close();
              openScreen({
                screenId: managerId,
                params: target
                  ? {
                      ...(target.projectId
                        ? { projectId: target.projectId }
                        : {}),
                      repoRoot: target.repoRoot,
                      poolId: target.pool.id,
                    }
                  : {},
              });
            }}
          />
        </ActionBar>
      </ScrollView>
    </View>
  );
}

function useLocal(workspaceId: string, agentId: string) {
  const workspace = useWorkspace(
    workspaceId,
    ({ projectId, directory, kind }) => ({ projectId, directory, kind }),
  );
  const agent = useAgent(agentId, selectAgent);
  const project = usePools(
    (s) => s?.byProject.get(workspace?.projectId ?? "") ?? null,
  );
  const local = localTarget(workspace, project, agent);
  return local && { ...local, leases: leasesForAgent(local.project, agentId) };
}
function LocalPill({
  workspaceId,
  agentId,
  open,
}: {
  workspaceId: string;
  agentId: string;
  open: () => void;
}) {
  const t = useT();
  const local = useLocal(workspaceId, agentId);
  if (!local) return null;
  const { project, leases } = local;
  const first = leases[0]?.pool;
  const label = first
    ? first.name +
      (first.isBuilding ? " · " + t("building") : "") +
      (leases.length > 1 ? " +" + (leases.length - 1) : "")
    : t("poolCapacity", {
        free: project.pools.filter((p) => p.status === "free").length,
        total: project.pools.length,
      });
  return (
    <ComposerPill
      icon={first?.isBuilding ? "Hammer" : "FolderGit2"}
      label={label}
      onPress={open}
    />
  );
}

type Local = NonNullable<ReturnType<typeof useLocal>>;
type LocalProps = PluginComposerPillPopoverProps & { local: Local };

export function LocalPoolPopover(props: PluginComposerPillPopoverProps) {
  const t = useT();
  const local = useLocal(props.workspaceId, props.agentId);
  if (!local) return <Label>{t("unavailable")}</Label>;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
      contentContainerStyle={{
        gap: 12,
        padding: props.layout.compact ? 14 : 18,
      }}
    >
      {local.leases.length ? (
        <LeasedPoolPopover {...props} local={local} />
      ) : (
        <IndependentWorkspace {...props} local={local} />
      )}
      <Divider />
      <Button
        tone="quiet"
        icon="Settings2"
        label={t("manage")}
        onPress={() => {
          props.close();
          props.openScreen({
            screenId: managerId,
            params: {
              projectId: local.workspace.projectId,
              repoRoot: local.project.repoRoot,
            },
          });
        }}
      />
    </ScrollView>
  );
}

function LeasedPoolPopover({ local, host, close }: LocalProps) {
  const t = useT();
  const toast = useToast();
  return (
    <>
      {local.leases.map(({ pool, workspaceId }) => (
        <View key={workspaceId} style={{ gap: 8 }}>
          <PoolDetails
            pool={pool}
            root={local.project.repoRoot}
            hideUnknownDisk
          />
          <Button
            sheet
            icon="ArrowUpRight"
            label={t("openChanges")}
            onPress={() =>
              void openWorkspace(host.id, workspaceId).then(close, () =>
                toast.error(t("failed")),
              )
            }
          />
          <ActionBar>
            <ReturnButton id={workspaceId} close={close} />
          </ActionBar>
        </View>
      ))}
    </>
  );
}

function IndependentWorkspace({ local, theme, host, close }: LocalProps) {
  const t = useT();
  const toast = useToast();
  const paseo = usePaseo();
  const settings = useSettings(globalSettingsDef);
  const [picked, setPicked] = useState("auto");
  const [busy, setBusy] = useState(false);
  const { workspace, project } = local;
  const { free, next } = assignmentChoices(project.pools);
  const preferred = picked === "auto" ? undefined : picked;
  const selected = free.find((p) => p.id === preferred);
  const stale = !!preferred && !selected;
  const hint = expansionHint(
    settings.status === "ready" ? settings.values : undefined,
    project.pools.length,
  );
  const disabled =
    busy || stale || (!preferred && !free.length && hint !== "willExpand");
  async function start() {
    if (disabled) return;
    setBusy(true);
    try {
      const ws = await paseo.workspaces.create(
        blankWorkspace(workspace, preferred),
      );
      close();
      await openWorkspace(host.id, ws.id);
    } catch {
      toast.error(t("failed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Row>
        <Label heading>{t("title")}</Label>
        <Status
          tone={free.length ? "statusSuccess" : "statusWarning"}
          label={t("availability", {
            free: free.length,
            total: project.pools.length,
          })}
        />
      </Row>
      <Label>{t("localHint")}</Label>
      <View style={{ gap: 4 }}>
        <ChoiceRow
          icon={
            <Icon
              name="Shuffle"
              size={17}
              color={theme.colors.foregroundMuted}
            />
          }
          label={t("auto")}
          hint={next ? t("autoNext", { name: next }) : undefined}
          selected={picked === "auto"}
          disabled={busy}
          onPress={() => setPicked("auto")}
        />
        {free.map((p) => (
          <ChoiceRow
            key={p.id}
            icon={
              <Icon
                name="FolderGit2"
                size={17}
                color={theme.colors.foregroundMuted}
              />
            }
            label={p.name}
            hint={relativePath(project.repoRoot, p.path)}
            selected={picked === p.id}
            disabled={busy}
            onPress={() => setPicked(p.id)}
          />
        ))}
      </View>
      {selected && (
        <PoolDetails
          key={selected.id}
          pool={selected}
          root={project.repoRoot}
          hideUnknownDisk
        />
      )}
      <Divider />
      {!free.length && (
        <Label
          tone={hint === "willExpand" ? "foregroundMuted" : "statusWarning"}
        >
          {t(hint)}
        </Label>
      )}
      {stale && <Label tone="statusWarning">{t("unavailable")}</Label>}
      <Button
        sheet
        icon="FolderPlus"
        label={t("blankWorkspace")}
        tone="primary"
        disabled={disabled}
        onPress={() => void start()}
      />
    </>
  );
}
