import { router, useLocalSearchParams } from "expo-router";
import { useRef, useState } from "react";
import { ScrollView, useColorScheme, View } from "react-native";
import { usePageInsets } from "@/components/adaptive-page";
import { useOverlapInsets } from "@/lib/use-overlap-insets";
import { ComputerAction } from "@/components/computer-controls";
import { ComputerList } from "@/components/computer-list";
import { SettingsDivider } from "@/components/settings-list";
import { SheetHeader } from "@/components/sheet-header";
import { useComputers } from "@/lib/computers";
import { setHomeScope, useHomeScope } from "@/lib/home-sort-store";
import { useLocale } from "@/lib/locale";
import { sheetBottom } from "@/lib/sheet-bottom";
import { colors } from "@/theme/colors";
import { listLayout } from "@/theme/type";

export function ComputersScreen() {
  useColorScheme();
  const { pick } = useLocale();
  const insets = usePageInsets();
  const side = useOverlapInsets();
  const { allowAll } = useLocalSearchParams<{ allowAll?: string }>();
  const showAllOption = allowAll === "1";
  const homeScope = useHomeScope();
  const [adding, setAdding] = useState(false);
  const leaving = useRef(false);
  const select = (key: string) => {
    if (leaving.current) return;
    leaving.current = true;
    if (showAllOption) setHomeScope("current");
    useComputers.getState().select(key);
    router.back();
  };
  const selectAll = () => {
    if (leaving.current) return;
    leaving.current = true;
    setHomeScope("all");
    router.back();
  };
  const textInset = listLayout.icon + listLayout.gap;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.sheet }}
      onAccessibilityEscape={() => router.back()}
      contentInsetAdjustmentBehavior="never"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        paddingLeft: side.left,
        paddingRight: side.right,
        paddingBottom: sheetBottom(insets.bottom, { floating: true }),
      }}
    >
      {side.probe}
      <View collapsable={false}>
        <SheetHeader
          title={
            showAllOption
              ? pick({ zh: "选择电脑范围", en: "Choose computer", ja: "コンピュータを選択" })
              : pick({ zh: "切换电脑", en: "Switch computer", ja: "コンピュータを切り替え" })
          }
        />
        {/* The one page margin for the list and the rows under it; Android's in-content header keeps its own edge. */}
        <View style={{ paddingHorizontal: listLayout.inset }}>
          <ComputerList
            onSelect={select}
            showAllOption={showAllOption}
            allSelected={showAllOption && homeScope === "all"}
            onSelectAll={selectAll}
          />
          <View style={{ marginTop: 8 }}>
            <SettingsDivider />
            <ComputerAction
              icon={{ sf: "plus.circle", md: "add_circle" }}
              label={pick({ zh: "连接其他电脑", en: "Connect another computer", ja: "別のコンピュータを接続" })}
              expanded={adding}
              onPress={() => setAdding(!adding)}
            />
            {adding && (
              <>
                <SettingsDivider inset={textInset} />
                <ComputerAction
                  label={pick({ zh: "局域网发现与直连", en: "Discover on LAN", ja: "LAN で検出・直接接続" })}
                  icon={{ sf: "wifi", md: "wifi" }}
                  onPress={() => router.replace("/connect")}
                />
                <SettingsDivider inset={textInset} />
                <ComputerAction
                  label={pick({
                    zh: "扫码或输入配对码",
                    en: "Scan or enter a pairing code",
                    ja: "スキャンまたはコードでペアリング",
                  })}
                  icon={{ sf: "qrcode", md: "qr_code" }}
                  onPress={() => router.replace("/pair")}
                />
              </>
            )}
          </View>
        </View>
      </View>
    </ScrollView>
  );
}
