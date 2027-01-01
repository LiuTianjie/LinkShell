import { useRef } from "react";
import { Pressable, type GestureResponderEvent, type PressableProps } from "react-native";

export function TerminalPress({ onPress, onLongPress, ...props }: PressableProps) {
  // Pressable normally reactivates when a drag returns inside its retention
  // rectangle. Once the finger has travelled, this touch can never type.
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const track = ({ nativeEvent: e }: GestureResponderEvent) => {
    const origin = start.current;
    if (origin && (e.touches?.length > 1 || Math.hypot(e.pageX - origin.x, e.pageY - origin.y) > 9)) {
      moved.current = true;
    }
  };
  const accepts = (event: GestureResponderEvent) => {
    if (!event.nativeEvent.touches) return true;
    track(event);
    return !moved.current;
  };
  return (
    <Pressable
      {...props}
      onTouchStart={({ nativeEvent: e }) => {
        start.current = { x: e.pageX, y: e.pageY };
        moved.current = e.touches.length !== 1;
      }}
      onPressMove={track}
      onPress={(event) => { if (accepts(event)) onPress?.(event); }}
      onLongPress={onLongPress ? (event) => { if (accepts(event)) onLongPress(event); } : undefined}
    />
  );
}
