import type { ComponentType } from "react";
import type {
  PluginClientContext,
  PluginHostProps,
  PluginComposerPillItemProps,
  PluginSurfaceProps,
  PluginScreenProps,
} from "@getpaseo/plugin/client";
import { poolWatch } from "./shared/contracts";
import { PoolContext, connectPoolWatch, createPoolStore } from "./client/store";
import { Theme } from "./client/ui";
import { translations, managerId } from "./client/locale";
import { WorkspaceBadge } from "./client/WorkspaceBadge";
import {
  ComposerPoolPill,
  PoolStatusPopover,
  LocalPoolPopover,
} from "./client/ComposerPoolPill";
import { NewWorkspaceControl } from "./client/NewWorkspaceControl";
import { PoolManagerScreen, PoolSidebar } from "./client/PoolManagerScreen";
import { PoolSettingsScreen } from "./client/PoolSettingsScreen";

export default function contribute(client: PluginClientContext) {
  const store = createPoolStore();
  const watch = connectPoolWatch(store, (onEvent, options) =>
    client.subscribe(poolWatch, {}, onEvent, options),
  );
  const title = translations.message("title");
  const icon = "FolderGit2";
  const openSettings = () => client.openSettings("settings");
  const manage = () => client.openScreen({ screenId: managerId });
  // Each host surface (including the popover) mounts in a separate React tree.
  function bind<P extends PluginHostProps>(Component: ComponentType<P>) {
    return function Surface(props: P) {
      return (
        <PoolContext.Provider value={store}>
          <Theme.Provider value={props.theme}>
            <Component {...props} />
          </Theme.Provider>
        </PoolContext.Provider>
      );
    };
  }
  const Popover = bind(PoolStatusPopover);
  const LocalPopover = bind(LocalPoolPopover);
  const stops = [
    client.addWorkspaceRowBadgeItem({
      id: "pool",
      title,
      icon,
      Component: bind(WorkspaceBadge),
    }),
    client.addComposerPillItem({
      id: "pool",
      title,
      Component: bind((props: PluginComposerPillItemProps) => (
        <ComposerPoolPill
          {...props}
          Popover={Popover}
          LocalPopover={LocalPopover}
        />
      )),
    }),
    client.addNewWorkspaceItem({
      id: "assignment",
      Component: bind(NewWorkspaceControl),
    }),
    client.addSidebarHeaderItem({
      id: "pools",
      title,
      Component: bind(PoolSidebar),
    }),
    client.addScreen({
      id: managerId,
      title,
      Component: bind((props: PluginScreenProps) => (
        <PoolManagerScreen
          {...props}
          openSettings={openSettings}
          reconnect={watch.reconnect}
        />
      )),
    }),
    client.addCommandCenterItem({
      id: "manage",
      title: translations.message("manage"),
      icon,
      context: "global",
      onSelect: manage,
    }),
    client.addSettingsScreen({
      id: "settings",
      title,
      icon,
      Component: bind((props: PluginSurfaceProps) => (
        <PoolSettingsScreen {...props} manage={manage} />
      )),
    }),
  ];
  return async () => {
    await Promise.all([watch.release(), ...stops.map((stop) => stop())]);
  };
}
