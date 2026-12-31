import type { AgentInfo } from "@linkshell/wire";
import type { AgentsKey } from "./agents-i18n";

export interface AgentStatus {
  key: AgentsKey;
  ready: boolean;
  tone?: "warning";
}

/** What the list and the detail say about an agent, in the order that matters to someone using it. */
export function agentStatus(agent: AgentInfo): AgentStatus {
  if (!agent.installed) return { key: "statusNotInstalled", ready: false };
  if (agent.auth?.state === "missing") return { key: "statusSignedOut", ready: false, tone: "warning" };
  if (agent.problem) return { key: "statusProblem", ready: false, tone: "warning" };
  return { key: agent.auth?.state === "ok" ? "statusSignedIn" : "statusReady", ready: true };
}
