import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePageInsets } from "@/components/adaptive-page";
import { IOS_TAB_BAR_HEIGHT, useFloatingTabInset } from "@/components/floating-tabs";
import { useHasPadTabs, usePadRail } from "@/components/pad/pad-rail-tabs";
import type { ContentInsets } from "@/lib/adaptive-insets";
import { hasSideToolbar } from "@/lib/home-layout";

export interface NavChrome {
  /** True while iPad displays the slim vertical left rail. */
  padRail: boolean;
  /** True whenever running inside PadTabs (rail or narrow fallback bar). */
  padTabs: boolean;
  /** True when pages render inline search/actions instead of the native iOS bar. */
  inlineControls: boolean;
  /** Space ScrollViews with manual insets reserve below content to clear whichever tab chrome is active. */
  bottomInset: number;
  /** Top inset for pages using inline controls. */
  inlineTopPadding: number;
}

export function resolveNavChrome({
  platformOS,
  insets,
  systemInsets,
  floatingTabInset,
  padRail,
  padTabs,
}: {
  platformOS: string;
  insets: ContentInsets;
  systemInsets: ContentInsets;
  floatingTabInset: number;
  padRail: boolean;
  padTabs: boolean;
}): NavChrome {
  const sideToolbar = platformOS === "ios" && !padTabs && hasSideToolbar(systemInsets);
  const inlineControls = platformOS !== "ios" || padTabs || !sideToolbar;
  const safeBottom = Math.max(insets.bottom, systemInsets.bottom);
  // - iPad narrow (< 680pt): PadTabs renders TabList in-flow at the bottom, already consuming bottom safe area -> 0.
  // - iPad rail (>= 680pt): TabList is on the left, so content reaches the bottom home indicator -> safeBottom.
  // - iPhone Duo with side toolbar: no bottom tab bar exists -> safeBottom only.
  // - Regular iPhone: native bottom tab bar overlays 49pt + safe area -> safeBottom + IOS_TAB_BAR_HEIGHT.
  // - Android: FloatingTabs overlays at the bottom unless hidden -> floatingTabInset.
  const bottomInset = padTabs
    ? padRail
      ? safeBottom
      : 0
    : platformOS === "ios"
      ? sideToolbar
        ? safeBottom
        : safeBottom + IOS_TAB_BAR_HEIGHT
      : floatingTabInset;
  const inlineTopPadding = Math.max(insets.top, systemInsets.top) + (padRail ? 6 : 8);
  return { padRail, padTabs, inlineControls, bottomInset, inlineTopPadding };
}

/** Single source of truth for tab-bar chrome geometry across iPhone, iPhone Duo, iPad, and Android. */
export function useNavChrome(): NavChrome {
  const insets = usePageInsets();
  const systemInsets = useSafeAreaInsets();
  const floatingTabInset = useFloatingTabInset();
  const padRail = usePadRail();
  const padTabs = useHasPadTabs();
  return resolveNavChrome({
    platformOS: Platform.OS,
    insets,
    systemInsets,
    floatingTabInset,
    padRail,
    padTabs,
  });
}
