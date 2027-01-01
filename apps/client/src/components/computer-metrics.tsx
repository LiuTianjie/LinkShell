import {
  MACHINE_METRICS_HISTORY_LIMIT,
  MACHINE_METRICS_INTERVAL_MS,
  type KeepAwakeMode,
  type MachineKeepAwake,
  type MachineMetrics,
  type MachinePower,
} from "@linkshell/wire";
import { dateLocaleTag } from "@linkshell/client-core";
import { useEffect, useState } from "react";
import { Alert, useColorScheme, View } from "react-native";
import Svg, { Circle, G, Line, Path } from "react-native-svg";
import { useConnection } from "@/lib/client";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { metricPercent, useMachineMetrics } from "@/lib/machine-metrics";
import { SmoothDisclosure } from "@/lib/motion";
import { colors, palette } from "@/theme/colors";
import { listLayout, type } from "@/theme/type";
import { AppMenu } from "@/components/app-menu";
import { SettingsDivider, SettingsRow, SettingsSection } from "@/components/settings-list";
import { Button } from "./button";
import { Text } from "./fixed-text";
import { Icon, type IconProps } from "./icon";

const percent = (value: number | null) => (value == null ? "—" : `${Math.round(value)}%`);

export function isHostLowBattery(power?: MachinePower | null): boolean {
  if (!power) return false;
  return Boolean(power.onBattery && !power.charging && power.percent !== null && power.percent < 20);
}

function History({ history }: { history: MachineMetrics[] }) {
  const tint = palette[useColorScheme() === "dark" ? "dark" : "light"];
  const latest = history.at(-1)?.sampledAt;
  const samples = Array<MachineMetrics | undefined>(MACHINE_METRICS_HISTORY_LIMIT).fill(undefined);
  if (latest !== undefined) {
    for (const sample of history) {
      const index = MACHINE_METRICS_HISTORY_LIMIT - 1 - Math.round((latest - sample.sampledAt) / MACHINE_METRICS_INTERVAL_MS);
      if (index >= 0 && index < samples.length) samples[index] = sample;
    }
  }
  const series = (kind: "cpu" | "memory") => {
    const paths: { d: string; x: number; y: number }[] = [];
    let d = "";
    let x = 0;
    let y = 0;
    for (let column = 0; column < samples.length; column++) {
      const sample = samples[column];
      const value = sample ? (kind === "cpu" ? sample.cpu.usage : metricPercent(sample.memory.usedBytes, sample.memory.totalBytes)) : null;
      if (value === null) {
        if (d) paths.push({ d, x, y });
        d = "";
        continue;
      }
      x = 3 + column * 10;
      y = 61 - value * 0.58;
      d += `${d ? " L" : "M"}${x} ${y}`;
    }
    if (d) paths.push({ d, x, y });
    const color = kind === "cpu" ? tint.accent : tint.secondaryLabel;
    return paths.map((path, index) => (
      <G key={`${kind}-${index}`}>
        <Path d={path.d} stroke={color} strokeWidth={1.5} fill="none" />
        <Circle cx={path.x} cy={path.y} r={1.75} fill={color} />
      </G>
    ));
  };
  return (
    <Svg width="100%" height={64} viewBox="0 0 236 64" preserveAspectRatio="none" accessible={false}>
      {[3, 32, 61].map((y) => (
        <Line key={y} x1={0} x2={236} y1={y} y2={y} stroke={tint.separator} strokeWidth={0.5} />
      ))}
      {series("cpu")}
      {series("memory")}
    </Svg>
  );
}

/**
 * A computer's resources and power, as two groups of the sheet's own rows. Every resource reads
 * the same way: its name, the amounts under it, the share in use as the value.
 */
export function ComputerMetrics({ data }: { data: ReturnType<typeof useMachineMetrics> }) {
  const { link } = useConnection();
  const { locale, t, pick } = useLocale();
  const { metrics, history, online, locked, unavailable, error, retry } = data;
  const [expanded, setExpanded] = useState(false);
  const [keepAwakeOverride, setKeepAwakeOverride] = useState<MachineKeepAwake | null>(null);
  const [switchingKeepAwake, setSwitchingKeepAwake] = useState(false);
  const textInset = listLayout.icon + listLayout.gap;

  const gib = (bytes: number) =>
    `${(bytes / 1024 ** 3).toLocaleString(dateLocaleTag(locale), { maximumFractionDigits: 1 })} GB`;

  useEffect(() => {
    if (metrics?.keepAwake) setKeepAwakeOverride(metrics.keepAwake);
  }, [metrics?.keepAwake]);

  useEffect(() => {
    if (!online || metrics?.keepAwake) return;
    let cancelled = false;
    link
      .call("machine.keepAwake", {}, 10_000)
      .then((res) => {
        if (!cancelled) setKeepAwakeOverride(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [link, online, metrics?.keepAwake]);

  const keepAwake = online ? (keepAwakeOverride ?? metrics?.keepAwake) : undefined;
  const power = metrics?.power;
  const lowBattery = isHostLowBattery(power);

  const setKeepAwakeMode = async (mode: KeepAwakeMode) => {
    if (switchingKeepAwake || !online || mode === keepAwake?.mode) return;
    setSwitchingKeepAwake(true);
    try {
      const updated = await link.call("machine.keepAwake", { mode }, 10_000);
      setKeepAwakeOverride(updated);
      haptics.selection();
    } catch (reason) {
      haptics.error();
      Alert.alert(
        t("power.keepAwake"),
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      setSwitchingKeepAwake(false);
    }
  };

  const powerValue = (() => {
    if (!power) return null;
    if (power.percent === null) return t("power.pluggedIn");
    const pct = Math.round(power.percent);
    if (power.charging) return t("power.charging", { percent: pct });
    if (power.onBattery) return t("power.onBattery", { percent: pct });
    return `${t("power.pluggedIn")} · ${pct}%`;
  })();
  const powerIcon: Pick<IconProps, "sf" | "md"> = !power || power.percent === null
    ? { sf: "powerplug", md: "power" }
    : lowBattery
      ? { sf: "battery.25", md: "battery_alert" }
      : power.charging
        ? { sf: "battery.100.bolt", md: "battery_charging_full" }
        : { sf: "battery.75", md: "battery_5_bar" };

  const status = locked
    ? pick({ zh: "解锁后查看资源使用", en: "Unlock to view system metrics", ja: "ロック解除後にリソースを表示" })
    : !online
      ? pick({ zh: "连接电脑后查看资源使用", en: "Connect to view system metrics", ja: "PC 接続後にリソースを表示" })
      : unavailable
        ? pick({ zh: "更新电脑端后可查看资源使用", en: "Update LinkShell Host to view metrics", ja: "PC 側の更新でリソースを表示可能" })
        : error
          ? pick({ zh: "资源读取失败", en: "Failed to read metrics", ja: "リソースの取得に失敗しました" })
          : t("common.loading");

  const disk = metrics?.disk;

  const keepAwakeOptions: { mode: KeepAwakeMode; label: string; desc: string }[] = [
    { mode: "smart", label: t("power.keepAwakeSmart"), desc: t("power.keepAwakeSmartDesc") },
    { mode: "always", label: t("power.keepAwakeAlways"), desc: t("power.keepAwakeAlwaysDesc") },
    { mode: "off", label: t("power.keepAwakeOff"), desc: t("power.keepAwakeOffDesc") },
  ];

  const currentKeepAwakeLabel = keepAwake
    ? (keepAwakeOptions.find((opt) => opt.mode === keepAwake.mode)?.label ?? t("power.keepAwakeSmart"))
    : "";
  const trendTitle = pick({ zh: "使用趋势与详情", en: "Trends & Details", ja: "推移と詳細" });
  const sampleSeconds = Math.round(MACHINE_METRICS_INTERVAL_MS / 1000);
  const historyMinutes = Math.round((MACHINE_METRICS_HISTORY_LIMIT * MACHINE_METRICS_INTERVAL_MS) / 60_000);

  return (
    <>
      <SettingsSection title={pick({ zh: "资源", en: "Resources", ja: "リソース" })}>
        {metrics ? (
          <>
            <SettingsRow
              icon={{ sf: "cpu", md: "memory" }}
              title="CPU"
              detail={pick({ zh: `${metrics.cpu.cores} 核`, en: `${metrics.cpu.cores} cores`, ja: `${metrics.cpu.cores} コア` })}
              value={percent(metrics.cpu.usage)}
            />
            <SettingsDivider inset={textInset} />
            <SettingsRow
              icon={{ sf: "memorychip", md: "memory_alt" }}
              title={pick({ zh: "内存", en: "Memory", ja: "メモリ" })}
              detail={`${gib(metrics.memory.usedBytes)} / ${gib(metrics.memory.totalBytes)}`}
              value={percent(metricPercent(metrics.memory.usedBytes, metrics.memory.totalBytes))}
            />
            <SettingsDivider inset={textInset} />
            <SettingsRow
              icon={{ sf: "internaldrive", md: "hard_drive" }}
              title={pick({ zh: "磁盘", en: "Disk", ja: "ディスク" })}
              detail={
                disk
                  ? `${gib(disk.usedBytes)} / ${gib(disk.totalBytes)} · ${pick({
                      zh: `可用 ${gib(disk.availableBytes)}`,
                      en: `${gib(disk.availableBytes)} free`,
                      ja: `空き ${gib(disk.availableBytes)}`,
                    })}`
                  : undefined
              }
              value={
                disk
                  ? percent(metricPercent(disk.usedBytes, disk.totalBytes))
                  : pick({ zh: "未提供", en: "Not provided", ja: "未提供" })
              }
            />
            <SettingsDivider inset={textInset} />
            <SettingsRow
              icon={{ sf: "chart.xyaxis.line", md: "show_chart" }}
              title={trendTitle}
              expanded={expanded}
              onPress={() => {
                haptics.selection();
                setExpanded((value) => !value);
              }}
            />
            <SmoothDisclosure open={expanded}>
              {/* What the row opened continues on the rows' text edge. */}
              <View style={{ gap: 12, paddingLeft: textInset, paddingTop: 2, paddingBottom: 12 }}>
                <View style={{ gap: 4 }}>
                  <View style={{ flexDirection: "row", gap: 12 }}>
                    <Text style={[type.caption, { color: colors.accent }]}>CPU</Text>
                    <Text style={[type.caption, { color: colors.secondaryLabel }]}>
                      {pick({ zh: "内存", en: "Memory", ja: "メモリ" })}
                    </Text>
                  </View>
                  <History history={history} />
                  <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                    <Text style={[type.caption, { color: colors.tertiaryLabel }]}>
                      {pick({ zh: "最近 2 分钟", en: "2 min ago", ja: "2分前" })}
                    </Text>
                    <Text style={[type.caption, { color: colors.tertiaryLabel }]}>
                      {pick({ zh: "现在", en: "Now", ja: "現在" })}
                    </Text>
                  </View>
                </View>
                <View style={{ gap: 3 }}>
                  <Text selectable style={[type.footnote, { color: colors.secondaryLabel }]}>
                    {pick({ zh: "处理器", en: "Processor", ja: "プロセッサ" })} · {metrics.cpu.model}
                  </Text>
                  {disk ? (
                    <Text selectable style={[type.footnote, { color: colors.secondaryLabel }]}>
                      {pick({ zh: "磁盘位置", en: "Disk location", ja: "ディスクの場所" })} · {disk.path}
                    </Text>
                  ) : null}
                  <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
                    {pick({
                      zh: `每 ${sampleSeconds} 秒采样一次，保留最近 ${historyMinutes} 分钟`,
                      en: `Sampled every ${sampleSeconds}s · last ${historyMinutes} min`,
                      ja: `${sampleSeconds} 秒ごとにサンプリング · 直近 ${historyMinutes} 分`,
                    })}
                  </Text>
                </View>
              </View>
            </SmoothDisclosure>
          </>
        ) : (
          <View style={{ gap: 8, paddingVertical: 12 }}>
            <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{status}</Text>
            {error && !unavailable ? (
              <>
                <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{error}</Text>
                <View style={{ alignSelf: "flex-start" }}>
                  <Button title={t("common.retry")} variant="plain" size="small" onPress={retry} />
                </View>
              </>
            ) : null}
          </View>
        )}
      </SettingsSection>

      {powerValue || keepAwake ? (
        <SettingsSection title={pick({ zh: "电源", en: "Power", ja: "電源" })}>
          {powerValue ? (
            <SettingsRow
              icon={powerIcon}
              title={pick({ zh: "电源", en: "Power", ja: "電源" })}
              // The warning sits on the row it is about; red marks the row, the words explain it.
              tint={lowBattery ? colors.danger : undefined}
              detail={
                lowBattery && power?.percent != null
                  ? t("power.lowBatteryWarning", { percent: Math.round(power.percent) })
                  : undefined
              }
              value={powerValue}
            />
          ) : null}
          {powerValue && keepAwake ? <SettingsDivider inset={textInset} /> : null}
          {keepAwake ? (
            <AppMenu
              title={t("power.keepAwake")}
              actions={keepAwakeOptions.map((opt) => ({
                id: opt.mode,
                title: opt.label,
                subtitle: opt.desc,
                state: opt.mode === keepAwake.mode ? ("on" as const) : ("off" as const),
                attributes: { disabled: switchingKeepAwake },
              }))}
              onPressAction={({ nativeEvent }) => {
                const option = keepAwakeOptions.find((opt) => opt.mode === nativeEvent.event);
                if (option) void setKeepAwakeMode(option.mode);
              }}
            >
              <View
                accessible
                accessibilityRole="button"
                accessibilityLabel={t("power.keepAwake")}
                accessibilityValue={{ text: currentKeepAwakeLabel }}
              >
                <SettingsRow
                  icon={{ sf: "moon.zzz", md: "bedtime" }}
                  title={t("power.keepAwake")}
                  // In words: a green dot is kept for a healthy connection.
                  detail={keepAwake.active ? t("power.keepAwakeActive") : t("power.keepAwakeIdle")}
                  value={currentKeepAwakeLabel}
                  accessory={
                    <Icon sf="chevron.up.chevron.down" md="unfold_more" size={12} color={colors.quaternaryLabel} weight="semibold" />
                  }
                />
              </View>
            </AppMenu>
          ) : null}
        </SettingsSection>
      ) : null}
    </>
  );
}
