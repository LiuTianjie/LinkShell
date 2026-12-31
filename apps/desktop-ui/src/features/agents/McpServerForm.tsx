import { useId, useState } from "react";
import { mcpServerSchema, type AcpMcpServer } from "@linkshell/wire";
import { AutoGrowTextarea, Button, Field, Input, Select } from "@/primitives";
import { useAgentsI18n } from "./agents-i18n";
import { errorText, nonEmptyLines, parsePairs, writePairs } from "./forms";
import styles from "./agents.module.css";

type Kind = AcpMcpServer["type"];

/** One MCP tool server, added or edited in place; saved with the agent's settings. */
export function McpServerForm({ server, takenNames, onDone, onCancel }: {
  server?: AcpMcpServer;
  takenNames: readonly string[];
  onDone: (server: AcpMcpServer) => void;
  onCancel: () => void;
}) {
  const { ta } = useAgentsI18n();
  const id = useId();
  const [type, setType] = useState<Kind>(server?.type ?? "stdio");
  const [name, setName] = useState(server?.name ?? "");
  const [command, setCommand] = useState(server && "command" in server ? server.command : "");
  const [args, setArgs] = useState(server && "args" in server ? server.args.join("\n") : "");
  const [env, setEnv] = useState(server && "env" in server ? writePairs(server.env) : "");
  const [url, setUrl] = useState(server && "url" in server ? server.url : "");
  const [headers, setHeaders] = useState(server && "headers" in server ? writePairs(server.headers) : "");
  const [error, setError] = useState<string>();
  const remote = type === "http" || type === "sse";

  const submit = () => {
    try {
      if (takenNames.includes(name.trim())) throw new Error(ta("errorNameTaken"));
      const pairs = (text: string) => parsePairs(text, (line) => ta("errorPair", { line }));
      onDone(mcpServerSchema.parse(
        remote
          ? { type, name: name.trim(), url: url.trim(), headers: pairs(headers) }
          : { type, name: name.trim(), command: command.trim(), args: nonEmptyLines(args), env: pairs(env) },
      ));
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  return (
    <form className={styles.form} onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <div className={styles.formRow}>
        <Field label={ta("serverName")} htmlFor={`${id}-name`}>
          <Input id={`${id}-name`} value={name} autoFocus spellCheck={false} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label={ta("serverType")}>
          <Select
            ariaLabel={ta("serverType")}
            fullWidth
            value={type}
            onValueChange={(value) => setType(value as Kind)}
            options={[
              { value: "stdio", label: ta("local") },
              { value: "http", label: "HTTP" },
              { value: "sse", label: "SSE" },
              ...(server?.type === "acp" ? [{ value: "acp", label: "ACP" }] : []),
            ]}
          />
        </Field>
      </div>
      {remote ? (
        <>
          <Field label={ta("url")} htmlFor={`${id}-url`}>
            <Input id={`${id}-url`} type="url" value={url} spellCheck={false} placeholder="https://…" onChange={(event) => setUrl(event.target.value)} />
          </Field>
          <Field label={ta("headers")} htmlFor={`${id}-headers`} description={ta("headersHelp")}>
            <AutoGrowTextarea id={`${id}-headers`} className={styles.textarea} value={headers} spellCheck={false} onChange={(event) => setHeaders(event.target.value)} />
          </Field>
        </>
      ) : (
        <>
          <Field label={ta("command")} htmlFor={`${id}-command`}>
            <Input id={`${id}-command`} className={styles.code} value={command} spellCheck={false} placeholder="/usr/local/bin/mcp-server" onChange={(event) => setCommand(event.target.value)} />
          </Field>
          <div className={styles.formRow}>
            <Field label={ta("args")} htmlFor={`${id}-args`} description={ta("argsHelp")}>
              <AutoGrowTextarea id={`${id}-args`} className={styles.textarea} value={args} spellCheck={false} onChange={(event) => setArgs(event.target.value)} />
            </Field>
            <Field label={ta("env")} htmlFor={`${id}-env`} description={ta("envHelp")}>
              <AutoGrowTextarea id={`${id}-env`} className={styles.textarea} value={env} spellCheck={false} onChange={(event) => setEnv(event.target.value)} />
            </Field>
          </div>
        </>
      )}
      {error ? <p className={styles.notice} data-tone="danger" role="alert">{error}</p> : null}
      <div className={styles.formActions}>
        <Button type="button" variant="secondary" size="sm" onClick={onCancel}>{ta("cancel")}</Button>
        <Button type="submit" variant="primary" size="sm" disabled={!name.trim() || !(remote ? url : command).trim()}>{ta("done")}</Button>
      </div>
    </form>
  );
}
