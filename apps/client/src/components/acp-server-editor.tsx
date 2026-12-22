import { mcpServerSchema, type AcpMcpServer } from "@linkshell/wire";
import { useState } from "react";
import { useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import { Button } from "./button";
import { AcpBanner, AcpChoice, AcpDisclosure, AcpField, AcpSection, AcpSheet } from "./acp-settings-ui";

export function parseConfigRecord(value: string): Record<string, string> {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error(localText({ zh: "请填写有效的 JSON 对象，例如 {\"名称\":\"值\"}。", en: "Enter a valid JSON object, e.g. {\"name\":\"value\"}.", ja: "有効な JSON オブジェクトを入力してください（例：{\"名前\":\"値\"}）。" })); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some((entry) => typeof entry !== "string")) throw new Error(localText({ zh: "配置中的名称和值都需要是文本。", en: "Every name and value must be text.", ja: "名前と値はすべてテキストにしてください。" }));
  return parsed as Record<string, string>;
}

export function AcpServerEditor({ server, onDone, onClose, onRemove }: { server?: AcpMcpServer; onDone(server: AcpMcpServer): void; onClose(): void; onRemove?(): void }) {
  const [transport, setTransport] = useState<AcpMcpServer["type"]>(server?.type ?? "stdio");
  const [name, setName] = useState(server?.name ?? "");
  const [command, setCommand] = useState(server && "command" in server ? server.command : "");
  const [url, setUrl] = useState(server && "url" in server ? server.url : "");
  const [args, setArgs] = useState(server && "args" in server ? server.args.join("\n") : "");
  const [env, setEnv] = useState(JSON.stringify(server && "env" in server ? server.env : {}, null, 2));
  const [headers, setHeaders] = useState(JSON.stringify(server && "headers" in server ? server.headers : {}, null, 2));
  const [error, setError] = useState<string>();
  const local = transport === "stdio" || transport === "acp";
  const { pick } = useLocale();
  const finish = () => {
    setError(undefined);
    try {
      if (!name.trim()) throw new Error(pick({ zh: "请为工具服务填写名称。", en: "Enter a name for the tool server.", ja: "ツールサーバーの名前を入力してください。" }));
      if (local && !command.trim()) throw new Error(pick({ zh: "请填写电脑上运行的命令。", en: "Enter the command to run on the computer.", ja: "コンピュータで実行するコマンドを入力してください。" }));
      if (!local && !/^https?:\/\//i.test(url.trim())) throw new Error(pick({ zh: "请填写以 https:// 或 http:// 开头的服务地址。", en: "Enter a server URL starting with https:// or http://.", ja: "https:// または http:// で始まるアドレスを入力してください。" }));
      const parsed = mcpServerSchema.safeParse(local
        ? { type: transport, name: name.trim(), command: command.trim(), args: args.split("\n").filter(Boolean), env: parseConfigRecord(env) }
        : { type: transport, name: name.trim(), url: url.trim(), headers: parseConfigRecord(headers) });
      if (!parsed.success) throw new Error(pick({ zh: "请检查服务地址或启动命令的格式。", en: "Check the format of the URL or command.", ja: "アドレスまたは起動コマンドの形式を確認してください。" }));
      onDone(parsed.data);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  return <AcpSheet title={server ? pick({ zh: "编辑工具服务", en: "Edit Tool Server", ja: "ツールサーバーを編集" }) : pick({ zh: "添加工具服务", en: "Add Tool Server", ja: "ツールサーバーを追加" })} onClose={onClose} focusMessage={error} actions={[{ key: "done", label: pick({ zh: "完成", en: "Done", ja: "完了" }), icon: { sf: "checkmark", md: "check" }, prominent: true, onPress: finish }]}>
    {error ? <AcpBanner message={error} /> : null}
    <AcpSection title={pick({ zh: "服务信息", en: "Server", ja: "サーバー情報" })} detail={pick({ zh: "完成后，在连接设置中保存更改。", en: "When done, save your changes in the connection settings.", ja: "完了後、接続設定で変更を保存してください。" })}>
      <AcpField label={pick({ zh: "服务名称", en: "Name", ja: "サーバー名" })} value={name} onChange={setName} placeholder={pick({ zh: "例如：项目文档", en: "e.g. Project docs", ja: "例：プロジェクト資料" })} autoFocus={!server} />
      <AcpChoice<AcpMcpServer["type"]> label={pick({ zh: "连接方式", en: "Connection", ja: "接続方式" })} value={transport} onChange={setTransport} choices={[{ value: "stdio", label: pick({ zh: "本地", en: "Local", ja: "ローカル" }) }, { value: "http", label: "HTTP" }, { value: "sse", label: "SSE" }, { value: "acp", label: "ACP" }]} />
      <AcpField label={local ? pick({ zh: "启动命令", en: "Command", ja: "起動コマンド" }) : pick({ zh: "服务地址", en: "URL", ja: "アドレス" })} value={local ? command : url} onChange={local ? setCommand : setUrl} placeholder={local ? "/path/to/mcp-server" : "https://example.com/mcp"} keyboardType={local ? "default" : "url"} code helper={local ? pick({ zh: "命令在连接的电脑上运行。", en: "Runs on the connected computer.", ja: "接続中のコンピュータで実行されます。" }) : undefined} />
    </AcpSection>
    <AcpSection>
      <AcpDisclosure title={pick({ zh: "高级配置", en: "Advanced", ja: "詳細設定" })} detail={local ? pick({ zh: "启动参数与环境变量", en: "Arguments and environment", ja: "引数と環境変数" }) : pick({ zh: "服务需要的请求头", en: "Headers the server needs", ja: "サーバーに必要なヘッダー" })} initiallyOpen={!!server && (local ? args.length > 0 || env !== "{}" : headers !== "{}")}>
        {local ? <><AcpField label={pick({ zh: "启动参数", en: "Arguments", ja: "起動引数" })} value={args} onChange={setArgs} multiline code placeholder={"--directory\n/path/to/project"} helper={pick({ zh: "每行一个参数，顺序会保留。", en: "One argument per line, in order.", ja: "1 行に 1 つ、順序は保持されます。" })} /><AcpField label={pick({ zh: "环境变量（JSON）", en: "Environment (JSON)", ja: "環境変数（JSON）" })} value={env} onChange={setEnv} multiline code placeholder="{}" /></> : <AcpField label={pick({ zh: "请求头（JSON）", en: "Headers (JSON)", ja: "ヘッダー（JSON）" })} value={headers} onChange={setHeaders} multiline code placeholder="{}" />}
      </AcpDisclosure>
    </AcpSection>
    <Button title={pick({ zh: "完成", en: "Done", ja: "完了" })} variant="primary" size="large" onPress={finish} />
    {onRemove ? <Button title={pick({ zh: "移除工具服务", en: "Remove Tool Server", ja: "ツールサーバーを削除" })} variant="destructive" onPress={onRemove} /> : null}
  </AcpSheet>;
}
