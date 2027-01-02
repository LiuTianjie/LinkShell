import type { MenuAction } from "@react-native-menu/menu";
import { AppMenu } from "@/components/app-menu";
import { View } from "react-native";
import { COMPOSER_BUTTON_SIZE } from "@/lib/composer-layout";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { Icon } from "./icon";

interface PlusMenuProps {
  canAttachImages: boolean;
  canAttachAudio?: boolean;
  canAttachFiles?: boolean;
  /** The agent has slash commands to offer. */
  hasCommands: boolean;
  onPickPhoto: () => void;
  onTakePhoto: () => void;
  onPasteImage?: () => void;
  /** Opens the command picker. */
  onCommands: () => void;
  onPickAudio?: () => void;
  onPickFile?: () => void;
  disabled?: boolean;
}

/** The composer's "+": photos, camera and the agent's slash commands. */
export function PlusMenu({ canAttachImages, canAttachAudio, canAttachFiles, hasCommands, onPickPhoto, onTakePhoto, onPasteImage, onPickAudio, onPickFile, onCommands, disabled }: PlusMenuProps) {
  const { pick } = useLocale();
  const actions: MenuAction[] = [
    ...(canAttachImages
      ? [
          { id: "photo", title: pick({ zh: "照片", en: "Photos", ja: "写真" }), image: "photo.on.rectangle" },
          { id: "camera", title: pick({ zh: "拍照", en: "Camera", ja: "カメラ" }), image: "camera" },
          ...(onPasteImage
            ? [{ id: "paste-image", title: pick({ zh: "粘贴图片", en: "Paste Image", ja: "画像を貼り付け" }), image: "doc.on.clipboard" }]
            : []),
        ]
      : []),
    // A sheet with a search field, not a submenu: an agent can have over a hundred.
    ...(hasCommands ? [{ id: "commands", title: pick({ zh: "命令", en: "Commands", ja: "コマンド" }), image: "command" }] : []),
    ...(canAttachAudio ? [{ id: "audio", title: pick({ zh: "音频文件", en: "Audio File", ja: "音声ファイル" }), image: "waveform" }] : []),
    ...(canAttachFiles ? [{ id: "file", title: pick({ zh: "文件内容", en: "File Contents", ja: "ファイルの内容" }), image: "doc" }] : []),
  ];
  return (
    <AppMenu
      actions={actions}
      shouldOpenOnLongPress={false}
      onPressAction={({ nativeEvent }) => {
        const id = nativeEvent.event;
        if (id === "photo") onPickPhoto();
        else if (id === "camera") onTakePhoto();
        else if (id === "paste-image") onPasteImage?.();
        else if (id === "commands") onCommands();
        else if (id === "audio") onPickAudio?.();
        else if (id === "file") onPickFile?.();
      }}
    >
      <View
        accessibilityRole="button"
        accessibilityLabel={pick({ zh: "添加", en: "Add", ja: "追加" })}
        pointerEvents={disabled ? "none" : "auto"}
        style={{
          width: 44,
          height: 44,
          alignItems: "center",
          justifyContent: "center",
          opacity: disabled ? 0.5 : 1,
        }}
      >
        <View style={{ width: COMPOSER_BUTTON_SIZE, height: COMPOSER_BUTTON_SIZE, borderRadius: COMPOSER_BUTTON_SIZE / 2, backgroundColor: colors.fill, alignItems: "center", justifyContent: "center" }}>
          <Icon sf="plus" md="add" size={14} weight="medium" />
        </View>
      </View>
    </AppMenu>
  );
}
