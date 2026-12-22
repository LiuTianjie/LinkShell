import { acpAgentSettingsSchema, acpRemoteAgentSchema, type AcpProvider, type AcpRemoteAgent, type MethodResult } from "@linkshell/wire";
import { router, useLocalSearchParams } from "expo-router";
import { Fragment, useCallback, useEffect, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { Button } from "@/components/button";
import { AgentTile } from "@/components/agent-tile";
import { Icon } from "@/components/icon";
import { QuestionCard } from "@/components/question-card";
import { PermissionActions } from "@/components/permission-actions";
import { PermissionContext } from "@/components/permission-context";
import { AcpBanner, AcpChoice, AcpDisclosure, AcpDivider, AcpField, AcpLoading, AcpRow, AcpSection, AcpSheet } from "@/components/acp-settings-ui";
import { AcpServerEditor, parseConfigRecord } from "@/components/acp-server-editor";
import { useActions, useClient, useConnection } from "@/lib/client";
import { openAuthorization } from "@/lib/authorization";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

export function AgentInteractions({ agent }: { agent: string }) {
  const { link } = useConnection();
  const { pick } = useLocale();
  const requests = useClient((state) => state.interactions[agent]);
  const online = useClient((state) => state.status === "online");
  const name = useClient((state) => state.machine?.agents.find((entry) => entry.id === agent)?.label ?? agent);
  const choose = async (requestId: string, optionId: string) => {
    const request = requests?.find((entry) => entry.requestId === requestId);
    if (request) openAuthorization(request, optionId);
    await link.call("agents.respond", { agent, requestId, optionId });
  };
  return <>{requests?.map((request) => request.questions?.length
    ? <QuestionCard key={request.requestId} sessionId={`agent:${agent}`} contained request={{ ...request, ts: 0 }} count={requests.length} agentName={name} disabled={!online} onChoose={choose} onAnswer={async (requestId, answers) => { await link.call("agents.respond", { agent, requestId, answers }); }} />
    : <AcpSection key={request.requestId} title={pick({ zh: "等你确认", en: "Waiting for your approval", ja: "承認待ち" })}><View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}><Icon sf="hand.raised" md="front_hand" size={20} color={colors.waiting} /><Text style={[type.headline, { flex: 1, color: colors.label }]}>{request.title}</Text></View><PermissionContext request={request} /><PermissionActions options={request.options} disabled={!online} onChoose={(optionId) => choose(request.requestId, optionId)} /></AcpSection>)}</>;
}

export function AcpScreen() {
  const params = useLocalSearchParams<{ agent?: string; sessionId?: string; edit?: string }>();
  return params.agent ? <AgentSettings key={`${params.agent}:${params.sessionId ?? ""}`} agent={params.agent} sessionId={params.sessionId} /> : <CustomAgents key={params.edit ?? "new"} edit={params.edit} />;
}

function AgentSettings({ agent, sessionId }: { agent: string; sessionId?: string }) {
  const { link } = useConnection();
  const actions = useActions();
  const current = useClient((state) => state.machine?.agents.find((entry) => entry.id === agent));
  const online = useClient((state) => state.status === "online");
  const { pick, t } = useLocale();
  const label = current?.label ?? agent;
  const [info, setInfo] = useState<MethodResult<"agents.acp">>();
  const [settings, setSettings] = useState(() => acpAgentSettingsSchema.parse({}));
  const [directories, setDirectories] = useState("");
  const [editingServer, setEditingServer] = useState<number>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [providers, setProviders] = useState<AcpProvider[]>();
  const load = useCallback(async () => {
    const next = await link.call("agents.acp", { agent, sessionId }, 60_000);
    setInfo(next); setSettings(next.settings); setDirectories(next.settings.additionalDirectories.join("\n"));
  }, [agent, link, sessionId]);
  useEffect(() => { void load().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason))); }, [load]);
  const nextSettings = { ...settings, additionalDirectories: directories.split("\n").map((path) => path.trim()).filter(Boolean) };
  const dirty = !!info && JSON.stringify(nextSettings) !== JSON.stringify(info.settings);
  const unavailable = !online || !!busy;
  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name); setError(undefined); setSaved(false);
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(undefined); }
  };
  const save = () => void run("save", async () => {
    await link.call("agents.configure", { agent, sessionId, settings: acpAgentSettingsSchema.parse(nextSettings) }, 60_000);
    await load(); await actions.refresh(); setSaved(true);
  });
  const close = () => {
    if (dirty) Alert.alert(pick({ zh: "还有未保存的更改", en: "Unsaved changes", ja: "未保存の変更があります" }), pick({ zh: "保存后，这些设置才会应用到电脑上的 Agent。", en: "These settings reach the Agent on the computer only after you save.", ja: "保存すると、これらの設定がコンピュータ上の Agent に適用されます。" }), [{ text: pick({ zh: "继续编辑", en: "Keep Editing", ja: "編集を続ける" }), style: "cancel" }, { text: pick({ zh: "放弃更改", en: "Discard", ja: "破棄" }), style: "destructive", onPress: () => router.back() }]);
    else router.back();
  };
  if (editingServer !== undefined) return <AcpServerEditor key={editingServer} server={settings.mcpServers[editingServer]} onClose={() => setEditingServer(undefined)} onRemove={settings.mcpServers[editingServer] ? () => {
    setSettings((value) => ({ ...value, mcpServers: value.mcpServers.filter((_, index) => index !== editingServer) })); setEditingServer(undefined);
  } : undefined} onDone={(server) => {
    setSettings((value) => ({ ...value, mcpServers: editingServer === value.mcpServers.length ? [...value.mcpServers, server] : value.mcpServers.map((entry, index) => index === editingServer ? server : entry) }));
    setEditingServer(undefined);
  }} />;
  return <AcpSheet title={sessionId ? pick({ zh: "会话工具", en: "Session Tools", ja: "セッションのツール" }) : pick({ zh: "连接与工具", en: "Connection & Tools", ja: "接続とツール" })} onClose={close} focusMessage={error} actions={info ? [{ key: "save", label: pick({ zh: "保存更改", en: "Save", ja: "保存" }), icon: { sf: "checkmark", md: "check" }, prominent: true, disabled: unavailable || !dirty, onPress: save }] : []}>
    {error ? <AcpBanner message={error} /> : null}
    {!online ? <AcpBanner kind="info" message={pick({ zh: "等待电脑连接，连上后即可修改设置。", en: "Waiting for the computer. You can change settings once it connects.", ja: "コンピュータの接続を待っています。接続後に設定を変更できます。" })} /> : null}
    <AgentInteractions agent={agent} />
    {!info ? error ? <Button title={pick({ zh: "重新读取", en: "Reload", ja: "再読み込み" })} onPress={() => void run("load", load)} disabled={!online || !!busy} busy={busy === "load"} /> : <AcpLoading /> : <>
      <AcpSection><View style={{ flexDirection: "row", gap: 12, alignItems: "center" }}><AgentTile agent={agent} size={44} /><View style={{ flex: 1, gap: 4 }}><Text numberOfLines={2} accessibilityLabel={label} style={[type.headline, { color: colors.label }]}>{label}</Text><Text style={[type.footnote, { color: colors.secondaryLabel }]}>{sessionId ? pick({ zh: "当前会话", en: "This session", ja: "このセッション" }) : current?.auth?.state === "ok" ? t("common.signedIn") : pick({ zh: "连接与工具", en: "Connection & Tools", ja: "接続とツール" })} · ACP {info.features.protocolVersion}</Text></View></View></AcpSection>
      {saved && !dirty ? <AcpBanner kind="success" message={pick({ zh: "设置已保存", en: "Settings saved", ja: "設定を保存しました" })} /> : null}
      {!sessionId ? <AcpSection title={pick({ zh: "账号", en: "Account", ja: "アカウント" })} padded={false}>
        {info.features.authMethods.length ? info.features.authMethods.map((method, index) => <Fragment key={method.id}>{index ? <AcpDivider /> : null}<AcpRow title={method.name} detail={method.description ?? (method.type === "terminal" ? pick({ zh: "在电脑终端中完成登录", en: "Sign in from a terminal on the computer", ja: "コンピュータのターミナルでログイン" }) : pick({ zh: "继续 Agent 提供的登录流程", en: "Continue the Agent's sign-in flow", ja: "Agent のログイン手順に進む" }))} icon={method.type === "terminal" ? { sf: "terminal", md: "terminal" } : { sf: "person.crop.circle", md: "account_circle" }} disabled={unavailable} busy={busy === method.id} onPress={() => void run(method.id, async () => {
          const result = await link.call("agents.authenticate", { agent, methodId: method.id }, 0); await actions.refresh();
          if (result.terminalId) router.push({ pathname: "/terminal/[id]", params: { id: result.terminalId } });
        })} /></Fragment>) : <AcpRow title={pick({ zh: "使用电脑上的登录信息", en: "Uses the computer's sign-in", ja: "コンピュータのログイン情報を使用" })} detail={pick({ zh: "账号由 Agent 管理", en: "The Agent manages the account", ja: "アカウントは Agent が管理" })} icon={{ sf: "person.crop.circle", md: "account_circle" }} />}
        {info.features.logout ? <><AcpDivider /><AcpRow title={pick({ zh: "退出登录", en: "Sign Out", ja: "ログアウト" })} destructive icon={{ sf: "rectangle.portrait.and.arrow.right", md: "logout" }} disabled={unavailable} busy={busy === "logout"} onPress={() => void run("logout", async () => { await link.call("agents.authenticate", { agent, logout: true }); await actions.refresh(); })} /></> : null}
      </AcpSection> : null}
      <AcpSection title={pick({ zh: "工具服务", en: "Tool Servers", ja: "ツールサーバー" })} padded={false} detail={pick({ zh: "让 Agent 访问额外的 MCP 工具和数据。", en: "Give the Agent extra MCP tools and data.", ja: "Agent に追加の MCP ツールとデータを提供します。" })}>
        {settings.mcpServers.map((server, index) => <Fragment key={`${index}:${server.name}`}>{index ? <AcpDivider /> : null}<AcpRow title={server.name} detail={`${server.type === "stdio" ? pick({ zh: "本地", en: "Local", ja: "ローカル" }) : server.type.toUpperCase()} · ${"url" in server ? server.url : server.command}`} icon={{ sf: "server.rack", md: "dns" }} onPress={() => setEditingServer(index)} disabled={unavailable} /></Fragment>)}
        {settings.mcpServers.length ? <AcpDivider /> : <AcpRow title={pick({ zh: "尚未添加工具服务", en: "No tool servers yet", ja: "ツールサーバーはまだありません" })} detail={pick({ zh: "Agent 自带的工具仍然可用", en: "The Agent's built-in tools still work", ja: "Agent の組み込みツールは引き続き使えます" })} icon={{ sf: "square.stack.3d.up", md: "layers" }} />}
        <AcpRow title={pick({ zh: "添加工具服务", en: "Add Tool Server", ja: "ツールサーバーを追加" })} icon={{ sf: "plus.circle", md: "add_circle" }} disabled={unavailable || settings.mcpServers.length >= 32} onPress={() => setEditingServer(settings.mcpServers.length)} />
      </AcpSection>
      <AcpSection title={pick({ zh: "工作范围", en: "Scope", ja: "作業範囲" })}>
        <AcpDisclosure title={pick({ zh: "附加目录", en: "Additional Folders", ja: "追加フォルダ" })} detail={nextSettings.additionalDirectories.length ? pick({ zh: `已添加 ${nextSettings.additionalDirectories.length} 个目录`, en: `${nextSettings.additionalDirectories.length} added`, ja: `${nextSettings.additionalDirectories.length} 件追加済み` }) : pick({ zh: "默认只使用会话的工作目录", en: "By default only the session's working folder", ja: "既定ではセッションの作業フォルダのみ" })}>
          <AcpField label={pick({ zh: "电脑上的目录", en: "Folders on the computer", ja: "コンピュータ上のフォルダ" })} value={directories} onChange={setDirectories} multiline code editable={!unavailable && info.features.additionalDirectories} placeholder="/Users/you/another-project" helper={pick({ zh: "每行一个绝对路径。", en: "One absolute path per line.", ja: "1 行に 1 つの絶対パス。" })} />
          {!info.features.additionalDirectories ? <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "这个 Agent 当前不支持附加目录。", en: "This Agent doesn't support additional folders yet.", ja: "この Agent は追加フォルダに対応していません。" })}</Text> : null}
        </AcpDisclosure>
      </AcpSection>
      {!sessionId && info.features.providers ? <AcpSection title={pick({ zh: "模型供应商", en: "Model Providers", ja: "モデルプロバイダ" })}>
        <AcpDisclosure title={pick({ zh: "管理供应商", en: "Manage Providers", ja: "プロバイダを管理" })} detail={providers ? pick({ zh: `${providers.length} 个可配置的供应商`, en: `${providers.length} configurable provider${providers.length === 1 ? "" : "s"}`, ja: `設定可能なプロバイダ ${providers.length} 件` }) : pick({ zh: "配置模型服务和访问凭证", en: "Set up model services and credentials", ja: "モデルサービスと認証情報を設定" })}>
          {providers ? providers.length ? providers.map((provider) => <ProviderForm key={provider.providerId} agent={agent} provider={provider} changed={setProviders} />) : <Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "Agent 尚未提供供应商配置。", en: "The Agent hasn't provided any provider settings.", ja: "Agent はプロバイダ設定を提供していません。" })}</Text> : <Button title={pick({ zh: "读取供应商", en: "Load Providers", ja: "プロバイダを読み込む" })} busy={busy === "providers"} disabled={unavailable} onPress={() => void run("providers", async () => setProviders((await link.call("agents.providers", { agent, operation: "list" })).providers))} />}
        </AcpDisclosure>
      </AcpSection> : null}
      {!sessionId ? <AcpSection>
        <AcpDisclosure title={pick({ zh: "高级选项", en: "Advanced", ja: "詳細オプション" })} detail={`ACP ${info.features.protocolVersion} · ${settings.experimental ? pick({ zh: "实验扩展已开启", en: "Experimental on", ja: "試験的拡張オン" }) : pick({ zh: "实验扩展已关闭", en: "Experimental off", ja: "試験的拡張オフ" })}`}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}><View style={{ flex: 1, gap: 4 }}><Text style={[type.subhead, { color: colors.label }]}>{pick({ zh: "尝试 ACP 2", en: "Try ACP 2", ja: "ACP 2 を試す" })}</Text><Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "草案协议，需要 Agent 支持。", en: "Draft protocol; the Agent must support it.", ja: "ドラフト版のプロトコルです。Agent の対応が必要です。" })}</Text></View><Switch accessibilityLabel={pick({ zh: "尝试 ACP 2 草案", en: "Try the ACP 2 draft", ja: "ACP 2 ドラフトを試す" })} disabled={unavailable} trackColor={{ true: colors.accent }} value={settings.protocolVersion === 2} onValueChange={(on) => setSettings((value) => ({ ...value, protocolVersion: on ? 2 : 1 }))} /></View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}><View style={{ flex: 1, gap: 4 }}><Text style={[type.subhead, { color: colors.label }]}>{pick({ zh: "实验扩展", en: "Experimental Extensions", ja: "試験的拡張" })}</Text><Text style={[type.footnote, { color: colors.secondaryLabel }]}>{pick({ zh: "子智能体、编辑建议等可选能力。", en: "Optional features such as subagents and edit suggestions.", ja: "サブエージェントや編集提案などのオプション機能。" })}</Text></View><Switch accessibilityLabel={pick({ zh: "实验扩展", en: "Experimental Extensions", ja: "試験的拡張" })} disabled={unavailable} trackColor={{ true: colors.accent }} value={settings.experimental} onValueChange={(experimental) => setSettings((value) => ({ ...value, experimental }))} /></View>
          <Text style={[type.caption, { color: colors.secondaryLabel }]}>{pick({ zh: "保存后会重新连接，请先结束运行中的会话。", en: "Saving reconnects the Agent. End running sessions first.", ja: "保存すると再接続します。実行中のセッションを先に終了してください。" })}</Text>
        </AcpDisclosure>
      </AcpSection> : null}
      {dirty || busy === "save" ? <View style={{ gap: 8 }}><Button title={pick({ zh: "保存更改", en: "Save Changes", ja: "変更を保存" })} variant="primary" size="large" busy={busy === "save"} disabled={unavailable} onPress={save} /><Text style={[type.caption, { color: colors.secondaryLabel, textAlign: "center" }]}>{pick({ zh: "更改尚未应用到电脑", en: "Changes aren't applied to the computer yet", ja: "変更はまだコンピュータに適用されていません" })}</Text></View> : null}
    </>}
  </AcpSheet>;
}

function ProviderForm({ agent, provider, changed }: { agent: string; provider: AcpProvider; changed(value: AcpProvider[]): void }) {
  const { link } = useConnection();
  const online = useClient((state) => state.status === "online");
  const { pick } = useLocale();
  const [apiType, setApiType] = useState(provider.current?.apiType ?? provider.supported[0] ?? "");
  const [url, setUrl] = useState(provider.current?.baseUrl ?? "");
  const [headers, setHeaders] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const submit = async (operation: "set" | "disable") => {
    setBusy(true); setError(undefined); setSaved(false);
    try { changed((await link.call("agents.providers", { agent, operation, config: { providerId: provider.providerId, apiType, baseUrl: operation === "set" ? url.trim() : undefined, headers: operation === "set" ? parseConfigRecord(headers) : undefined } })).providers); setHeaders("{}"); setSaved(true); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  };
  return <View style={{ gap: 14, padding: 14, borderRadius: radius.card, borderCurve: "continuous", backgroundColor: colors.fill }}>
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}><Icon sf="network" md="hub" size={18} color={colors.accent} /><Text style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "600" }]}>{provider.providerId}</Text>{provider.required ? <Text style={[type.caption, { color: colors.secondaryLabel }]}>{pick({ zh: "必需", en: "Required", ja: "必須" })}</Text> : null}</View>
    {error ? <AcpBanner message={error} /> : saved ? <AcpBanner kind="success" message={pick({ zh: "供应商已更新", en: "Provider updated", ja: "プロバイダを更新しました" })} /> : null}
    <AcpChoice label={pick({ zh: "API 协议", en: "API Protocol", ja: "API プロトコル" })} value={apiType} onChange={setApiType} choices={provider.supported.map((value) => ({ value, label: value }))} disabled={busy || !online} />
    <AcpField label={pick({ zh: "API 地址", en: "API URL", ja: "API の URL" })} value={url} onChange={(value) => { setUrl(value); setSaved(false); }} placeholder="https://…" keyboardType="url" code editable={!busy && online} />
    <AcpDisclosure title={pick({ zh: "访问凭证", en: "Credentials", ja: "認証情報" })} detail={pick({ zh: "填写完整请求头；每次保存会替换原值。", en: "Enter the full headers. Each save replaces the old ones.", ja: "ヘッダー全体を入力します。保存のたびに既存の値を置き換えます。" })}><AcpField label={pick({ zh: "请求头（JSON）", en: "Headers (JSON)", ja: "ヘッダー（JSON）" })} value={headers} onChange={setHeaders} secureTextEntry code placeholder="{}" editable={!busy && online} /></AcpDisclosure>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}><Button title={pick({ zh: "保存供应商", en: "Save Provider", ja: "プロバイダを保存" })} busy={busy} disabled={!online || !url.trim() || !apiType} onPress={() => void submit("set")} />{!provider.required ? <Button title={pick({ zh: "停用", en: "Disable", ja: "無効化" })} variant="plain" disabled={busy || !online} onPress={() => void submit("disable")} /> : null}</View>
  </View>;
}

function CustomAgents({ edit }: { edit?: string }) {
  const { link } = useConnection();
  const actions = useActions();
  const online = useClient((state) => state.status === "online");
  const { pick, t } = useLocale();
  const [agents, setAgents] = useState<AcpRemoteAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(!!edit);
  const [id, setId] = useState(edit ?? "");
  const [label, setLabel] = useState("");
  const [transport, setTransport] = useState<AcpRemoteAgent["transport"]>("stdio");
  const [address, setAddress] = useState("");
  const [args, setArgs] = useState("");
  const [headers, setHeaders] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => { void link.call("agents.custom", {}).then(({ agents: list }) => {
    setAgents(list); const current = list.find((agent) => agent.id === edit); if (!current) return;
    setId(current.id); setLabel(current.label); setTransport(current.transport); setAddress(current.transport === "stdio" ? current.command ?? "" : current.url ?? ""); setArgs(current.args.join("\n")); setHeaders(JSON.stringify(current.headerEnv, null, 2));
  }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setLoading(false)); }, [edit, link]);
  const save = async () => {
    setBusy(true); setError(undefined);
    try {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) throw new Error(pick({ zh: "连接标识请使用小写字母开头，可包含数字、短横线或下划线。", en: "The ID must start with a lowercase letter and may contain digits, hyphens or underscores.", ja: "ID は小文字で始め、数字・ハイフン・アンダースコアを使えます。" }));
      if (!label.trim() || !address.trim()) throw new Error(pick({ zh: "请填写显示名称和连接地址或命令。", en: "Enter a display name and an address or command.", ja: "表示名と接続先アドレスまたはコマンドを入力してください。" }));
      if (transport === "http" && !/^https?:\/\//i.test(address.trim())) throw new Error(pick({ zh: "HTTP 连接需要以 https:// 或 http:// 开头的地址。", en: "An HTTP connection needs an address starting with https:// or http://.", ja: "HTTP 接続には https:// または http:// で始まるアドレスが必要です。" }));
      if (transport === "websocket" && !/^wss?:\/\//i.test(address.trim())) throw new Error(pick({ zh: "WebSocket 连接需要以 wss:// 或 ws:// 开头的地址。", en: "A WebSocket connection needs an address starting with wss:// or ws://.", ja: "WebSocket 接続には wss:// または ws:// で始まるアドレスが必要です。" }));
      const existing = agents.find((agent) => agent.id === id);
      if (!edit && existing) throw new Error(pick({ zh: "这个连接标识已经使用，请换一个标识，或返回列表编辑已有连接。", en: "This ID is already in use. Pick another, or go back and edit the existing connection.", ja: "この ID は使用中です。別の ID にするか、一覧に戻って既存の接続を編集してください。" }));
      const agent = acpRemoteAgentSchema.parse({ ...existing, id, label: label.trim(), transport, command: transport === "stdio" ? address.trim() : undefined, url: transport === "stdio" ? undefined : address.trim(), args: args.split("\n").filter(Boolean), headerEnv: parseConfigRecord(headers) });
      await link.call("agents.custom", { save: agent }, 60_000); await actions.refresh(); router.replace({ pathname: "/acp", params: { agent: id } });
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  };
  const showForm = adding || !loading && agents.length === 0;
  return <AcpSheet title={edit ? pick({ zh: "编辑连接", en: "Edit Connection", ja: "接続を編集" }) : showForm ? pick({ zh: "添加 ACP 连接", en: "Add ACP Connection", ja: "ACP 接続を追加" }) : pick({ zh: "ACP 连接", en: "ACP Connections", ja: "ACP 接続" })} focusMessage={error} actions={showForm && !loading ? [{ key: "save", label: pick({ zh: "保存连接", en: "Save", ja: "保存" }), icon: { sf: "checkmark", md: "check" }, prominent: true, disabled: busy || !online, onPress: () => void save() }] : []}>
    {error ? <AcpBanner message={error} /> : null}
    {loading ? <AcpLoading /> : <>
      {!showForm ? <><AcpSection title={pick({ zh: "已配置的连接", en: "Configured Connections", ja: "設定済みの接続" })} padded={false}>{agents.map((agent, index) => <Fragment key={agent.id}>{index ? <AcpDivider /> : null}<AcpRow title={agent.label} detail={`${agent.transport === "stdio" ? pick({ zh: "本地命令", en: "Local command", ja: "ローカルコマンド" }) : agent.transport.toUpperCase()} · ${agent.id}`} icon={{ sf: "point.3.connected.trianglepath.dotted", md: "hub" }} onPress={() => router.push({ pathname: "/acp", params: { edit: agent.id } })} /></Fragment>)}</AcpSection><Button title={pick({ zh: "添加连接", en: "Add Connection", ja: "接続を追加" })} icon={{ sf: "plus", md: "add" }} variant="primary" size="large" disabled={!online} onPress={() => setAdding(true)} /></> : <>
        <AcpSection title={pick({ zh: "连接信息", en: "Connection Info", ja: "接続情報" })} detail={pick({ zh: "连接后，可在电脑页选择这个 Agent。", en: "Once connected, pick this Agent on the computer page.", ja: "接続後、コンピュータのページでこの Agent を選べます。" })}>
          <AcpField label={pick({ zh: "显示名称", en: "Display Name", ja: "表示名" })} value={label} onChange={setLabel} placeholder={pick({ zh: "我的 Agent", en: "My Agent", ja: "マイ Agent" })} editable={!busy && online} />
          <AcpChoice<AcpRemoteAgent["transport"]> label={pick({ zh: "连接方式", en: "Connection", ja: "接続方式" })} value={transport} onChange={setTransport} choices={[{ value: "stdio", label: pick({ zh: "本地命令", en: "Local command", ja: "ローカルコマンド" }) }, { value: "http", label: "HTTP" }, { value: "websocket", label: "WebSocket" }]} disabled={busy || !online} />
          <AcpField label={transport === "stdio" ? pick({ zh: "启动命令", en: "Launch Command", ja: "起動コマンド" }) : pick({ zh: "服务地址", en: "Server Address", ja: "サーバーアドレス" })} value={address} onChange={setAddress} placeholder={transport === "stdio" ? "/path/to/agent" : transport === "http" ? "https://…/acp" : "wss://…/acp"} keyboardType={transport === "stdio" ? "default" : "url"} code editable={!busy && online} />
          <AcpField label={pick({ zh: "连接标识", en: "Connection ID", ja: "接続 ID" })} value={id} onChange={setId} placeholder="my-agent" code editable={!edit && !busy && online} helper={edit ? pick({ zh: "用于关联会话历史，创建后保持不变。", en: "Links session history; it can't change after creation.", ja: "セッション履歴の関連付けに使います。作成後は変更できません。" }) : pick({ zh: "小写字母开头，可包含数字、短横线或下划线。", en: "Starts with a lowercase letter; may contain digits, hyphens or underscores.", ja: "小文字で始め、数字・ハイフン・アンダースコアを使えます。" })} />
        </AcpSection>
        <AcpSection><AcpDisclosure title={pick({ zh: "高级配置", en: "Advanced", ja: "詳細設定" })} detail={transport === "stdio" ? pick({ zh: "启动参数", en: "Launch arguments", ja: "起動引数" }) : pick({ zh: "请求头与电脑环境变量", en: "Headers and computer env vars", ja: "ヘッダーとコンピュータの環境変数" })} initiallyOpen={!!edit && (args.length > 0 || headers !== "{}")}>
          {transport === "stdio" ? <AcpField label={pick({ zh: "启动参数", en: "Launch Arguments", ja: "起動引数" })} value={args} onChange={setArgs} multiline code placeholder="--acp" helper={pick({ zh: "每行一个参数。", en: "One argument per line.", ja: "1 行に 1 つの引数。" })} editable={!busy && online} /> : <AcpField label={pick({ zh: "请求头映射（JSON）", en: "Header Mapping (JSON)", ja: "ヘッダーの対応付け（JSON）" })} value={headers} onChange={setHeaders} multiline code placeholder={'{"Authorization":"ACP_AUTHORIZATION"}'} helper={pick({ zh: "右侧填写电脑上的环境变量名，凭证保留在电脑上。", en: "Put the computer's env var names on the right; credentials stay on the computer.", ja: "右側にコンピュータの環境変数名を入力します。認証情報はコンピュータに残ります。" })} editable={!busy && online} />}
        </AcpDisclosure></AcpSection>
        <Button title={pick({ zh: "保存连接", en: "Save Connection", ja: "接続を保存" })} variant="primary" size="large" busy={busy} disabled={!online || loading} onPress={() => void save()} />
        {edit ? <Button title={pick({ zh: "移除此连接", en: "Remove Connection", ja: "この接続を削除" })} variant="destructive" disabled={busy || !online} onPress={() => Alert.alert(pick({ zh: "移除连接", en: "Remove connection", ja: "接続を削除" }), pick({ zh: "会话历史会保留。", en: "Session history is kept.", ja: "セッション履歴は残ります。" }), [{ text: t("common.cancel"), style: "cancel" }, { text: pick({ zh: "移除", en: "Remove", ja: "削除" }), style: "destructive", onPress: () => { void link.call("agents.custom", { remove: edit }, 60_000).then(async () => { await actions.refresh(); router.back(); }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason))); } }])} /> : agents.length ? <Button title={pick({ zh: "返回连接列表", en: "Back to Connections", ja: "接続一覧に戻る" })} variant="plain" onPress={() => setAdding(false)} /> : null}
      </>}
    </>}
  </AcpSheet>;
}
