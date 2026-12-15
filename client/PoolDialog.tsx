import { useState, type ReactNode } from "react";
import { View, Text } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import {
  archivePoolWorkspace,
  createPool,
  updatePool,
  getProjectState,
  resolveDirty,
  releaseLease,
  cleanBuildCache,
  deletePool,
  type PoolDto,
} from "../shared/contracts";
import { isLease } from "./store";
import { dirtyActions, pendingOriginLabel } from "./presentation";
import { useT } from "./locale";
import {
  Label,
  ActionBar,
  Button,
  Field,
  Inline,
  PluginModal,
  sizeText,
  Divider,
  PoolPath,
  PoolHeading,
  Tint,
  useTheme,
} from "./ui";

export type Dialog =
  | { kind: "add" | "scan" }
  | {
      kind: "more" | "edit" | "remove" | "cleanOld" | "cleanAll" | "discard";
      poolId: string;
      status: PoolDto["status"];
    }
  | {
      kind: "archiveWorkspace";
      poolId: string;
      status: PoolDto["status"];
      workspaceId: string;
      workspaceTitle: string;
    };
type Props = {
  projectId: string;
  repoRoot: string;
  busy: boolean;
  run: (operation: () => Promise<unknown>) => void;
  close: () => void;
  dialog: Dialog;
  pools: PoolDto[];
  open: (dialog: Dialog) => void;
  jump?: (id: string) => void;
  refresh: (poolId: string) => void;
  compact: boolean;
};

const icons = {
  add: "Plus",
  scan: "FolderSearch",
  more: "MoreHorizontal",
  edit: "Pencil",
  remove: "Trash2",
  cleanOld: "Brush",
  cleanAll: "Eraser",
  discard: "Undo2",
  archiveWorkspace: "Archive",
};

function ActionSheet({
  run,
  pool,
  open,
  jump,
  close,
  refresh,
  busy,
}: Props & { pool: PoolDto }) {
  const t = useT();
  const { colors, fontSize } = useTheme();
  const release = useRpc(releaseLease);
  const idle =
    pool.status !== "leased" &&
    !pool.ownerWorkspaces.length &&
    !pool.isBuilding;
  const item = (
    kind: "edit" | "remove" | "cleanOld" | "cleanAll" | "discard",
    hint?: string,
  ) => (
    <Button
      sheet
      icon={icons[kind]}
      tone={hint ? "danger" : "normal"}
      hint={hint}
      disabled={busy}
      label={t(kind === "edit" ? "editDetails" : kind)}
      onPress={() => open({ kind, poolId: pool.id, status: pool.status })}
    />
  );
  const origin =
    pool.status === "dirty" && pool.lastOwner
      ? pendingOriginLabel(pool.lastOwner, t)
      : "";
  const sourceWorkspaceId =
    pool.status === "dirty" && pool.lastOwner?.sourceWorkspaceActive
      ? pool.lastOwner.sourceWorkspaceId
      : undefined;
  const dirtyFiles = pool.status === "dirty" ? (pool.dirtyFiles ?? []) : [];
  const extraFiles = Math.max(0, pool.dirtyFileCount - dirtyFiles.length);
  return (
    <>
      <PoolHeading pool={pool} />
      {!!origin && <Inline icon="History" tone="foreground" label={origin} />}
      {dirtyFiles.length > 0 && (
        <View style={{ gap: 4 }}>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: fontSize?.sm ?? 12,
              fontWeight: "600",
            }}
          >
            {t("pendingFiles")}
          </Text>
          {dirtyFiles.map((file) => (
            <Inline
              key={file}
              icon="FileText"
              code
              tone="foregroundMuted"
              label={file}
            />
          ))}
          {extraFiles > 0 && (
            <Label tone="foregroundMuted">
              {t("moreFiles", { files: "…", count: extraFiles })}
            </Label>
          )}
        </View>
      )}
      <Divider />
      <View>
        {sourceWorkspaceId && jump && (
          <Button
            sheet
            icon="ArrowUpRight"
            label={t("openOrigin")}
            hint={pool.lastOwner?.sourceTitle || pool.lastOwner?.title}
            onPress={() => {
              close();
              jump(sourceWorkspaceId);
            }}
          />
        )}
        {pool.ownerWorkspaces.length > 1 &&
          pool.ownerWorkspaces.map((w) => (
            <View key={w.id}>
              {jump && (
                <Button
                  sheet
                  icon="ArrowUpRight"
                  label={t("jump") + " · " + (w.title || w.id)}
                  onPress={() => {
                    close();
                    jump(w.id);
                  }}
                />
              )}
              {isLease(w) && (
                <Button
                  sheet
                  icon="Undo2"
                  label={t("returnWorktree") + " · " + (w.title || w.id)}
                  disabled={busy}
                  onPress={() => run(() => release({ workspaceId: w.id }))}
                />
              )}
            </View>
          ))}
        {item("edit")}
        {idle && pool.status !== "missing" && item("cleanOld")}
        {pool.status !== "missing" && (
          <Button
            sheet
            icon="RefreshCw"
            disabled={busy}
            label={t("refreshDisk")}
            onPress={() => refresh(pool.id)}
          />
        )}
      </View>
      {pool.ownerWorkspaces.some((w) => !isLease(w)) && (
        <>
          <Divider />
          <View>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: fontSize?.sm ?? 12,
                fontWeight: "600",
                paddingHorizontal: 11,
                marginBottom: 4,
              }}
            >
              {t("danger")}
            </Text>
            {pool.ownerWorkspaces
              .filter((w) => !isLease(w))
              .map((w) => (
                <Button
                  key={w.id}
                  sheet
                  icon={icons.archiveWorkspace}
                  tone="danger"
                  hint={t("archiveWorkspaceHint")}
                  disabled={busy}
                  label={
                    pool.ownerWorkspaces.length > 1
                      ? t("archiveWorkspace") + " · " + (w.title || w.id)
                      : t("archiveWorkspace")
                  }
                  onPress={() =>
                    open({
                      kind: "archiveWorkspace",
                      poolId: pool.id,
                      status: pool.status,
                      workspaceId: w.id,
                      workspaceTitle: w.title || w.id,
                    })
                  }
                />
              ))}
          </View>
        </>
      )}
      {idle && (
        <>
          <Divider />
          <View>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: fontSize?.sm ?? 12,
                fontWeight: "600",
                paddingHorizontal: 11,
                marginBottom: 4,
              }}
            >
              {t("danger")}
            </Text>
            {pool.status !== "missing" && item("cleanAll", t("cleanAllHint"))}
            {dirtyActions(pool).canDiscard && item("discard", t("discardHint"))}
            {item("remove", t("removeHint"))}
          </View>
        </>
      )}
    </>
  );
}

function Warning({ text }: { text: string }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 10,
        alignItems: "center",
        padding: 12,
        borderRadius: 10,
        overflow: "hidden",
      }}
    >
      <Tint tone="statusDanger" />
      <Icon name="TriangleAlert" color={colors.statusDanger} size={18} />
      <Label tone="statusDanger">{text}</Label>
    </View>
  );
}

export function PoolDialog(props: Props) {
  const { colors } = useTheme();
  const { dialog, pools, busy, close } = props;
  const t = useT();
  const pool =
    "poolId" in dialog ? pools.find((p) => p.id === dialog.poolId) : undefined;
  const stale =
    "poolId" in dialog &&
    (!pool ||
      (dialog.kind === "discard" && !dirtyActions(pool).canDiscard) ||
      (dialog.kind === "archiveWorkspace" &&
        !pool.ownerWorkspaces.some((w) => w.id === dialog.workspaceId)) ||
      (dialog.kind !== "edit" &&
        dialog.kind !== "more" &&
        dialog.kind !== "archiveWorkspace" &&
        (pool.status !== dialog.status ||
          pool.isBuilding ||
          pool.ownerWorkspaces.length > 0)));
  return (
    <PluginModal
      open
      title={t(dialog.kind === "edit" ? "editDetails" : dialog.kind)}
      icon={
        <Icon
          name={icons[dialog.kind]}
          size={19}
          color={
            dialog.kind === "remove" ||
            dialog.kind === "discard" ||
            dialog.kind === "cleanAll" ||
            dialog.kind === "archiveWorkspace"
              ? colors.statusDanger
              : colors.foreground
          }
        />
      }
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      contentContainerStyle={{ padding: props.compact ? 14 : 20, gap: 12 }}
    >
      {stale ? (
        <Label tone="statusWarning">{t("unavailable")}</Label>
      ) : dialog.kind === "more" && pool ? (
        <ActionSheet {...props} pool={pool} />
      ) : dialog.kind === "scan" ? (
        <ImportForm {...props} />
      ) : dialog.kind === "add" || dialog.kind === "edit" ? (
        <Editor {...props} pool={pool} />
      ) : (
        pool && <ConfirmAction {...props} pool={pool} />
      )}
    </PluginModal>
  );
}

function DialogActions({
  busy,
  close,
  children,
}: Pick<Props, "busy" | "close"> & { children: ReactNode }) {
  const t = useT();
  return (
    <ActionBar>
      <Button
        tone="quiet"
        label={t("cancel")}
        disabled={busy}
        onPress={close}
      />
      {children}
    </ActionBar>
  );
}

function Editor({
  pool,
  projectId,
  repoRoot,
  busy,
  close,
  run,
}: Props & { pool?: PoolDto }) {
  const [name, setName] = useState(pool?.name ?? "");
  const [notes, setNotes] = useState(pool?.notes ?? "");
  const [path, setPath] = useState("");
  const t = useT();
  const create = useRpc(createPool);
  const update = useRpc(updatePool);
  return (
    <>
      <Field label={t("name")} value={name} onChange={setName} />
      {pool ? (
        <PoolPath root={repoRoot} path={pool.path} />
      ) : (
        <Field
          label={t("path")}
          value={path}
          onChange={setPath}
          placeholder={t("defaultPath")}
        />
      )}
      <Field label={t("notes")} value={notes} onChange={setNotes} />
      <DialogActions busy={busy} close={close}>
        <Button
          label={t(pool ? "save" : "add")}
          tone="primary"
          disabled={busy || !name.trim()}
          onPress={() =>
            run(() =>
              pool
                ? update({ repoRoot, poolId: pool.id, patch: { name, notes } })
                : create({
                    projectId,
                    items: [{ name, notes, path: path.trim() || undefined }],
                  }),
            )
          }
        />
      </DialogActions>
    </>
  );
}

function ImportForm({ projectId, repoRoot, busy, close, run }: Props) {
  const { colors } = useTheme();
  const t = useT();
  const read = useRpc(getProjectState);
  const create = useRpc(createPool);
  const scan = useQuery({
    queryKey: ["worktree-pool", "scan", projectId, repoRoot],
    queryFn: async () =>
      (await read({ projectId, includeCandidates: true })).candidates ?? [],
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const [names, rename] = useState(new Map<string, string>());
  const [excluded, exclude] = useState(new Set<string>());
  if (scan.isPending) return <Label>{t("loading")}</Label>;
  if (scan.error)
    return (
      <>
        <Label tone="statusDanger">
          {t("failed")} · {scan.error.message}
        </Label>
        <Button label={t("refresh")} onPress={() => void scan.refetch()} />
      </>
    );
  if (!scan.data.length) return <Label>{t("noCandidates")}</Label>;
  const items = scan.data
    .filter((p) => !excluded.has(p.path))
    .map((p) => ({ path: p.path, name: names.get(p.path) ?? p.name }));
  return (
    <>
      {scan.data.map(({ name, path, branch }) => (
        <View
          key={path}
          style={{
            gap: 6,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: excluded.has(path) ? colors.border : colors.accent,
            backgroundColor: colors.surface1,
            padding: 12,
          }}
        >
          <SettingsSwitch
            label={name}
            hint={branch ?? t("snapshot")}
            value={!excluded.has(path)}
            disabled={busy}
            onValueChange={(checked) => {
              const next = new Set(excluded);
              if (checked) next.delete(path);
              else next.add(path);
              exclude(next);
            }}
          />
          <PoolPath root={repoRoot} path={path} />
          {!excluded.has(path) && (
            <Field
              label={t("name")}
              value={names.get(path) ?? name}
              onChange={(value) =>
                rename((prev) => new Map(prev).set(path, value))
              }
            />
          )}
        </View>
      ))}
      <DialogActions busy={busy} close={close}>
        <Button
          icon="FolderInput"
          label={t("importTrees") + " · " + items.length}
          tone="primary"
          disabled={busy || !items.length || items.some((i) => !i.name.trim())}
          onPress={() =>
            run(() => create({ projectId, items, enableProject: true }))
          }
        />
      </DialogActions>
    </>
  );
}

function ConfirmAction({
  dialog,
  repoRoot,
  pool,
  busy,
  close,
  run,
}: Props & { pool: PoolDto }) {
  const [physical, confirmPhysical] = useState(false);
  const t = useT();
  const toast = useToast();
  const remove = useRpc(deletePool);
  const resolve = useRpc(resolveDirty);
  const clean = useRpc(cleanBuildCache);
  const archive = useRpc(archivePoolWorkspace);
  const key = { repoRoot, poolId: pool.id };
  const kind = dialog.kind;
  return (
    <>
      <PoolHeading pool={pool} />
      <PoolPath root={repoRoot} path={pool.path} />
      {dialog.kind === "archiveWorkspace" ? (
        <>
          <Inline
            icon="CornerDownRight"
            tone="foreground"
            label={dialog.workspaceTitle}
          />
          <Warning text={t("archiveWorkspaceWarning")} />
          <DialogActions busy={busy} close={close}>
            <Button
              label={t("archiveWorkspace")}
              tone="danger"
              disabled={busy}
              onPress={() =>
                run(() => archive({ workspaceId: dialog.workspaceId }))
              }
            />
          </DialogActions>
        </>
      ) : kind === "remove" ? (
        physical ? (
          <>
            <Warning text={t("deleteWarning")} />
            {pool.status === "dirty" && <Warning text={t("discardWarning")} />}
            <DialogActions busy={busy} close={close}>
              <Button
                label={t("deleteDisk")}
                tone="danger"
                disabled={busy}
                onPress={() =>
                  run(() =>
                    remove({
                      ...key,
                      mode: "delete_disk",
                      force: pool.status === "dirty",
                    }),
                  )
                }
              />
            </DialogActions>
          </>
        ) : (
          <>
            <Label>{t("keepFiles")}</Label>
            {pool.status !== "missing" && (
              <Button
                sheet
                icon="Trash2"
                label={t("deleteDisk") + "…"}
                tone="danger"
                disabled={busy}
                onPress={() => confirmPhysical(true)}
              />
            )}
            <DialogActions busy={busy} close={close}>
              <Button
                label={t("unregister")}
                disabled={busy}
                onPress={() =>
                  run(() => remove({ ...key, mode: "unregister_only" }))
                }
              />
            </DialogActions>
          </>
        )
      ) : kind === "discard" ? (
        <>
          <Warning text={t("discardWarning")} />
          <DialogActions busy={busy} close={close}>
            <Button
              label={t("discard")}
              tone="danger"
              disabled={busy}
              onPress={() =>
                run(() =>
                  resolve({
                    ...key,
                    action: "discard_and_release",
                    confirmDiscard: true,
                  }),
                )
              }
            />
          </DialogActions>
        </>
      ) : (
        <>
          <Warning text={t("cleanWarning")} />
          <DialogActions busy={busy} close={close}>
            <Button
              label={t(kind)}
              tone="danger"
              disabled={busy}
              onPress={() =>
                run(async () => {
                  const result = await clean({
                    ...key,
                    scope: kind === "cleanOld" ? "stale_only" : "all_caches",
                  });
                  toast.show(
                    result.reclaimedBytes === null
                      ? t("cleaned")
                      : t("reclaimed", {
                          size: sizeText(result.reclaimedBytes),
                        }),
                  );
                })
              }
            />
          </DialogActions>
        </>
      )}
    </>
  );
}
