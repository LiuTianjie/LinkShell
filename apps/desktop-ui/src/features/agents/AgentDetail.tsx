import { useCallback, useEffect, useState } from "react";
import {
  acpAgentSettingsSchema,
  isAppError,
  type AcpAgentSettings,
  type AcpMcpServer,
  type AcpProvider,
  type AgentInfo,
  type MethodResult,
} from "@linkshell/wire";
import type { ClientState } from "@linkshell/client-core";
import { routerStore } from "@/core/router-store";
import type { Connection } from "@/core";
import { AgentMark } from "@/icons";
import { AutoGrowTextarea, Badge, Button, Field, IconButton, Input, Select, Switch, useDialogs } from "@/primitives";
import { ApprovalCard } from "../session/ApprovalQuestionCards";
import { useClientSelector } from "../session/session-helpers";
import { useAgentsI18n } from "./agents-i18n";
import { agentStatus } from "./status";
import { McpServerForm } from "./McpServerForm";
import { errorText, nonEmptyLines, parsePairs, writePairs } from "./forms";
import styles from "./agents.module.css";

type AcpInfo = MethodResult<"agents.acp">;

const NO_INTERACTIONS: ClientState["interactions"][string] = [];

/** One agent on one computer: its state, sign-in, and the settings LinkShell keeps for it. */
export function AgentDetail({ computerKey, connection, agent, computerName, online, onDirtyChange, onEdit }: {
  computerKey: string;
  connection: Connection;
  agent: AgentInfo;
  computerName: string;
  online: boolean;
  onDirtyChange: (dirty: boolean) => void;
  /** Set for a custom connection: opens its definition. */
  onEdit?: () => void;
}) {
  const { ta } = useAgentsI18n();
  const dialogs = useDialogs();
  const status = agentStatus(agent);
  const [info, setInfo] = useState<AcpInfo>();
  const [settings, setSettings] = useState<AcpAgentSettings>();
  const [directories, setDirectories] = useState("");
  /** Agents with their own protocol (Codex) have no ACP settings. */
  const [notAcp, setNotAcp] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  /** A refused save, said beside the Save button: the page is long. */
  const [saveError, setSaveError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [editingServer, setEditingServer] = useState<number>();
  const interactions = useClientSelector(connection, (s) => s.interactions[agent.id] ?? NO_INTERACTIONS, NO_INTERACTIONS);

  const adopt = useCallback((next: AcpInfo) => {
    setInfo(next);
    setSettings(next.settings);
    setDirectories(next.settings.additionalDirectories.join("\n"));
  }, []);
  const load = useCallback(async () => {
    adopt(await connection.link.call("agents.acp", { agent: agent.id }, 60_000));
  }, [adopt, connection, agent.id]);

  const run = useCallback(async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    setError(undefined);
    setSaved(false);
    try {
      await action();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(undefined);
    }
  }, []);

  useEffect(() => {
    if (!agent.installed || !online || notAcp) return;
    let cancelled = false;
    setError(undefined);
    connection.link.call("agents.acp", { agent: agent.id }, 60_000).then(
      (next) => { if (!cancelled) adopt(next); },
      (reason: unknown) => {
        if (cancelled) return;
        if (isAppError(reason, "not_supported")) setNotAcp(true);
        else setError(errorText(reason));
      },
    );
    return () => { cancelled = true; };
  }, [adopt, connection, agent.id, agent.installed, online, notAcp]);

  const next = settings && { ...settings, additionalDirectories: nonEmptyLines(directories) };
  const dirty = Boolean(info && next && JSON.stringify(next) !== JSON.stringify(info.settings));
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const unavailable = !online || Boolean(busy);
  const recheck = () => void run("recheck", async () => {
    await connection.store.getState().refresh();
    if (agent.installed && !notAcp) await load();
  });
  const openTerminal = (terminalId?: string) =>
    routerStore.getState().navigate({ kind: "terminals", computerKey, ...(terminalId ? { terminalId } : {}) });
  const signIn = (methodId: string) => void run(methodId, async () => {
    const result = await connection.link.call("agents.authenticate", { agent: agent.id, methodId }, 0);
    await connection.store.getState().refresh();
    if (result.terminalId) openTerminal(result.terminalId);
  });
  const signOut = async () => {
    const yes = await dialogs.confirm(ta("signOutConfirm"), { confirmLabel: ta("signOut"), destructive: true });
    if (!yes) return;
    void run("logout", async () => {
      await connection.link.call("agents.authenticate", { agent: agent.id, logout: true });
      await connection.store.getState().refresh();
    });
  };
  const save = () => void run("save", async () => {
    setSaveError(undefined);
    try {
      await connection.link.call("agents.configure", { agent: agent.id, settings: acpAgentSettingsSchema.parse(next) }, 60_000);
    } catch (reason) {
      setSaveError(errorText(reason));
      return;
    }
    await load();
    await connection.store.getState().refresh();
    setSaved(true);
  });
  const revert = () => {
    if (!info) return;
    adopt(info);
    setEditingServer(undefined);
    setSaveError(undefined);
  };
  const putServer = (index: number, server: AcpMcpServer) => {
    setSettings((value) => value && {
      ...value,
      mcpServers: index >= value.mcpServers.length ? [...value.mcpServers, server] : value.mcpServers.map((entry, i) => (i === index ? server : entry)),
    });
    setEditingServer(undefined);
  };

  const meta = [agent.version ? ta("version", { version: agent.version }) : undefined, info ? `ACP ${info.features.protocolVersion}` : undefined].filter(Boolean).join(" · ");

  return (
    <section className={styles.detail} aria-label={agent.label}>
      <header className={styles.identity}>
        <AgentMark agent={agent.id} size={32} />
        <div className={styles.identityText}>
          <h2 className={`${styles.identityName} ls-truncate`}>{agent.label}</h2>
          {meta ? <span className={styles.identityMeta}>{meta}</span> : null}
        </div>
        <Badge tone={status.ready ? "ok" : "neutral"} dot={status.ready ? "ok" : status.tone === "warning" ? "waiting" : "offline"}>
          {ta(status.key)}
        </Badge>
        {onEdit ? <Button size="sm" variant="secondary" leadingIcon="edit" onClick={onEdit}>{ta("edit")}</Button> : null}
      </header>

      {!agent.installed || agent.auth?.state === "missing" || agent.problem ? (
        <div className={styles.notice} data-tone={agent.problem && agent.installed ? "danger" : undefined} role="status">
          {!agent.installed
            ? agent.problem || ta("notInstalled", { computer: computerName, name: agent.label })
            : agent.auth?.state === "missing"
              ? agent.auth.hint || ta("managedSignIn", { name: agent.label, computer: computerName })
              : agent.problem}
          <div className={styles.noticeActions}>
            {agent.installed && agent.auth?.state === "missing" ? (
              <Button size="sm" variant="secondary" leadingIcon="terminal" disabled={!online} onClick={() => openTerminal()}>{ta("openTerminal")}</Button>
            ) : null}
            <Button size="sm" variant="secondary" leadingIcon="refresh" loading={busy === "recheck"} disabled={unavailable} onClick={recheck}>{ta("recheck")}</Button>
          </div>
        </div>
      ) : null}

      {interactions.map((interaction) => (
        <ApprovalCard key={interaction.requestId} permission={interaction} connection={connection} agent={agent.id} />
      ))}

      {error ? (
        <div className={styles.notice} data-tone="danger" role="alert">
          {error}
          {!info && agent.installed && !notAcp ? (
            <div className={styles.noticeActions}>
              <Button size="sm" variant="secondary" loading={busy === "load"} disabled={unavailable} onClick={() => void run("load", load)}>{ta("retry")}</Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {notAcp && agent.installed && agent.auth?.state !== "missing" ? (
        <div className={styles.section}>
          <div className={styles.sectionHead}><h3 className={styles.sectionTitle}>{ta("account")}</h3></div>
          <p className={styles.empty}>{ta("managedSignIn", { name: agent.label, computer: computerName })}</p>
        </div>
      ) : null}

      {info && settings ? (
        <>
          <div className={styles.section}>
            <div className={styles.sectionHead}><h3 className={styles.sectionTitle}>{ta("account")}</h3></div>
            {info.features.authMethods.length === 0 ? <p className={styles.empty}>{ta("managedAccount")}</p> : null}
            {info.features.authMethods.map((method) => (
              <div key={method.id} className={styles.row}>
                <div className={styles.rowText}>
                  <span className={styles.rowTitle}>{method.name}</span>
                  <span className={styles.rowDetail}>{method.description ?? ta(method.type === "terminal" ? "terminalSignIn" : "agentSignIn")}</span>
                </div>
                <Button size="sm" variant="secondary" leadingIcon={method.type === "terminal" ? "terminal" : undefined} loading={busy === method.id} disabled={unavailable} onClick={() => signIn(method.id)}>
                  {ta("signIn")}
                </Button>
              </div>
            ))}
            {info.features.logout && agent.auth?.state !== "missing" ? (
              <div className={styles.row}>
                <div className={styles.rowText} />
                <Button size="sm" variant="secondary" loading={busy === "logout"} disabled={unavailable} onClick={() => void signOut()}>{ta("signOut")}</Button>
              </div>
            ) : null}
          </div>

          <div className={styles.section}>
            <div className={styles.sectionHead}>
              <div>
                <h3 className={styles.sectionTitle}>{ta("toolServers")}</h3>
                <p className={styles.sectionHint}>{ta("toolServersDetail")}</p>
              </div>
              <Button size="sm" variant="secondary" leadingIcon="plus" disabled={unavailable || editingServer !== undefined || settings.mcpServers.length >= 32} onClick={() => setEditingServer(settings.mcpServers.length)}>
                {ta("addServer")}
              </Button>
            </div>
            {settings.mcpServers.length === 0 && editingServer === undefined ? <p className={styles.empty}>{ta("noToolServers")}</p> : null}
            {settings.mcpServers.map((server, index) =>
              editingServer === index ? (
                <McpServerForm key={index} server={server} takenNames={settings.mcpServers.filter((_, i) => i !== index).map((entry) => entry.name)} onCancel={() => setEditingServer(undefined)} onDone={(value) => putServer(index, value)} />
              ) : (
                <div key={`${index}:${server.name}`} className={styles.row}>
                  <div className={styles.rowText}>
                    <span className={styles.rowTitle}>{server.name}</span>
                    <span className={styles.rowDetail}>
                      {server.type === "stdio" ? ta("local") : server.type.toUpperCase()} · {"url" in server ? server.url : [server.command, ...server.args].join(" ")}
                    </span>
                  </div>
                  <div className={styles.rowActions}>
                    <IconButton icon="edit" size="icon-sm" label={`${ta("edit")} ${server.name}`} disabled={unavailable} onClick={() => setEditingServer(index)} />
                    <IconButton icon="trash" size="icon-sm" label={`${ta("remove")} ${server.name}`} disabled={unavailable} onClick={() => setSettings((value) => value && { ...value, mcpServers: value.mcpServers.filter((_, i) => i !== index) })} />
                  </div>
                </div>
              ),
            )}
            {editingServer !== undefined && editingServer >= settings.mcpServers.length ? (
              <McpServerForm takenNames={settings.mcpServers.map((entry) => entry.name)} onCancel={() => setEditingServer(undefined)} onDone={(value) => putServer(settings.mcpServers.length, value)} />
            ) : null}
          </div>

          <div className={styles.section}>
            <div className={styles.sectionHead}><h3 className={styles.sectionTitle}>{ta("scope")}</h3></div>
            {info.features.additionalDirectories ? (
              <div className={styles.form}>
                <Field label={ta("extraDirs")} htmlFor={`dirs-${agent.id}`} description={ta("extraDirsHelp")}>
                  <AutoGrowTextarea id={`dirs-${agent.id}`} className={styles.textarea} value={directories} spellCheck={false} disabled={unavailable} onChange={(event) => setDirectories(event.target.value)} />
                </Field>
              </div>
            ) : (
              <p className={styles.empty}>{ta("extraDirsUnsupported")}</p>
            )}
          </div>

          {info.features.providers ? <Providers connection={connection} agent={agent.id} online={online} /> : null}

          <div className={styles.section}>
            <div className={styles.sectionHead}><h3 className={styles.sectionTitle}>{ta("advanced")}</h3></div>
            <div className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.rowTitle}>{ta("acp2")}</span>
                <span className={styles.rowDetail}>{ta("acp2Help")}</span>
              </div>
              <Switch aria-label={ta("acp2")} checked={settings.protocolVersion === 2} disabled={unavailable} onCheckedChange={(on) => setSettings((value) => value && { ...value, protocolVersion: on ? 2 : 1 })} />
            </div>
            <div className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.rowTitle}>{ta("experimental")}</span>
                <span className={styles.rowDetail}>{ta("experimentalHelp")}</span>
              </div>
              <Switch aria-label={ta("experimental")} checked={settings.experimental} disabled={unavailable} onCheckedChange={(experimental) => setSettings((value) => value && { ...value, experimental })} />
            </div>
          </div>
        </>
      ) : null}

      {dirty || saved ? (
        <div className={styles.saveBar} role="status">
          <span className={styles.saveBarText} data-tone={dirty && saveError ? "danger" : undefined}>
            {dirty ? saveError ?? `${ta("unsaved")} · ${ta("reconnectNote")}` : ta("saved")}
          </span>
          {dirty ? (
            <>
              <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={revert}>{ta("discard")}</Button>
              <Button size="sm" variant="primary" loading={busy === "save"} disabled={unavailable} onClick={save}>{ta("save")}</Button>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Providers({ connection, agent, online }: { connection: Connection; agent: string; online: boolean }) {
  const { ta } = useAgentsI18n();
  const [providers, setProviders] = useState<AcpProvider[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const list = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setProviders((await connection.link.call("agents.providers", { agent, operation: "list" })).providers);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.section}>
      <div className={styles.sectionHead}>
        <div>
          <h3 className={styles.sectionTitle}>{ta("providers")}</h3>
          <p className={styles.sectionHint}>{ta("providersDetail")}</p>
        </div>
        <Button size="sm" variant="secondary" loading={busy} disabled={!online || busy} onClick={() => void list()}>{ta("loadProviders")}</Button>
      </div>
      {error ? <p className={styles.notice} data-tone="danger" role="alert">{error}</p> : null}
      {providers && providers.length === 0 ? <p className={styles.empty}>{ta("noProviders")}</p> : null}
      {providers?.map((provider) => (
        <ProviderForm key={provider.providerId} connection={connection} agent={agent} provider={provider} online={online} onChanged={setProviders} />
      ))}
    </div>
  );
}

function ProviderForm({ connection, agent, provider, online, onChanged }: {
  connection: Connection;
  agent: string;
  provider: AcpProvider;
  online: boolean;
  onChanged: (providers: AcpProvider[]) => void;
}) {
  const { ta } = useAgentsI18n();
  const [apiType, setApiType] = useState(provider.current?.apiType ?? provider.supported[0] ?? "");
  const [url, setUrl] = useState(provider.current?.baseUrl ?? "");
  const [headers, setHeaders] = useState("");
  const [busy, setBusy] = useState<"set" | "disable">();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const submit = async (operation: "set" | "disable") => {
    setBusy(operation);
    setError(undefined);
    setSaved(false);
    try {
      const config = {
        providerId: provider.providerId,
        apiType,
        ...(operation === "set" ? { baseUrl: url.trim(), headers: parsePairs(headers, (line) => ta("errorPair", { line })) } : {}),
      };
      onChanged((await connection.link.call("agents.providers", { agent, operation, config })).providers);
      setHeaders(writePairs({}));
      setSaved(true);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(undefined);
    }
  };
  const id = `provider-${agent}-${provider.providerId}`;
  return (
    <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void submit("set"); }}>
      <div className={styles.sectionTitle}>
        {provider.providerId}
        {provider.required ? <span className={styles.itemStatus}> · {ta("required")}</span> : null}
      </div>
      <div className={styles.formRow}>
        <Field label={ta("providerProtocol")}>
          <Select ariaLabel={ta("providerProtocol")} fullWidth value={apiType} onValueChange={setApiType} options={provider.supported.map((value) => ({ value, label: value }))} />
        </Field>
        <Field label={ta("providerUrl")} htmlFor={`${id}-url`}>
          <Input id={`${id}-url`} type="url" value={url} placeholder="https://…" spellCheck={false} onChange={(event) => { setUrl(event.target.value); setSaved(false); }} />
        </Field>
      </div>
      <Field label={ta("providerHeaders")} htmlFor={`${id}-headers`} description={ta("providerHeadersHelp")}>
        <AutoGrowTextarea id={`${id}-headers`} className={styles.textarea} value={headers} spellCheck={false} onChange={(event) => setHeaders(event.target.value)} />
      </Field>
      {error ? <p className={styles.notice} data-tone="danger" role="alert">{error}</p> : saved ? <p className={styles.empty} role="status">{ta("providerSaved")}</p> : null}
      <div className={styles.formActions}>
        {!provider.required ? (
          <Button type="button" size="sm" variant="secondary" loading={busy === "disable"} disabled={!online || Boolean(busy)} onClick={() => void submit("disable")}>{ta("disable")}</Button>
        ) : null}
        <Button type="submit" size="sm" variant="primary" loading={busy === "set"} disabled={!online || Boolean(busy) || !url.trim() || !apiType}>{ta("saveProvider")}</Button>
      </div>
    </form>
  );
}
