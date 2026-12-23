import type { AcpAgentAdapter } from "../adapter.js";

export const copilotAdapter = (): AcpAgentAdapter => ({
  // Copilot reports the session's totals with every prompt; counted as a turn's, each prompt would add the whole session again.
  usageScope: "session",
});
