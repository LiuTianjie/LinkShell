import { NativeTabs } from "expo-router/unstable-native-tabs";
import { Platform } from "react-native";
import { FloatingTabs, type FloatingTab } from "@/components/floating-tabs";
import { PadTabs } from "@/components/pad";
import { sessionNeedsAttention } from "@linkshell/client-core";
import { useClient } from "@/lib/client";
import { BAR_MATERIAL, barsNeedMaterial } from "@/lib/bar-material";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";

function useWaitingCount(): number {
  return useClient((state) => {
    let count = 0;
    // The same test the home list, the Dock badge and the desktop use: an unanswered question counts too.
    for (const session of Object.values(state.sessions)) if (!session.archived && sessionNeedsAttention(session)) count++;
    return count;
  });
}

export default function TabsLayout() {
  const waiting = useWaitingCount();
  const { t } = useLocale();
  const sessionsLabel = t("nav.sessions");
  const projectsLabel = t("nav.projects");
  const computerLabel = t("nav.computers");
  const customTabs: FloatingTab[] = [
    { name: "(home)", href: "/", label: sessionsLabel, icon: { sf: "tray", md: "inbox" }, selectedIcon: { sf: "tray.fill", md: "inbox" }, badge: waiting },
    { name: "projects", href: "/projects", label: projectsLabel, icon: { sf: "square.stack.3d.up", md: "stacks" }, selectedIcon: { sf: "square.stack.3d.up.fill", md: "stacks" } },
    { name: "computer", href: "/computer", label: computerLabel, icon: { sf: "laptopcomputer", md: "laptop_mac" } },
  ];
  // iPad moves top-level navigation to a slim left rail so landscape keeps full vertical room.
  if (Platform.OS === "ios" && Platform.isPad) {
    return <PadTabs tabs={customTabs} />;
  }
  // iPhone gets the system's liquid glass tab bar; Android gets a matching floating capsule.
  if (Platform.OS !== "ios") {
    return <FloatingTabs tabs={customTabs} />;
  }
  return (
    // The badge counts sessions waiting on the user, so it is their amber, not the system red.
    // Before iOS 26 the bar keeps the system material even where UIKit thinks the list ends (it
    // can't see the list's own scroll view), so rows never run under the labels.
    <NativeTabs
      tintColor={colors.accent}
      badgeBackgroundColor={colors.waitingFill}
      minimizeBehavior="onScrollDown"
      {...(barsNeedMaterial() ? { blurEffect: BAR_MATERIAL, disableTransparentOnScrollEdge: true } : {})}
    >
      <NativeTabs.Trigger name="(home)">
        <NativeTabs.Trigger.Icon sf={{ default: "tray", selected: "tray.fill" }} md="inbox" />
        <NativeTabs.Trigger.Label>{sessionsLabel}</NativeTabs.Trigger.Label>
        {waiting > 0 ? <NativeTabs.Trigger.Badge>{String(waiting)}</NativeTabs.Trigger.Badge> : null}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="projects">
        <NativeTabs.Trigger.Icon sf={{ default: "square.stack.3d.up", selected: "square.stack.3d.up.fill" }} md="stacks" />
        <NativeTabs.Trigger.Label>{projectsLabel}</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="computer">
        <NativeTabs.Trigger.Icon sf="laptopcomputer" md="laptop_mac" />
        <NativeTabs.Trigger.Label>{computerLabel}</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
