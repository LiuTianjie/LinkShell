import type { MenuAction } from "@react-native-menu/menu";
import type { ConfigMenuItem } from "@linkshell/client-core";

/** A session-settings menu as the platform menu takes it; `image` marks the top-level rows. */
export function configMenuActions(
  items: readonly ConfigMenuItem[],
  options: { disabled?: boolean; image?: (item: ConfigMenuItem) => string | undefined } = {},
): MenuAction[] {
  return items.map((item): MenuAction => {
    const image = options.image?.(item);
    if (item.children) {
      return {
        id: item.id,
        title: item.title,
        ...(item.subtitle ? { subtitle: item.subtitle } : {}),
        ...(image ? { image } : {}),
        ...(item.checked ? { state: "on" as const } : {}),
        subactions: configMenuActions(item.children, { disabled: options.disabled }),
      };
    }
    return {
      id: item.id,
      title: item.title,
      ...(item.subtitle ? { subtitle: item.subtitle } : {}),
      ...(image ? { image } : {}),
      state: item.checked ? ("on" as const) : ("off" as const),
      attributes: { disabled: options.disabled ?? false },
    };
  });
}
