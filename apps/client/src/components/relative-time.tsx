import { useIsFocused } from "expo-router";
import { useLocale } from "@/lib/locale";
import { relativeTime } from "@/lib/format";
import { useClockValue } from "@/lib/use-now";

export function RelativeTime({ at }: { at: number }) {
  useLocale();
  return useClockValue((now) => relativeTime(at, now), useIsFocused());
}
