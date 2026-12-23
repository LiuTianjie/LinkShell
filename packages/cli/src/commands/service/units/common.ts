// What every unit file format shares: the environment a service is started with and the one check all three
// formats make on a value. Each format's own escaping is in its own file.
import type { ServiceContext } from "../context.js";

export function buildServiceEnvironment(ctx: ServiceContext, includeGateway = true): Record<string, string> {
  const env: Record<string, string> = {};
  // launchd and systemd --user start with a minimal PATH unless preserved; preserving PATH
  // ensures nvm/fnm/volta/mise/asdf/linuxbrew Node & agent CLIs resolve reliably.
  if ((ctx.platform === "darwin" || ctx.platform === "linux") && ctx.pathEnv) {
    env.PATH = ctx.pathEnv;
  }
  if (ctx.isCustomLinkshellHome) {
    env.LINKSHELL_HOME = ctx.linkshellHome;
  }
  if (includeGateway && ctx.gateway !== undefined) {
    env.LINKSHELL_GATEWAY = ctx.gateway;
  }
  if (ctx.appBundle) {
    env.LINKSHELL_APP_BUNDLE = ctx.appBundle;
  }
  return env;
}

export function sanitizeControlChars(value: string): string {
  if (value.includes("\0")) {
    throw new Error("Service configuration values cannot contain NUL bytes.");
  }
  return value.replace(/[\r\n]/g, "");
}
