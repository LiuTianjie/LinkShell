import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { I18nProvider, routerStore, type Connection } from "../src/core";
import {
  getInspectorScopeTabs,
  inspectorTabsStore,
} from "../src/features/inspector/inspector-tabs-store";
import { MarkdownView } from "../src/features/session/MarkdownView";
import { runnableCommand } from "../src/features/session/run-command";
import { DialogProvider } from "../src/primitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { createTerminal, bindConnection } = vi.hoisted(() => ({
  createTerminal: vi.fn(),
  bindConnection: vi.fn(),
}));
vi.mock("../src/features/inspector/terminal-runtime", () => ({
  getTerminalStageController: () => ({ bindConnection, createTerminal }),
}));

const input = (code: string, lang = "bash", platform = "darwin") =>
  runnableCommand(code, lang, platform)?.input;

describe("runnableCommand", () => {
  it("offers shell blocks only, and Windows shells only on Windows", () => {
    expect(input("pnpm test\n")).toBe("pnpm test");
    expect(input("pnpm test", "ts")).toBeUndefined();
    expect(runnableCommand("pnpm test", undefined, "darwin")).toBeUndefined();
    expect(input("dir", "powershell")).toBeUndefined();
    expect(input("dir", "PowerShell", "win32")).toBe("dir");
  });

  it("drops comments and prompts, which an interactive zsh would run", () => {
    expect(input("# don't skip this\npnpm i  # installs\n\n# next\npnpm build")).toBe(
      "pnpm i\rpnpm build",
    );
    expect(input("$ git status\n$ git diff")).toBe("git status\rgit diff");
    expect(input("# nothing to run")).toBeUndefined();
  });

  it("keeps a # that is not a comment", () => {
    for (const code of [
      "echo 'a # b' \"c # d\"",
      "echo $# ${#x} a#b \\# c",
      "echo $'it\\'s # here'",
    ]) {
      expect(input(code)).toBe(code);
    }
    expect(input("cat <<EOF\n# title\n\nEOF")).toBe("cat <<EOF\r# title\r\rEOF");
  });

  it("refuses control and invisible characters and what the host would not take", () => {
    expect(input("echo a\u001b[201~")).toBeUndefined();
    expect(input("echo a\tb")).toBeUndefined();
    expect(input("echo a\u202eb")).toBeUndefined();
    expect(input(`echo ${"a".repeat(4000)}`)).toBeUndefined();
  });
});

describe("running a code block from an answer", () => {
  let container: HTMLDivElement;
  let root: Root;
  const store = createStore(() => ({ status: "online", machine: { platform: "darwin" } }));
  const connection = {
    computer: { key: "pc", machine: { platform: "darwin" } },
    store,
  } as unknown as Connection;

  beforeEach(() => {
    localStorage.clear();
    store.setState({ status: "online" });
    inspectorTabsStore.setState({ byScope: {}, drafts: {}, closedByScope: {} });
    routerStore.getState().toggleBottomDock(false);
    createTerminal.mockReset().mockResolvedValue({ id: "t1", title: "zsh" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (text: string, props: { streaming?: boolean; runnableCommands?: boolean } = {}) =>
    act(async () => {
      root.render(
        <I18nProvider>
          <DialogProvider>
            <MarkdownView
              text={text}
              computerKey="pc"
              connection={connection}
              sessionId="s1"
              cwd="/work"
              runnableCommands
              {...props}
            />
          </DialogProvider>
        </I18nProvider>,
      );
    });
  const runButton = () => container.querySelector<HTMLButtonElement>(".ls-code-run-btn");
  const click = (el: HTMLElement) => act(async () => el.click());
  const block = (code: string) => `\`\`\`bash\n${code}\n\`\`\``;

  it("runs one command at once in the session's directory and shows its terminal", async () => {
    await render(block("pnpm test"));
    await act(async () => {
      runButton()!.click();
      runButton()!.click();
    });
    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(createTerminal).toHaveBeenCalledWith({
      cwd: "/work",
      sessionId: "s1",
      command: "pnpm test",
    });
    expect(getInspectorScopeTabs("pc", "s1").activeId).toBe("terminal:t1");
  });

  it("asks before several commands, showing them, and runs nothing when cancelled", async () => {
    await render(block("pnpm i\npnpm build"));
    await click(runButton()!);
    expect(createTerminal).not.toHaveBeenCalled();
    expect(document.querySelector(".ls-dialog__code")?.textContent).toBe("pnpm i\npnpm build");
    const buttons = () =>
      document.querySelectorAll<HTMLButtonElement>("dialog .ls-dialog__footer button");
    await click(buttons()[0]!);
    expect(createTerminal).not.toHaveBeenCalled();

    await click(runButton()!);
    await click(buttons()[1]!);
    expect(createTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ command: "pnpm i\rpnpm build" }),
    );
  });

  it("does not run a confirmed command once the connection is gone", async () => {
    await render(block("pnpm i\npnpm build"));
    await click(runButton()!);
    await act(async () => store.setState({ status: "connecting" }));
    await click(
      document.querySelectorAll<HTMLButtonElement>("dialog .ls-dialog__footer button")[1]!,
    );
    expect(createTerminal).not.toHaveBeenCalled();
    expect(runButton()!.disabled).toBe(true);
  });

  it("offers nothing outside answers, while streaming, or on other languages", async () => {
    await render(block("pnpm test"), { runnableCommands: false });
    expect(runButton()).toBeNull();
    await render(block("pnpm test"), { streaming: true });
    expect(runButton()).toBeNull();
    await render("```ts\nconst a = 1;\n```");
    expect(runButton()).toBeNull();
  });
});
