import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_MONO_FONT_STACK,
  DESKTOP_LOCAL,
  I18nProvider,
  STORAGE_KEYS,
  WINDOWS_MONO_FONT_STACK,
  buildCodeFontFamily,
  codeFontStore,
  codeLineHeightPx,
  readLocal,
  resetCodeFontPreferences,
  resetDesktopStorageForTests,
  sanitizeCustomFontFamilies,
  setCodeFontSize,
} from "../src/core";
import type { Connection } from "../src/core/connections";
import { FileViewerTabPanel } from "../src/features/inspector/FileViewerTabPanel";
import {
  getTerminalStageController,
  resetTerminalStagesForTests,
} from "../src/features/inspector/terminal-runtime";
import { SystemSettingsPage } from "../src/features/system/SystemSettingsPage";
import { DialogProvider } from "../src/primitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeFileConnection(text: string): Connection {
  const storeListeners = new Set<() => void>();
  const state = {
    online: true,
    machine: {
      id: "m-local",
      hostname: "macbook",
      platform: "darwin",
      protocol: 5,
      features: ["projectFiles", "fileManage"],
    },
  };
  return {
    computer: {
      key: DESKTOP_LOCAL,
      gateway: "local",
      machine: { id: "m-local", name: "MacBook", online: true },
    },
    link: {
      call: vi.fn(async (method: string) => {
        if (method === "fs.read") {
          return {
            kind: "text",
            path: "/repo/variants.py",
            text,
            size: text.length,
            truncated: false,
            modifiedAt: 1000,
          };
        }
        return {};
      }),
    },
    store: {
      getState: () => state,
      subscribe: (fn: () => void) => {
        storeListeners.add(fn);
        return () => storeListeners.delete(fn);
      },
    },
  } as unknown as Connection;
}

describe("Unified code & terminal font preferences", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetDesktopStorageForTests({ [STORAGE_KEYS.locale]: "zh" });
    resetCodeFontPreferences();
    resetTerminalStagesForTests();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    resetTerminalStagesForTests();
    resetDesktopStorageForTests();
  });

  it("places Western monospace families before CJK proportional fallbacks and sanitizes custom input", () => {
    expect(DEFAULT_MONO_FONT_STACK.indexOf("ui-monospace")).toBeLessThan(
      DEFAULT_MONO_FONT_STACK.indexOf('"PingFang SC"'),
    );
    expect(DEFAULT_MONO_FONT_STACK.indexOf("Menlo")).toBeLessThan(
      DEFAULT_MONO_FONT_STACK.indexOf('"PingFang SC"'),
    );
    expect(WINDOWS_MONO_FONT_STACK.indexOf("Consolas")).toBeLessThan(
      WINDOWS_MONO_FONT_STACK.indexOf('"Microsoft YaHei UI"'),
    );

    expect(
      sanitizeCustomFontFamilies('Berkeley Mono, "Iosevka; color:red", sans-serif, monospace'),
    ).toBe('"Berkeley Mono", "Iosevka color:red", monospace');

    const customStack = buildCodeFontFamily("custom", "Berkeley Mono", "macos");
    expect(customStack.startsWith('"Berkeley Mono", ui-monospace')).toBe(true);
  });

  it("updates CSS variables, storage, virtualized file viewer line height, and mounted terminals from SystemSettingsPage", async () => {
    // Mount a headless terminal session to verify live synchronization.
    const termController = getTerminalStageController("stage-font-test", DESKTOP_LOCAL);
    const termSlot = document.createElement("div");
    host.appendChild(termSlot);
    termSlot.appendChild(termController.stageEl);

    const termConn = {
      computer: {
        key: DESKTOP_LOCAL,
        gateway: "local",
        machine: { id: "m-local", name: "MacBook", online: true },
      },
      link: {
        call: vi.fn(async (method: string) => {
          if (method === "terminals.list") {
            return {
              terminals: [
                { id: "t-1", title: "zsh", cwd: "/repo", cols: 80, rows: 24 },
              ],
            };
          }
          if (method === "terminals.attach") {
            return { id: "t-1", cols: 80, rows: 24, seq: 0 };
          }
          return {};
        }),
        on: () => () => undefined,
      },
      store: {
        getState: () => ({ online: true }),
        subscribe: () => () => undefined,
      },
    } as unknown as Connection;

    await act(async () => {
      termController.bindConnection(termConn);
      await termController.refreshList();
    });

    const headlessPre = termController.stageEl.querySelector<HTMLPreElement>(
      ".xterm-headless-screen",
    )!;
    expect(headlessPre).not.toBeNull();
    expect(headlessPre.style.fontSize).toBe(`${DEFAULT_CODE_FONT_SIZE}px`);

    const bigPy = Array.from(
      { length: 600 },
      (_, idx) => `self.layer_${idx + 1} = nn.Linear(12, dim)`,
    ).join("\n");
    const fileConn = makeFileConnection(bigPy);

    await act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <div>
              <SystemSettingsPage />
              <FileViewerTabPanel
                computerKey={DESKTOP_LOCAL}
                sessionId="sess-font"
                connection={fileConn}
                online
                cwd="/repo"
                filePath="/repo/variants.py"
              />
            </div>
          </DialogProvider>
        </I18nProvider>,
      );
    });

    // Default state leaves --ls-custom-font-mono unset so platform default stack applies.
    expect(
      document.documentElement.style.getPropertyValue("--ls-custom-font-mono"),
    ).toBe("");
    expect(
      document.documentElement.style.getPropertyValue("--ls-code-font-size"),
    ).toBe("13px");
    expect(
      document.documentElement.style.getPropertyValue("--ls-code-line-height"),
    ).toBe("20px");

    // Select "custom" font and enter "Maple Mono NF"
    const fontSelect = host.querySelector<HTMLSelectElement>(
      'select[aria-label="代码与终端字体"]',
    )!;
    expect(fontSelect).not.toBeNull();
    await act(async () => {
      fontSelect.value = "custom";
      fontSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const customInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="自定义等宽字体名称"]',
    )!;
    expect(customInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(customInput, "Berkeley Mono");
      customInput.dispatchEvent(new Event("input", { bubbles: true }));
      customInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(readLocal(STORAGE_KEYS.codeFontPreset, "")).toBe("custom");
    expect(readLocal(STORAGE_KEYS.codeFontCustom, "")).toBe("Berkeley Mono");
    expect(
      document.documentElement.style.getPropertyValue("--ls-custom-font-mono"),
    ).toContain('"Berkeley Mono"');
    expect(headlessPre.style.fontFamily).toContain('"Berkeley Mono"');

    // Increase code font size via settings `+` button -> updates CSS vars, storage, terminal, and virtualized spacer!
    const largerBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="放大代码字号"]',
    )!;
    await act(async () => {
      largerBtn.click();
      largerBtn.click();
    });

    expect(codeFontStore.getState().fontSize).toBe(15);
    expect(readLocal(STORAGE_KEYS.codeFontSize, 0)).toBe(15);
    expect(readLocal(STORAGE_KEYS.terminalFontSize, 0)).toBe(15);
    expect(
      document.documentElement.style.getPropertyValue("--ls-code-font-size"),
    ).toBe("15px");
    const expectedLh = codeLineHeightPx(15);
    expect(
      document.documentElement.style.getPropertyValue("--ls-code-line-height"),
    ).toBe(`${expectedLh}px`);
    expect(termController.store.getState().fontSize).toBe(15);
    expect(headlessPre.style.fontSize).toBe("15px");

    // Changing terminal font size directly also updates unified code font size.
    await act(async () => {
      setCodeFontSize(16);
    });
    expect(headlessPre.style.fontSize).toBe("16px");
    expect(
      document.documentElement.style.getPropertyValue("--ls-code-font-size"),
    ).toBe("16px");
  });
});
