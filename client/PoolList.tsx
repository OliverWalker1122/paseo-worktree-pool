import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, PanResponder, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PoolDto } from "../shared/contracts";
import { useT } from "./locale";
import { dragTarget, type Frame } from "./presentation";
import { useTheme } from "./ui";

type Drag = {
  from: number;
  target: number;
  frames: Frame[];
  order: string;
};

type Props = {
  pools: PoolDto[];
  selected?: string;
  compact: boolean;
  busy: boolean;
  setDraggingId: (id: string | null) => void;
  move: (from: number, to: number) => void;
  render: (pool: PoolDto) => ReactNode;
};

export function PoolList({
  pools,
  selected,
  compact,
  busy,
  setDraggingId,
  move,
  render,
}: Props) {
  const { colors } = useTheme();
  const layout = useRef(new Map<string, Frame>());
  const [offset] = useState(() => new Animated.Value(0));
  const [drag, setDrag] = useState<Drag | null>(null);
  const active = useRef<Drag | null>(null);
  const order = JSON.stringify(pools.map((p) => p.id));
  const enabled = !busy && pools.length > 1;
  useEffect(
    () => () => {
      active.current = null;
      setDraggingId(null);
      setDrag(null);
    },
    [order, enabled, setDraggingId],
  );

  function begin(from: number) {
    const frames: Frame[] = [];
    for (const pool of pools) {
      const frame = layout.current.get(pool.id);
      if (!frame) return;
      frames.push(frame);
    }
    offset.setValue(0);
    active.current = { from, target: from, frames, order };
    setDrag(active.current);
    setDraggingId(pools[from].id);
  }
  function update(dy: number) {
    const current = active.current;
    if (!current) return;
    offset.setValue(dy);
    const target = dragTarget(current.frames, current.from, dy);
    if (target !== current.target) {
      active.current = { ...current, target };
      setDrag(active.current);
    }
  }
  function finish(commit: boolean) {
    const current = active.current;
    active.current = null;
    setDrag(null);
    setDraggingId(null);
    if (
      commit &&
      enabled &&
      current &&
      current.order === order &&
      current.target !== current.from
    )
      move(current.from, current.target);
  }

  return (
    <View style={{ minWidth: 0, width: "100%" }}>
      {pools.map((pool, index) => {
        const moving = drag?.from === index;
        return (
          <Animated.View
            key={pool.id}
            onLayout={({ nativeEvent }) =>
              layout.current.set(pool.id, nativeEvent.layout)
            }
            style={{
              flexDirection: "row",
              minWidth: 0,
              maxWidth: "100%",
              alignItems: "stretch",
              borderTopWidth: 1,
              borderColor: moving ? colors.accent : colors.border,
              borderRadius: moving ? 8 : 0,
              backgroundColor: moving ? colors.surface0 : undefined,
              zIndex: moving ? 20 : 0,
              elevation: moving ? 6 : 0,
              shadowColor: colors.foreground,
              shadowOpacity: moving ? 0.12 : 0,
              shadowRadius: 10,
              shadowOffset: { width: 0, height: 4 },
              transform: moving ? [{ translateY: offset }] : undefined,
            }}
          >
            {selected === pool.id && (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: 0,
                  top: 12,
                  bottom: 12,
                  width: 3,
                  borderRadius: 2,
                  backgroundColor: colors.accent,
                }}
              />
            )}
            <Grip
              enabled={enabled}
              moving={moving}
              name={pool.name}
              compact={compact}
              begin={() => begin(index)}
              update={update}
              finish={finish}
              step={(delta) => {
                const next = index + delta;
                if (enabled && next >= 0 && next < pools.length)
                  move(index, next);
              }}
            />
            <View
              style={{
                flex: 1,
                flexShrink: 1,
                minWidth: 0,
                paddingVertical: compact ? 12 : 14,
                paddingRight: compact ? 10 : 16,
              }}
            >
              {render(pool)}
            </View>
          </Animated.View>
        );
      })}
      {drag && drag.target !== drag.from && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            height: 2,
            borderRadius: 1,
            zIndex: 30,
            elevation: 7,
            backgroundColor: colors.accent,
            top:
              drag.frames[drag.target].y -
              1 +
              (drag.target > drag.from ? drag.frames[drag.target].height : 0),
          }}
        />
      )}
    </View>
  );
}

type GripProps = {
  name: string;
  compact: boolean;
  enabled: boolean;
  moving: boolean;
  begin: () => void;
  update: (dy: number) => void;
  finish: (commit: boolean) => void;
  step: (delta: number) => void;
};

function Grip(props: GripProps) {
  const t = useT();
  const { colors } = useTheme();
  // Keep one responder for the entire gesture, even when a live snapshot arrives.
  const latest = useRef(props);
  latest.current = props;
  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => latest.current.enabled,
        onPanResponderGrant: () => latest.current.begin(),
        onPanResponderMove: (_, gesture) => latest.current.update(gesture.dy),
        onPanResponderRelease: () => latest.current.finish(true),
        onPanResponderTerminate: () => latest.current.finish(false),
        onPanResponderTerminationRequest: () => false,
      }),
    [],
  );
  const style = {
    width: props.compact ? 32 : 40,
    alignItems: "center",
    justifyContent: "center",
    touchAction: "none",
    cursor: "pointer",
  } as const;
  return (
    <View
      {...responder.panHandlers}
      accessible={props.enabled}
      accessibilityRole="adjustable"
      accessibilityLabel={t("drag") + " · " + props.name}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={({ nativeEvent }) =>
        props.step(nativeEvent.actionName === "increment" ? 1 : -1)
      }
      style={style}
    >
      <Icon
        name="GripVertical"
        size={17}
        color={props.moving ? colors.accent : colors.foregroundMuted}
      />
    </View>
  );
}
