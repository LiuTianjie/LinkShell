import { Menu, type BrowserWindow, type MenuItemConstructorOptions, type WebContents } from "electron";

export interface EditingLabels { undo: string; redo: string; cut: string; copy: string; copyImage?: string; paste: string; delete: string; selectAll: string }

const ZH_LABELS: Required<EditingLabels> = { undo: "撤销", redo: "重做", cut: "剪切", copy: "复制", copyImage: "复制图片", paste: "粘贴", delete: "删除", selectAll: "全选" };

export function installEditingContextMenu(web: WebContents, getWindow: () => BrowserWindow | undefined, trusted: () => boolean, labels: () => EditingLabels = () => ZH_LABELS): void {
  web.on("context-menu", (_event, params) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || !trusted() || !params.frame) return;
    // Electron has no default editing menu. Chromium's edit flags preserve read-only and
    // password-field restrictions; native roles act on the clicked frame without a page bridge.
    // Rows with their own menus cancel the DOM contextmenu event before it reaches Electron.
    const hasImage = params.mediaType === "image" && Boolean(params.hasImageContents);
    const hasTextContext = params.isEditable || Boolean(params.selectionText);
    if (!hasTextContext && !hasImage) return;
    const flags = params.editFlags;
    const text = labels();
    const items: MenuItemConstructorOptions[] = [];
    if (hasImage) {
      const { x, y } = params;
      items.push({
        label: text.copyImage ?? ZH_LABELS.copyImage,
        click: () => {
          if (!web.isDestroyed()) web.copyImageAt(x, y);
        },
      });
    }
    if (hasTextContext) {
      if (items.length > 0) items.push({ type: "separator" });
      if (params.isEditable) items.push(
        { label: text.undo, role: "undo", enabled: flags.canUndo },
        { label: text.redo, role: "redo", enabled: flags.canRedo },
        { type: "separator" },
        { label: text.cut, role: "cut", enabled: flags.canCut },
      );
      items.push({ label: text.copy, role: "copy", enabled: flags.canCopy });
      if (params.isEditable) items.push(
        { label: text.paste, role: "paste", enabled: flags.canPaste },
        { label: text.delete, role: "delete", enabled: flags.canDelete },
      );
      items.push({ type: "separator" }, { label: text.selectAll, role: "selectAll", enabled: flags.canSelectAll });
    }
    Menu.buildFromTemplate(items).popup({ window, frame: params.frame });
  });
}
