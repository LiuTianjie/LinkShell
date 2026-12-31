import { useId, useState } from "react";
import { acpRemoteAgentSchema, type AcpRemoteAgent } from "@linkshell/wire";
import { AutoGrowTextarea, Button, Field, Input, Select, useDialogs } from "@/primitives";
import type { Connection } from "@/core";
import { useAgentsI18n } from "./agents-i18n";
import { errorText, idFromName, nonEmptyLines, parsePairs, writePairs } from "./forms";
import styles from "./agents.module.css";

type Transport = AcpRemoteAgent["transport"];

/** Adds or edits a custom ACP connection (`agents.custom`). */
export function CustomAgentForm({ connection, existing, takenIds, online, onSaved, onRemoved, onCancel }: {
  connection: Connection;
  existing?: AcpRemoteAgent;
  takenIds: ReadonlySet<string>;
  online: boolean;
  onSaved: (id: string) => void;
  onRemoved: () => void;
  onCancel: () => void;
}) {
  const { ta } = useAgentsI18n();
  const dialogs = useDialogs();
  const id = useId();
  const [label, setLabel] = useState(existing?.label ?? "");
  const [agentId, setAgentId] = useState(existing?.id ?? "");
  const [idTouched, setIdTouched] = useState(Boolean(existing));
  const [transport, setTransport] = useState<Transport>(existing?.transport ?? "stdio");
  const [address, setAddress] = useState(existing?.transport === "stdio" ? existing.command ?? "" : existing?.url ?? "");
  const [args, setArgs] = useState(existing?.args.join("\n") ?? "");
  const [headers, setHeaders] = useState(writePairs(existing?.headerEnv));
  const [busy, setBusy] = useState<"save" | "remove">();
  const [error, setError] = useState<string>();
  const shownId = idTouched ? agentId : idFromName(label);

  const save = async () => {
    setError(undefined);
    let agent: AcpRemoteAgent;
    try {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(shownId)) throw new Error(ta("errorId"));
      if (!label.trim() || !address.trim()) throw new Error(ta("errorRequired"));
      if (transport === "http" && !/^https?:\/\//i.test(address.trim())) throw new Error(ta("errorHttp"));
      if (transport === "websocket" && !/^wss?:\/\//i.test(address.trim())) throw new Error(ta("errorWs"));
      if (!existing && takenIds.has(shownId)) throw new Error(ta("errorTaken"));
      agent = acpRemoteAgentSchema.parse({
        ...existing,
        id: shownId,
        label: label.trim(),
        transport,
        command: transport === "stdio" ? address.trim() : undefined,
        url: transport === "stdio" ? undefined : address.trim(),
        args: transport === "stdio" ? nonEmptyLines(args) : [],
        headerEnv: transport === "stdio" ? {} : parsePairs(headers, (line) => ta("errorPair", { line })),
      });
    } catch (reason) {
      setError(errorText(reason));
      return;
    }
    setBusy("save");
    try {
      await connection.link.call("agents.custom", { save: agent }, 60_000);
      onSaved(agent.id);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async () => {
    if (!existing) return;
    const yes = await dialogs.confirm(ta("removeBody"), { title: ta("removeTitle", { name: existing.label }), confirmLabel: ta("remove"), destructive: true });
    if (!yes) return;
    setBusy("remove");
    setError(undefined);
    try {
      await connection.link.call("agents.custom", { remove: existing.id }, 60_000);
      onRemoved();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className={styles.detail} aria-label={ta(existing ? "editTitle" : "addTitle")}>
      <h2 className={styles.identityName}>{ta(existing ? "editTitle" : "addTitle")}</h2>
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <div className={styles.formRow}>
          <Field label={ta("displayName")} htmlFor={`${id}-label`}>
            <Input id={`${id}-label`} value={label} autoFocus placeholder={ta("displayNamePlaceholder")} onChange={(event) => setLabel(event.target.value)} />
          </Field>
          <Field label={ta("transport")}>
            <Select
              ariaLabel={ta("transport")}
              fullWidth
              value={transport}
              onValueChange={(value) => setTransport(value as Transport)}
              options={[{ value: "stdio", label: ta("local") }, { value: "http", label: "HTTP" }, { value: "websocket", label: "WebSocket" }]}
            />
          </Field>
        </div>
        <Field label={ta(transport === "stdio" ? "launchCommand" : "serverAddress")} htmlFor={`${id}-address`}>
          <Input
            id={`${id}-address`}
            className={styles.code}
            value={address}
            spellCheck={false}
            placeholder={transport === "stdio" ? "/path/to/agent" : transport === "http" ? "https://…/acp" : "wss://…/acp"}
            onChange={(event) => setAddress(event.target.value)}
          />
        </Field>
        {transport === "stdio" ? (
          <Field label={ta("args")} htmlFor={`${id}-args`} description={ta("argsHelp")}>
            <AutoGrowTextarea id={`${id}-args`} className={styles.textarea} value={args} spellCheck={false} placeholder="--acp" onChange={(event) => setArgs(event.target.value)} />
          </Field>
        ) : (
          <Field label={ta("headerEnv")} htmlFor={`${id}-headers`} description={ta("headerEnvHelp")}>
            <AutoGrowTextarea id={`${id}-headers`} className={styles.textarea} value={headers} spellCheck={false} placeholder="Authorization=ACP_AUTHORIZATION" onChange={(event) => setHeaders(event.target.value)} />
          </Field>
        )}
        <Field label={ta("connectionId")} htmlFor={`${id}-id`} description={ta("connectionIdHelp")}>
          <Input
            id={`${id}-id`}
            className={styles.code}
            value={shownId}
            spellCheck={false}
            readOnly={Boolean(existing)}
            placeholder="my-agent"
            onChange={(event) => { setIdTouched(true); setAgentId(event.target.value); }}
          />
        </Field>
        {error ? <p className={styles.notice} data-tone="danger" role="alert">{error}</p> : null}
        <div className={styles.formActions}>
          {existing ? (
            <Button type="button" variant="secondary" loading={busy === "remove"} disabled={!online || Boolean(busy)} onClick={() => void remove()}>
              {ta("removeConnection")}
            </Button>
          ) : null}
          <Button type="button" variant="secondary" onClick={onCancel}>{ta("cancel")}</Button>
          <Button type="submit" variant="primary" loading={busy === "save"} disabled={!online || Boolean(busy)}>{ta("saveConnection")}</Button>
        </div>
      </form>
    </section>
  );
}
