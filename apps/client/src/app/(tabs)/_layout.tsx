import { NativeTabs } from "expo-router/unstable-native-tabs";
import { useMemo } from "react";
import { Platform } from "react-native";
import { FloatingTabs, type FloatingTab } from "@/components/floating-tabs";
import { PadTabs } from "@/components/pad";
import { sessionNeedsAttention } from "@linkshell/client-core";
import { useClient, useRetainedComputers } from "@/lib/client";
import { listComputers, useComputers } from "@/lib/computers";
import { effectiveHomeScope, useHomeScope } from "@/lib/home-sort-store";
import { BAR_MATERIAL, barsNeedMaterial } from "@/lib/bar-material";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";

function useWaitingCount(): number {
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const computers = useMemo(() => listComputers({ saved, live, lanHosts }), [saved, live, lanHosts]);
  const homeScope = useHomeScope();
  const allScope = effectiveHomeScope(homeScope, computers.length) === "all";
  const retained = useRetainedComputers(computers, allScope);

  const activeWaiting = useClient((state) => {
    let count = 0;
    // The same test the home list, the Dock badge and the desktop use: an unanswered question counts too.
    for (const session of Object.values(state.sessions)) if (!session.archived && sessionNeedsAttention(session)) count++;
    return count;
  });

  return useMemo(() => {
    if (!allScope) return activeWaiting;
    let total = 0;
    for (const computer of computers) {
      const conn = retained.connections[computer.key];
      if (!conn) continue;
      const state = conn.store.getState();
      if (state.status !== "online") continue;
      for (const session of Object.values(state.sessions)) {
        if (!session.archived && sessionNeedsAttention(session)) total += 1;
      }
    }
    return total;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retained.version` triggers recount on pooled store updates.
  }, [allScope, activeWaiting, computers, retained.connections, retained.version]);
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
