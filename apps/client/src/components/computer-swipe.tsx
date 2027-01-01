import { useRef, type ReactNode } from "react";
import { Alert, Pressable, View, type ColorValue } from "react-native";
import { Icon } from "./icon";
import ReanimatedSwipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { ListSwipeAction, swipeBleed } from "@/components/list-swipe-action";
import { listLayout } from "@/theme/type";
import { GatewayUnreachable, useComputers, type Computer } from "@/lib/computers";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { colors } from "@/theme/colors";

/** Whether this computer can be taken off the list: one online and signed in to the account would only come straight back. */
export function computerRemovable(computer: Computer, online: boolean | undefined): boolean {
  return !(computer.kind === "relay" && computer.machine.via === "account" && online);
}

/** Asks before removing; `done` runs either way once the alert is answered. */
function confirmRemoveComputer(computer: Computer, name: string, done?: () => void) {
  const viaAccount = computer.kind === "relay" && computer.machine.via === "account";
  Alert.alert(
    localText({ zh: `移除「${name}」？`, en: `Remove "${name}"?`, ja: `「${name}」を削除しますか？` }),
    viaAccount
      ? localText({ zh: "它会从你的账号下移除。如果这台电脑以后重新上线并登录同一账号，会再次出现。", en: "It will be removed from your account. If this computer comes back online signed in to the same account, it will reappear.", ja: "アカウントから削除されます。このコンピュータが再びオンラインになり同じアカウントでサインインすると、また表示されます。" })
      : computer.kind === "direct"
        ? localText({ zh: "之后可以重新添加这台电脑的局域网地址。", en: "You can add this computer's LAN address again later.", ja: "このコンピュータの LAN アドレスは後で再追加できます。" })
        : localText({ zh: "之后要重新配对才能连接。", en: "You will need to pair again to connect.", ja: "接続するには再度ペアリングが必要です。" }),
    [
      { text: localText({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel", onPress: done },
      {
        text: localText({ zh: "移除", en: "Remove", ja: "削除" }),
        style: "destructive",
        onPress: () =>
          void useComputers
            .getState()
            .remove(computer.key)
            .then(
              (removed) => {
                if (!removed) Alert.alert(localText({ zh: "没能移除", en: "Remove failed", ja: "削除に失敗しました" }), localText({ zh: "这个网关的版本还不支持移除同一账号下的电脑，升级网关后再试。", en: "This gateway version can't remove computers on the same account yet. Update the gateway and try again.", ja: "このゲートウェイのバージョンは同一アカウントのコンピュータ削除に未対応です。ゲートウェイを更新してから再試行してください。" }));
              },
              (reason: unknown) => {
                if (!(reason instanceof GatewayUnreachable)) {
                  Alert.alert(localText({ zh: "没能移除", en: "Remove failed", ja: "削除に失敗しました" }), localText({ zh: "这台电脑还在列表里，请稍后再试。", en: "This computer is still on the list. Try again later.", ja: "このコンピュータはまだ一覧にあります。しばらくしてから再試行してください。" }));
                  return;
                }
                Alert.alert(localText({ zh: "现在连不上网关", en: "Can't reach the gateway", ja: "ゲートウェイに接続できません" }), localText({ zh: "解除配对要经过网关，这台电脑还在列表里。可以联网后再试；如果这个网关已经不用了，也可以只从这台手机移除。", en: "Unpairing goes through the gateway, so this computer is still on the list. Try again when online, or if you no longer use this gateway, remove it from this phone only.", ja: "ペアリング解除にはゲートウェイが必要なため、このコンピュータはまだ一覧にあります。オンラインになってから再試行するか、このゲートウェイを使っていない場合はこのスマホからだけ削除できます。" }), [
                  { text: localText({ zh: "好", en: "OK", ja: "OK" }), style: "cancel" },
                  { text: localText({ zh: "只从这台手机移除", en: "Remove from this phone", ja: "このスマホから削除" }), style: "destructive", onPress: () => void useComputers.getState().remove(computer.key, { localOnly: true }).catch(() => {}) },
                ]);
              },
            )
            .finally(done),
      },
    ],
    { cancelable: true, onDismiss: done },
  );
}

/**
 * A computer's row that swipes left to 移除, like a system list. `children` gets `remove` so the
 * row's own button can offer the same to VoiceOver, which cannot swipe a row open.
 */
export function ComputerSwipe({ computer, name, enabled, editing, inset, background, children }: {
  computer: Computer;
  name: string;
  enabled: boolean;
  editing?: boolean;
  inset: boolean;
  background: ColorValue;
  children: (remove?: () => void) => ReactNode;
}) {
  const { pick } = useLocale();
  const swipe = useRef<SwipeableMethods>(null);
  // In a sheet the rows are inset cards; on the tab they sit on the page margin and swipe to the screen edge.
  const bleed = swipeBleed(inset ? 0 : listLayout.inset);
  if (!enabled) return <>{children(undefined)}</>;
  const remove = () => {
    haptics.selection();
    confirmRemoveComputer(computer, name, () => swipe.current?.close());
  };
  const removeLabel = pick({ zh: `移除 ${name}`, en: `Remove ${name}`, ja: `${name} を削除` });
  if (editing) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ flex: 1, minWidth: 0 }}>{children()}</View>
        <Pressable accessibilityRole="button" accessibilityLabel={removeLabel} onPress={remove}
          style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.55 : 1 })}>
          <Icon sf="trash" md="delete" size={18} color={colors.danger} />
        </Pressable>
      </View>
    );
  }
  return (
    <ReanimatedSwipeable
      ref={swipe}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      dragOffsetFromRightEdge={12}
      containerStyle={bleed.containerStyle}
      childrenContainerStyle={[{ backgroundColor: background }, bleed.childrenContainerStyle]}
      renderRightActions={() => (
        <ListSwipeAction
          onPress={remove}
          sf="trash"
          md="delete"
          label={pick({ zh: "移除", en: "Remove", ja: "削除" })}
          accessibilityLabel={removeLabel}
          backgroundColor={colors.danger}
          color={colors.plain}
        />
      )}
    >
      {children(remove)}
    </ReanimatedSwipeable>
  );
}
