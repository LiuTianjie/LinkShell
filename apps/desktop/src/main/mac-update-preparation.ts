interface Preparation {
  /** Runs before stopping local media or Host; returning false aborts cleanly with no teardown. */
  confirm?(): Promise<boolean>;
  prepare(options?: { force?: boolean }): Promise<unknown>;
  recover(): Promise<unknown>;
  resume(): void;
  cancelled?(): void;
  failed(message: string): void;
  /** The progress line's words in the page's language; Chinese when not given. */
  text?: { paused(reason: string): string; recover(reason: string): string; retry: string };
}

const ZH_TEXT = {
  paused: (why: string) => `更新已暂停：${why}。`,
  recover: (why: string) => `服务恢复需要处理：${why}。`,
  retry: "可点击更新并重启重试。",
};

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Coordinates Sparkle's postponed relaunch with Clean-Takeover `prepare-update`:
 * Sparkle waits until the running Host (whether app-owned, service-owned, or cross-channel)
 * is confirmed stopped and the v2 update marker is written.
 */
export function macUpdatePreparation(actions: Preparation): (options?: { force?: boolean }) => Promise<void> {
  let pending: Promise<void> | undefined;
  const prepare = async (options?: { force?: boolean }) => {
    if (actions.confirm) {
      let confirmed: boolean;
      try {
        confirmed = await actions.confirm();
      } catch {
        confirmed = false;
      }
      if (!confirmed) {
        actions.cancelled?.();
        return;
      }
    }
    try { await actions.prepare(options); }
    catch (error) {
      const text = actions.text ?? ZH_TEXT;
      let message = text.paused(reason(error));
      // A timed-out command may have stopped the Host before it could report success; clean-takeover recover restores it.
      try { await actions.recover(); }
      catch (recovery) { message += text.recover(reason(recovery)); }
      actions.failed(`${message}${text.retry}`);
      return;
    }
    actions.resume();
  };
  return (options?: { force?: boolean }) => pending ??= prepare(options).finally(() => { pending = undefined; });
}
