import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AcpRemoteAgent, AgentInfo } from "@linkshell/wire";
import { routerStore } from "@/core/router-store";
import { AgentMark } from "@/icons";
import { Button, EmptyState, IconButton, useDialogs } from "@/primitives";
import { useInspectorConnection } from "../inspector/use-inspector-connection";
import { AgentDetail } from "./AgentDetail";
import { CustomAgentForm } from "./CustomAgentForm";
import { useAgentsI18n } from "./agents-i18n";
import { agentStatus } from "./status";
import { errorText } from "./forms";
import styles from "./agents.module.css";

/** A custom connection being added, or edited by its ID. */
type Editing = { kind: "add" } | { kind: "edit"; id: string };

/** The agents of one computer: which work, how to sign them in, and custom ACP connections. */
export function AgentsWorkspace({ computerKey, agentId }: { computerKey: string; agentId?: string }) {
  const { ta } = useAgentsI18n();
  const dialogs = useDialogs();
  const { connection, computer, machine, online } = useInspectorConnection({ computerKey, withView: false });
  const agents = useMemo<AgentInfo[]>(() => machine?.agents ?? [], [machine]);
  const [custom, setCustom] = useState<AcpRemoteAgent[]>([]);
  const [editing, setEditing] = useState<Editing>();
  const [listError, setListError] = useState<string>();
  const [rechecking, setRechecking] = useState(false);
  const dirty = useRef(false);
  const setDirty = useCallback((value: boolean) => { dirty.current = value; }, []);

  const loadCustom = useCallback(async () => {
    if (!connection) return;
    try {
      setCustom((await connection.link.call("agents.custom", {})).agents);
      setListError(undefined);
    } catch (reason) {
      setListError(errorText(reason));
    }
  }, [connection]);
  useEffect(() => { if (online) void loadCustom(); }, [online, loadCustom]);
  // Opening the page asks the computer again: an agent may have been installed or signed in since.
  useEffect(() => { if (online) void connection?.store.getState().refresh().catch(() => undefined); }, [connection, online]);

  const ready = agents.filter((agent) => agentStatus(agent).ready);
  const notReady = agents.filter((agent) => !agentStatus(agent).ready);
  const selected = agents.find((agent) => agent.id === agentId) ?? ready[0] ?? agents[0];
  const computerName = computer?.machine.name ?? machine?.hostname ?? computerKey;

  /** Leaving unsaved settings asks first. */
  const leave = async (then: () => void) => {
    if (dirty.current) {
      const discard = await dialogs.confirm(ta("discardTitle"), { confirmLabel: ta("discard"), cancelLabel: ta("keepEditing"), destructive: true });
      if (!discard) return;
      dirty.current = false;
    }
    then();
  };
  const select = (id: string) => void leave(() => {
    setEditing(undefined);
    routerStore.getState().navigate({ kind: "agents", computerKey, agentId: id }, { replace: true });
  });
  const recheck = async () => {
    setRechecking(true);
    try {
      await connection?.store.getState().refresh();
      await loadCustom();
    } finally {
      setRechecking(false);
    }
  };
  const item = (agent: AgentInfo) => {
    const status = agentStatus(agent);
    return (
      <button key={agent.id} type="button" className={styles.item} aria-current={!editing && selected?.id === agent.id} onClick={() => select(agent.id)}>
        <AgentMark agent={agent.id} size={16} />
        <span className={`${styles.itemName} ls-truncate`}>{agent.label}</span>
        {custom.some((entry) => entry.id === agent.id) ? <span className={styles.itemStatus}>{ta("custom")}</span> : null}
        {!status.ready ? <span className={styles.itemStatus} data-tone={status.tone}>{ta(status.key)}</span> : null}
      </button>
    );
  };

  if (!connection || !machine) {
    return (
      <div className="shell-page shell-page--centered">
        <EmptyState icon="computer-pc" title={ta("offlineTitle")} description={ta("offline")} />
      </div>
    );
  }

  const definition = editing?.kind === "edit" ? custom.find((entry) => entry.id === editing.id) : undefined;

  return (
    <div className="shell-page">
      <div className="shell-page__inner">
        <header className="shell-page__header">
          <div className="shell-page__heading">
            <h1 className="shell-page__title">{ta("title")}</h1>
            <span className="shell-page__subtitle">{ta("subtitle", { computer: computerName })}</span>
          </div>
          <div className={styles.rowActions}>
            <IconButton icon="refresh" label={ta("recheck")} loading={rechecking} disabled={!online} onClick={() => void recheck()} />
            <Button variant="secondary" leadingIcon="plus" disabled={!online} onClick={() => void leave(() => setEditing({ kind: "add" }))}>{ta("addConnection")}</Button>
          </div>
        </header>
        {!online ? <p className={styles.notice}>{ta("offline")}</p> : null}
        {listError ? <p className={styles.notice} data-tone="danger" role="alert">{listError}</p> : null}
        <div className={styles.columns}>
          <nav className={styles.list} aria-label={ta("title")}>
            {ready.length > 0 ? <span className={styles.groupLabel}>{ta("ready")}</span> : null}
            {ready.map(item)}
            {notReady.length > 0 ? <span className={styles.groupLabel}>{ta("notReady")}</span> : null}
            {notReady.map(item)}
          </nav>
          {editing && (editing.kind === "add" || definition) ? (
            <CustomAgentForm
              key={editing.kind === "edit" ? editing.id : "new"}
              connection={connection}
              existing={definition}
              takenIds={new Set(agents.map((agent) => agent.id))}
              online={online}
              onCancel={() => setEditing(undefined)}
              onSaved={(id) => {
                setEditing(undefined);
                void recheck().then(() => routerStore.getState().navigate({ kind: "agents", computerKey, agentId: id }, { replace: true }));
              }}
              onRemoved={() => {
                setEditing(undefined);
                void recheck().then(() => routerStore.getState().navigate({ kind: "agents", computerKey }, { replace: true }));
              }}
            />
          ) : selected ? (
            <AgentDetail
              key={selected.id}
              computerKey={computerKey}
              connection={connection}
              agent={selected}
              computerName={computerName}
              online={online}
              onDirtyChange={setDirty}
              onEdit={custom.some((entry) => entry.id === selected.id) ? () => void leave(() => setEditing({ kind: "edit", id: selected.id })) : undefined}
            />
          ) : (
            <EmptyState icon="settings" title={ta("none")} />
          )}
        </div>
      </div>
    </div>
  );
}
