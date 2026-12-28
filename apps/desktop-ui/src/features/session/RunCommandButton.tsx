import { useMemo, useRef, useState } from "react";
import { engine, routerStore, type Connection } from "@/core";
import { DesktopIcon } from "@/icons";
import { useDialogs } from "@/primitives";
import { openTerminalTabInInspector } from "../inspector/inspector-tabs-store";
import { getTerminalStageController } from "../inspector/terminal-runtime";
import { runnableCommand } from "./run-command";
import { useClientSelector, useSessionCopy } from "./session-helpers";

interface RunCommandButtonProps {
  code: string;
  language?: string;
  computerKey: string;
  connection?: Connection;
  sessionId?: string;
  cwd?: string;
}

/** Runs a shell code block in a new terminal, on the computer and in the directory of its session. */
export function RunCommandButton({
  code,
  language,
  computerKey,
  connection: givenConnection,
  sessionId,
  cwd,
}: RunCommandButtonProps) {
  const copy = useSessionCopy();
  const dialogs = useDialogs();
  const connection = givenConnection ?? engine.connectionForKey(computerKey);
  const online = useClientSelector(connection, (s) => s.status === "online", false);
  const platform = useClientSelector(connection, (s) => s.machine?.platform, undefined);
  const hostPlatform = platform ?? connection?.computer.machine.platform;
  const command = useMemo(
    () => runnableCommand(code, language, hostPlatform),
    [code, hostPlatform, language],
  );
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);

  if (!command || !connection) return null;

  const run = async () => {
    // A double click must not run the command twice; state alone updates too late for that.
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    try {
      if (command.multiline) {
        const confirmed = await dialogs.confirm(copy.runCommandConfirmBody, {
          title: copy.runCommandConfirmTitle,
          confirmLabel: copy.runCommandConfirm,
          code: command.display,
          destructive: false,
        });
        if (!confirmed) return;
      }
      // A call made offline waits for the connection: the command would run later, unannounced.
      if (connection.store.getState().status !== "online") {
        await dialogs.alert(copy.connectionOffline);
        return;
      }
      const controller = getTerminalStageController(computerKey, computerKey);
      controller.bindConnection(connection);
      const created = await controller.createTerminal({ cwd, sessionId, command: command.input });
      // An open bottom dock already shows the terminal just selected.
      if (created && !routerStore.getState().bottomDockOpen) {
        openTerminalTabInInspector(computerKey, sessionId, {
          id: created.id,
          title: created.title,
        });
      }
    } catch (error) {
      void dialogs.alert(error instanceof Error ? error.message : String(error));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  return (
    <button
      type="button"
      className="ls-code-wrap-btn ls-code-run-btn"
      aria-label={copy.runCommand}
      title={online ? copy.runCommand : copy.connectionOffline}
      disabled={!online || pending}
      onClick={() => void run()}
    >
      <DesktopIcon name="play" size="sm" />
    </button>
  );
}
