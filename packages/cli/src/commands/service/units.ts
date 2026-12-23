// The one place that chooses a unit file format by platform: the file a service is installed as, and the
// values read back from an installed one. The formats themselves are in units/.
import type { ServiceContext, ServicePlatform, ServiceSpec } from "./context.js";
import { buildLaunchdPlist, extractPlistEnvValue } from "./units/launchd.js";
import { buildSystemdUnit, extractGatewayFromSystemdUnit, extractHomeFromSystemdUnit } from "./units/systemd.js";
import { buildWindowsWrapperCmd, extractGatewayFromWindowsWrapper, extractHomeFromWindowsWrapper } from "./units/windows.js";

export { buildLaunchdPlist, buildSystemdUnit, buildWindowsWrapperCmd };

/** The unit file that starts `service` with `args` on the context's platform, and the mode it is written with. */
export function buildUnitFile(ctx: ServiceContext, service: ServiceSpec, args: string[]): { content: string; mode: number } {
  switch (ctx.platform) {
    case "darwin":
      return {
        content: buildLaunchdPlist(ctx, {
          label: service.launchdLabel,
          args,
          logName: service.logName,
          includeGateway: service.carriesGatewayEnv,
        }),
        mode: 0o644,
      };
    case "linux":
      return {
        content: buildSystemdUnit(ctx, {
          description: service.systemdDescription,
          args,
          logName: service.logName,
          includeGateway: service.carriesGatewayEnv,
        }),
        mode: 0o644,
      };
    case "win32":
      // The wrapper script is the host's alone: it takes no service and no arguments.
      return { content: buildWindowsWrapperCmd(ctx), mode: 0o755 };
  }
}

/** Extracts an existing LINKSHELL_HOME value from a previously installed unit/plist/wrapper. */
export function extractHomeFromServiceFile(platform: ServicePlatform, content: string): string | undefined {
  switch (platform) {
    case "linux":
      return extractHomeFromSystemdUnit(content);
    case "darwin":
      return extractPlistEnvValue(content, "LINKSHELL_HOME");
    case "win32":
      return extractHomeFromWindowsWrapper(content);
  }
}

/** Extracts an existing LINKSHELL_GATEWAY value from a previously installed unit/plist/wrapper. */
export function extractGatewayFromServiceFile(platform: ServicePlatform, content: string): string | undefined {
  switch (platform) {
    case "linux":
      return extractGatewayFromSystemdUnit(content);
    case "darwin":
      return extractPlistEnvValue(content, "LINKSHELL_GATEWAY");
    case "win32":
      return extractGatewayFromWindowsWrapper(content);
  }
}
