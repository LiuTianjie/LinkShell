import {
  HybridLanGatewaySocket as CoreHybridLanGatewaySocket,
  type HybridExhaustion,
  type HybridLanGatewaySocketOptions,
} from "@linkshell/client-core";

export { LanE2eeSocket } from "@linkshell/client-core";

const DEFAULT_HAPPY_EYEBALLS_DELAY_MS = 250;

const PROTOCOL_REFUSALS = ["not_paired", "bad_identity", "not_allowed", "accounts_disabled", "not_admitted"];

function isProtocolRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && PROTOCOL_REFUSALS.includes(code);
}

/**
 * What the phone shows when neither path opened. A refusal from the gateway (not paired, not
 * allowed) says what the user has to do, so it wins over a LAN that merely could not be
 * reached, unless the LAN itself refused.
 */
function reportExhausted({ step, lanError, gatewayError }: HybridExhaustion): { error?: unknown; reason: string } {
  const error =
    gatewayError !== undefined && (isProtocolRefusal(gatewayError) || !isProtocolRefusal(lanError))
      ? gatewayError
      : (lanError ?? gatewayError);
  const message =
    error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : undefined;
  // A LAN that errored closes as `lan_timeout`, so `socketErrorKind` words it like a LAN that never answered.
  return { error, reason: message ?? (step === "lan_error" ? "lan_timeout" : step) };
}

/** The phone's LAN + gateway race: the gateway starts 250 ms after the LAN unless told otherwise. */
export class HybridLanGatewaySocket extends CoreHybridLanGatewaySocket {
  constructor(
    options: Pick<HybridLanGatewaySocketOptions, "openLan" | "openGateway" | "lanTimeoutMs" | "onRouteSelected"> & {
      happyEyeballsDelayMs?: number;
    },
  ) {
    super({
      ...options,
      happyEyeballsDelayMs: options.happyEyeballsDelayMs ?? DEFAULT_HAPPY_EYEBALLS_DELAY_MS,
      reportExhausted,
    });
  }

  // `HostLink` drops a socket through `terminate` when there is one. The phone closes instead:
  // an open tunnel then tells the computer its channel is over.
  override terminate(): void {
    this.close();
  }
}
