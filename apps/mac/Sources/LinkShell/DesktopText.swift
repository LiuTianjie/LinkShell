import Foundation

/// The words of the native dashboard (`Desktop`): the window a LinkShell.app without Electron
/// shows, which is the helper a CLI or Homebrew install unpacks to ~/.linkshell/LinkShell.app.
///
/// The code keeps writing the Chinese text, which stays the source and the key: page names,
/// states and messages are compared and stored in Chinese, and are put into the system language
/// only where they are drawn (`tr`). Words shared with the Electron window and the workspace use
/// their terms (apps/desktop/src/main/locale.ts, apps/desktop-ui/src/features/system/system-i18n.ts).
/// Text from the CLI or host that is not listed here is shown as it came.
enum DesktopText {
  /// Read once: the window keeps one language for its life.
  static let language = NativeLanguage.preferred()

  static func tr(_ zh: String, _ language: NativeLanguage = language) -> String {
    guard language != .zh, let phrase = phrases[zh] else { return zh }
    return language == .ja ? phrase.ja : phrase.en
  }

  /// Units English writes no word for (a count of devices is just the number there).
  static let unitsWithoutEnglish: Set<String> = ["台"]

  static let phrases: [String: (en: String, ja: String)] = [
    // Pages and modes (the page keys stay Chinese; only their titles change)
    "总览": ("Overview", "概要"),
    "设备": ("Devices", "デバイス"),
    "访问密码": ("Access Password", "アクセスパスワード"),
    "用量统计": ("Usage", "使用量"),
    "日志": ("Logs", "ログ"),
    "更新": ("Updates", "アップデート"),
    "设置": ("General", "一般"),
    "工作台": ("Workspace", "ワークスペース"),
    "本机管理": ("Settings", "設定"),
    // The app's own menus
    "打开 LinkShell": ("Open LinkShell", "LinkShell を開く"),
    "关闭窗口": ("Close Window", "ウインドウを閉じる"),
    "退出 LinkShell": ("Quit LinkShell", "LinkShell を終了"),
    "退出桌面窗口（保持后台服务运行）": ("Quit Desktop Window (Keep Service Running)", "デスクトップを終了（バックグラウンドサービスを維持）"),
    "停止后台服务并退出": ("Stop Background Service and Quit", "バックグラウンドサービスを停止して終了"),
    "编辑": ("Edit", "編集"),
    "剪切": ("Cut", "カット"),
    "复制": ("Copy", "コピー"),
    "粘贴": ("Paste", "ペースト"),
    "全选": ("Select All", "すべてを選択"),
    "窗口": ("Window", "ウインドウ"),
    "最小化": ("Minimize", "しまう"),
    "缩放": ("Zoom", "拡大／縮小"),
    "进入全屏": ("Enter Full Screen", "フルスクリーンにする"),
    "未能退出 LinkShell": ("Could not quit LinkShell", "LinkShell を終了できませんでした"),
    "仍然退出": ("Quit Anyway", "終了する"),
    "仍然重新连接": ("Reconnect Anyway", "再接続する"),
    "返回工作台": ("Back to Workspace", "ワークスペースに戻る"),
    "部分草稿或设置尚未确认保存": ("Some drafts or settings may not be saved yet", "一部の下書きや設定がまだ保存されていない可能性があります"),
    "保存请求失败或等待超时。你可以返回工作台重试；继续可能丢失最近的修改。": ("Saving failed or timed out. Go back to retry; continuing may lose your latest changes.", "保存に失敗したか、タイムアウトしました。戻って再試行できます。続行すると最近の変更が失われる場合があります。"),
    "选择": ("Choose", "選択"),
    "好": ("OK", "OK"),
    "继续": ("Continue", "続ける"),
    "取消": ("Cancel", "キャンセル"),
    "保存": ("Save", "保存"),
    "文件未能保存": ("The file was not saved", "ファイルを保存できませんでした"),
    "已隐藏": ("hidden", "非表示"),
    "开": ("On", "オン"),
    "关": ("Off", "オフ"),
    // Service and gateway states
    "状态未知": ("Status unknown", "状態不明"),
    "运行中": ("Running", "実行中"),
    "已停止": ("Stopped", "停止"),
    "无法连接": ("Unreachable", "接続不可"),
    "正在连接": ("Connecting", "接続中"),
    "未知": ("Unknown", "不明"),
    "已连接": ("Connected", "接続済み"),
    "连接中": ("Connecting", "接続中"),
    "已断开": ("Disconnected", "切断"),
    "未启用": ("Off", "オフ"),
    "未登录": ("Not signed in", "未ログイン"),
    "在线": ("Online", "オンライン"),
    "离线": ("Offline", "オフライン"),
    "等待确认": ("Waiting", "確認待ち"),
    // Top bar and workspace frame
    "搜索会话、项目和命令": ("Search sessions, projects and commands", "セッション、プロジェクト、コマンドを検索"),
    "搜索与命令 · ⌘K": ("Command Center · ⌘K", "コマンドセンター · ⌘K"),
    "搜索与命令": ("Command Center", "コマンドセンター"),
    "切换 LinkShell 入口": ("Switch LinkShell view", "LinkShell の表示を切り替え"),
    "当前入口": ("Current view", "現在の表示"),
    "切换入口": ("Switch view", "表示を切り替え"),
    "回到工作台处理": ("Handle in the workspace", "ワークスペースで対応"),
    "有新版本": ("Update Available", "アップデートがあります"),
    "这台 Mac 的服务与网关": ("This Mac’s service and gateway", "この Mac のサービスとゲートウェイ"),
    "工作台暂时无法连接": ("The workspace can’t connect right now", "ワークスペースに接続できません"),
    "重新连接": ("Reconnect", "再接続"),
    "正在打开工作台": ("Opening the workspace", "ワークスペースを開いています"),
    "连接电脑，继续对话与远程桌面": ("Connect computers and continue conversations and remote screens", "コンピュータに接続し、会話とリモート画面を続けます"),
    "此安装缺少工作台资源。请安装完整的 LinkShell 桌面版，或重新构建 App。": ("This installation is missing the workspace files. Install the full LinkShell desktop app or rebuild the app.", "このインストールにはワークスペースのファイルがありません。LinkShell デスクトップ版を完全にインストールするか、アプリを再ビルドしてください。"),
    "工作台服务已退出，请重新连接。": ("The workspace service quit. Reconnect.", "ワークスペースのサービスが終了しました。再接続してください。"),
    "工作台启动超时。请确认配套 CLI 可用后重试。": ("The workspace took too long to start. Make sure the matching CLI works, then try again.", "ワークスペースの起動がタイムアウトしました。対応する CLI が使えることを確認してから、もう一度お試しください。"),
    "工作台启动响应过长，请更新配套 CLI 后重试。": ("The workspace’s startup reply was too long. Update the matching CLI and try again.", "ワークスペースの起動応答が長すぎます。対応する CLI を更新してからもう一度お試しください。"),
    "工作台返回了无效的本地地址，请更新配套 CLI 后重试。": ("The workspace returned an invalid local address. Update the matching CLI and try again.", "ワークスペースが無効なローカルアドレスを返しました。対応する CLI を更新してからもう一度お試しください。"),
    "工作台页面意外退出。请重新连接以恢复电脑与会话。": ("The workspace page quit unexpectedly. Reconnect to restore your computers and sessions.", "ワークスペースのページが予期せず終了しました。再接続してコンピュータとセッションを復元してください。"),
    // Status item popover
    "本机服务运行中": ("Local service running", "ローカルサービス実行中"),
    "网关": ("Gateway", "ゲートウェイ"),
    "会话": ("Sessions", "セッション"),
    "打开工作台": ("Open Workspace", "ワークスペースを開く"),
    "有新版本…": ("Update Available…", "アップデートがあります…"),
    "检查更新…": ("Check for Updates…", "アップデートを確認…"),
    "设置…": ("Settings…", "設定…"),
    // Sidebar, page header, status line
    "这台 Mac": ("This Mac", "この Mac"),
    "设计预览 · 示例数据": ("Design preview · sample data", "デザインプレビュー · サンプルデータ"),
    "刷新状态": ("Refresh Status", "状態を更新"),
    "启动服务": ("Start Service", "サービスを開始"),
    "重启服务…": ("Restart Service…", "サービスを再起動…"),
    "停止服务…": ("Stop Service…", "サービスを停止…"),
    "本机服务": ("Local Host Service", "ローカルサービス"),
    "服务操作": ("Local host actions", "ローカルサービスの操作"),
    "重试": ("Retry", "再試行"),
    "有新版本 · 查看": ("Update available · View", "アップデートあり · 表示"),
    "检查更新": ("Check for Updates", "アップデートを確認"),
    "扫描二维码配对手机，或管理已配对的设备": ("Scan the QR code to pair a phone, or manage paired devices", "QR コードでスマートフォンをペアリングするか、ペアリング済みのデバイスを管理します"),
    "其他设备打开这台电脑前，要先输入这台电脑的密码": ("Other devices must enter this computer’s password before opening it", "ほかのデバイスはこのコンピュータを開く前にパスワードの入力が必要です"),
    "这台电脑的 Token 用量与模型分布": ("Token usage and model breakdown on this computer", "このコンピュータのトークン使用量とモデル別内訳"),
    "Host 最近 64 KB 日志 · 每 5 秒刷新": ("Last 64 KB of the host log · Refreshes every 5 s", "Host ログの直近 64 KB · 5 秒ごとに更新"),
    "检查版本与管理现有安装": ("Check versions and manage this installation", "バージョンを確認し、現在のインストールを管理します"),
    "本机权限、启动项与应用偏好": ("Permissions, startup and app preferences", "権限、起動項目、アプリの環境設定"),
    "LinkShell 后台服务正在运行，随时可从手机或工作台连接": ("The LinkShell background service is running. Connect any time from your phone or the workspace.", "LinkShell のバックグラウンドサービスが実行中です。スマートフォンやワークスペースからいつでも接続できます"),
    // Overview
    "启动后台服务后，即可从手机连接这台 Mac。": ("Start the background service to connect to this Mac from your phone.", "バックグラウンドサービスを開始すると、スマートフォンからこの Mac に接続できます。"),
    "当前服务由另一套 CLI 启动": ("The service was started by another CLI installation", "サービスは別の CLI から起動されています"),
    "切换到 App 内置服务…": ("Switch to Built-in Host…", "内蔵サービスに切り替え…"),
    "这台 Mac 的状态": ("This Mac’s Status", "この Mac の状態"),
    "手机和工作台随时可以连接": ("Ready for your phone and the workspace", "スマートフォンとワークスペースからいつでも接続できます"),
    "启动后，即可从手机连接这台 Mac": ("Start it to connect to this Mac from your phone", "開始すると、スマートフォンからこの Mac に接続できます"),
    "启动": ("Start", "開始"),
    "不在同一网络也能连上": ("Reachable from other networks", "別のネットワークからも接続できます"),
    "只能在同一网络内连接": ("Reachable on the same network only", "同じネットワーク内からのみ接続できます"),
    "屏幕与控制": ("Screen & Input", "画面と操作"),
    "检查中": ("Checking", "確認中"),
    "已就绪": ("Ready", "準備完了"),
    "需要授权": ("Needs Permission", "許可が必要"),
    "可以从手机查看和操作屏幕": ("Your phone can view and control the screen", "スマートフォンから画面を表示・操作できます"),
    "需要录屏与辅助功能两项权限": ("Needs Screen Recording and Accessibility", "画面収録とアクセシビリティの権限が必要です"),
    "授权": ("Grant", "許可"),
    "已配对设备": ("Paired Devices", "ペアリング済みデバイス"),
    "扫码配对手机，或用同一账号登录": ("Pair a phone by QR code, or sign in to the same account", "QR コードでスマートフォンをペアリングするか、同じアカウントでログインします"),
    "台": ("", "台"),
    "管理设备": ("Manage Devices", "デバイスを管理"),
    "最近活动": ("Recent Activity", "最近のアクティビティ"),
    "尚无活动": ("No activity yet", "アクティビティはまだありません"),
    "连接服务后，状态变化会显示在这里。": ("Once the service is connected, status changes appear here.", "サービスに接続すると、状態の変化がここに表示されます。"),
    // Activity entries
    "手机已连接": ("Phone connected", "スマートフォンが接続しました"),
    "本机服务已连接": ("Local service connected", "ローカルサービスに接続しました"),
    "本机服务：已停止": ("Local service stopped", "ローカルサービスが停止しました"),
    "本机服务：无法连接": ("Local service unreachable", "ローカルサービスに接続できません"),
    "桌面启动：后台服务已就绪": ("Desktop started: service ready", "デスクトップ起動：サービスの準備ができました"),
    "桌面启动：后台服务需要检查": ("Desktop started: service needs attention", "デスクトップ起動：サービスの確認が必要です"),
    "网关连接状态已变化": ("Gateway connection changed", "ゲートウェイの接続状態が変わりました"),
    "已启动本机服务": ("Started the local service", "ローカルサービスを開始しました"),
    "已停止本机服务": ("Stopped the local service", "ローカルサービスを停止しました"),
    "已重启本机服务": ("Restarted the local service", "ローカルサービスを再起動しました"),
    "CLI 更新完成": ("CLI updated", "CLI を更新しました"),
    "账号已登录": ("Signed in", "ログインしました"),
    "访问密码已移除": ("Access password removed", "アクセスパスワードを削除しました"),
    "访问密码已设置": ("Access password set", "アクセスパスワードを設定しました"),
    "已安装虚拟麦克风驱动": ("Installed the virtual microphone driver", "仮想マイクドライバをインストールしました"),
    "已卸载虚拟麦克风驱动": ("Uninstalled the virtual microphone driver", "仮想マイクドライバをアンインストールしました"),
    // Devices and pairing
    "暂无已配对设备": ("No paired devices yet", "ペアリング済みのデバイスはありません"),
    "在手机中打开「电脑 → 添加电脑」，扫描上方生成的二维码。": ("On your phone, open Computers → Add Computer and scan the QR code above.", "スマートフォンで「コンピュータ → コンピュータを追加」を開き、上の QR コードを読み取ります。"),
    "连接你的手机": ("Connect Your Phone", "スマートフォンを接続"),
    "扫描二维码或输入配对码，添加这台 Mac": ("Scan the QR code or enter the pairing code to add this Mac", "QR コードを読み取るかペアリングコードを入力して、この Mac を追加します"),
    "配对新设备": ("Pair New Device", "新しいデバイスをペアリング"),
    "重新生成": ("Regenerate", "再生成"),
    "正在生成安全配对码…": ("Creating a secure pairing code…", "安全なペアリングコードを作成しています…"),
    "设备已配对": ("Device paired", "デバイスをペアリングしました"),
    "设备配对二维码": ("Device pairing QR code", "デバイスのペアリング用 QR コード"),
    "在 LinkShell 手机端扫描": ("Scan with LinkShell on your phone", "スマートフォンの LinkShell で読み取ります"),
    "配对码已过期": ("Pairing code expired", "ペアリングコードの有効期限が切れました"),
    "也可以输入配对码": ("Or enter the pairing code", "またはペアリングコードを入力"),
    "点击「重新生成」继续添加设备。": ("Select Regenerate to add another device.", "「再生成」を押すと、続けてデバイスを追加できます。"),
    "同账号登录可自动发现；设备配对独立于账号。免登录配对需连接自建网关，官方网关需要 iTool 会员。": ("Devices on the same account find this Mac automatically; pairing works without an account. Pairing without signing in needs a self-hosted gateway; the official gateway requires iTool Pro.", "同じアカウントのデバイスは自動的に見つかります。ペアリングはアカウントとは別です。ログインなしのペアリングには自前のゲートウェイが必要で、公式ゲートウェイには iTool メンバーシップが必要です。"),
    "设计预览 · 示例二维码，不可用于配对": ("Design preview · sample QR code, can’t be used for pairing", "デザインプレビュー · サンプルの QR コードのため、ペアリングには使えません"),
    // Access password
    "这台电脑的密码": ("This Computer’s Password", "このコンピュータのパスワード"),
    "已开启": ("Enabled", "有効"),
    "未设置": ("Off", "未設定"),
    "其他设备（手机、其他电脑）打开这台 Mac 前要先输入密码。这台 Mac 自己不用输。": ("Other devices (phones, other computers) must enter the password before opening this Mac. This Mac itself never asks.", "ほかのデバイス（スマートフォン、ほかのコンピュータ）はこの Mac を開く前にパスワードの入力が必要です。この Mac 自身では入力は不要です。"),
    "设置后，同一账号或已配对的其他设备打开这台 Mac 前要先输入密码。随时可以修改或移除。": ("Once set, other devices on the same account or paired with this Mac must enter it before opening this Mac. Change or remove it any time.", "設定すると、同じアカウントやペアリング済みのほかのデバイスはこの Mac を開く前にパスワードの入力が必要になります。いつでも変更・削除できます。"),
    "修改": ("Change", "変更"),
    "设置密码": ("Set Password", "パスワードを設定"),
    "移除": ("Remove", "削除"),
    "新密码（至少 4 位）": ("New password (at least 4 characters)", "新しいパスワード（4 文字以上）"),
    "密码（至少 4 位）": ("Password (at least 4 characters)", "パスワード（4 文字以上）"),
    "新密码": ("New password", "新しいパスワード"),
    "再输一次": ("Enter it again", "もう一度入力"),
    "再输一次密码": ("Enter the password again", "パスワードをもう一度入力"),
    "两次输入不一致": ("Passwords do not match", "パスワードが一致しません"),
    "正在保存…": ("Saving…", "保存しています…"),
    "怎么生效": ("How It Works", "動作のしくみ"),
    "其他设备": ("Other devices", "ほかのデバイス"),
    "手机、网页和其他电脑上，这台电脑会带一把锁": ("On phones, the web and other computers, this computer shows a lock", "スマートフォン、ウェブ、ほかのコンピュータでは、このコンピュータに鍵が表示されます"),
    "打开时": ("When opening", "開くとき"),
    "先输入密码；输错 5 次要等 5 分钟": ("Enter the password first; 5 wrong tries lock it for 5 minutes", "先にパスワードを入力します。5 回間違えると 5 分間待つ必要があります"),
    "记住多久": ("Remembered for", "記憶する期間"),
    "同一台设备解锁后 7 天内不用再输": ("7 days on the same device after unlocking", "ロック解除後、同じデバイスでは 7 日間入力不要です"),
    "修改或移除": ("Change or remove", "変更・削除"),
    "已连接的设备会断开，按新设置重新连接": ("Connected devices disconnect and reconnect with the new setting", "接続中のデバイスは切断され、新しい設定で再接続します"),
    "本机的工作台和命令行不需要密码": ("This Mac’s workspace and command line never ask for it", "この Mac のワークスペースとコマンドラインではパスワードは不要です"),
    "每台电脑各自设置自己的密码，互不影响；没设密码的电脑照常使用。命令行也可以设置：linkshell password set": ("Each computer has its own password, independent of the others; a computer without one works as before. You can also set it from the command line: linkshell password set", "パスワードはコンピュータごとに個別に設定され、互いに影響しません。パスワードのないコンピュータはそのまま使えます。コマンドラインでも設定できます：linkshell password set"),
    "移除访问密码？": ("Remove access password?", "アクセスパスワードを削除しますか？"),
    "其他设备将可以直接打开这台 Mac，不再需要输入密码。": ("Other devices will open this Mac directly without a password.", "ほかのデバイスはパスワードなしでこの Mac を開けるようになります。"),
    "密码需要 4 到 128 位。": ("The password must be 4 to 128 characters.", "パスワードは 4〜128 文字で入力してください。"),
    "已移除访问密码。": ("Access password removed.", "アクセスパスワードを削除しました。"),
    "已设置访问密码。其他设备下次打开这台电脑时需要输入。": ("Access password set. Other devices will ask for it next time they open this computer.", "アクセスパスワードを設定しました。ほかのデバイスは次にこのコンピュータを開くときに入力が必要です。"),
    // Logs
    "刷新日志": ("Refresh Log", "ログを更新"),
    "在 Finder 中显示": ("Reveal in Finder", "Finder で表示"),
    "设计预览不读取本机日志。": ("The design preview does not read this Mac’s log.", "デザインプレビューではこの Mac のログを読み込みません。"),
    "暂无日志。启动服务后，这里会显示 Host 日志。": ("No log yet. Start the service to see the host log here.", "ログはまだありません。サービスを開始すると、ここに Host のログが表示されます。"),
    // Updates
    "版本": ("Versions", "バージョン"),
    "安装来源": ("Install Source", "インストール方法"),
    "独立 App · 内置运行环境": ("Standalone App · Bundled Runtime", "スタンドアロン版 · ランタイム内蔵"),
    "CLI 版本": ("CLI Version", "CLI のバージョン"),
    "运行中的 Host": ("Running Host", "実行中の Host"),
    "未连接": ("Not connected", "未接続"),
    "Mac 界面版本": ("Mac App Version", "Mac アプリのバージョン"),
    "开发版": ("Dev Build", "開発ビルド"),
    "更新通道": ("Update Channel", "アップデートチャンネル"),
    "稳定版": ("Stable", "安定版"),
    "测试版": ("Beta", "ベータ版"),
    "稳定版 · latest": ("Stable · latest", "安定版 · latest"),
    "自动检查更新": ("Check for Updates Automatically", "アップデートを自動的に確認"),
    "App、内置 CLI、Host 与运行时作为整体更新。下载期间服务保持连接；仅在确认安装并重启时短暂重启服务，完成后自动恢复。": ("The app, bundled CLI, Host and runtime update together. The service stays connected while downloading; it restarts briefly only when you install and restart, then comes back on its own.", "アプリ、内蔵 CLI、Host、ランタイムはまとめて更新されます。ダウンロード中もサービスは接続したままで、インストールして再起動するときだけ一時的に再起動し、完了後に自動で復帰します。"),
    "此安装通过 npm 或 Homebrew 更新。安装时可能重启后台服务，请先完成正在执行的任务。": ("This installation updates through npm or Homebrew. Installing may restart the background service, so finish running tasks first.", "このインストールは npm または Homebrew で更新します。インストール時にバックグラウンドサービスが再起動する場合があるため、実行中の作業を先に終えてください。"),
    "正在检查…": ("Checking…", "確認しています…"),
    "更新并重启": ("Update & Restart", "アップデートして再起動"),
    "安装更新…": ("Install Update…", "アップデートをインストール…"),
    "安装更新？": ("Install the update?", "アップデートをインストールしますか？"),
    "尚未检查更新": ("Not checked yet", "まだ確認していません"),
    "通道已切换，检查更新后生效": ("Channel changed. It applies on the next check.", "チャンネルを切り替えました。次の確認から有効になります"),
    "当前已是最新稳定版": ("You’re on the latest stable version", "最新の安定版です"),
    "正在更新 CLI 和 Host…": ("Updating the CLI and Host…", "CLI と Host を更新しています…"),
    "更新完成。重新打开 LinkShell 可加载新版界面。": ("Update complete. Reopen LinkShell to load the new interface.", "更新が完了しました。LinkShell を開き直すと新しい画面が読み込まれます。"),
    "更新未完成，请在终端运行 linkshell upgrade 查看详情。": ("The update didn’t finish. Run linkshell upgrade in Terminal for details.", "更新が完了しませんでした。ターミナルで linkshell upgrade を実行して詳細を確認してください。"),
    "正在准备更新…": ("Preparing update…", "アップデートを準備しています…"),
    "此版本需要在浏览器中手动下载安装": ("This version requires manual download in your browser.", "このバージョンはブラウザで手動でダウンロードしてインストールする必要があります"),
    "当前已是此通道的最新版本": ("You’re on the latest version for this channel", "このチャンネルの最新バージョンです"),
    "下载完成，正在准备安装并重启…": ("Downloaded. Preparing to install and restart…", "ダウンロードが完了しました。インストールと再起動を準備しています…"),
    "正在安装，LinkShell 将重新打开…": ("Installing. LinkShell will reopen…", "インストール中です。LinkShell は再度開きます…"),
    "正在检查 App 更新…": ("Checking for app updates…", "アップデートを確認しています…"),
    "正在确认后台服务停止…": ("Making sure the background service has stopped…", "バックグラウンドサービスの停止を確認しています…"),
    // Account and membership
    "LinkShell 账号": ("LinkShell Account", "LinkShell アカウント"),
    "登录后，在手机上使用同一账号连接这台 Mac。": ("Sign in, then use the same account on your phone to connect to this Mac.", "ログインすると、スマートフォンで同じアカウントを使ってこの Mac に接続できます。"),
    "取消登录": ("Cancel Sign-In", "ログインをキャンセル"),
    "退出登录…": ("Sign Out…", "ログアウト…"),
    "登录 / 注册": ("Sign In / Sign Up", "ログイン / 登録"),
    "连接官方网关…": ("Connect to Official Gateway…", "公式ゲートウェイに接続…"),
    "连接官方网关？": ("Connect to the official gateway?", "公式ゲートウェイに接続しますか？"),
    "将切换到官方网关，手机登录同一账号即可发现这台 Mac。官方网关需要 iTool 会员，现有远程连接可能断开。": ("This switches to the official gateway; a phone signed in to the same account then finds this Mac. The official gateway requires iTool Pro, and current remote connections may drop.", "公式ゲートウェイに切り替えます。同じアカウントでログインしたスマートフォンからこの Mac が見つかるようになります。公式ゲートウェイには iTool メンバーシップが必要で、現在のリモート接続は切断される場合があります。"),
    "退出当前账号？": ("Sign out of this account?", "このアカウントからログアウトしますか？"),
    "当前电脑将退出账号，账号关联的远程连接可能断开。本机会话和配对记录会保留。": ("This computer will sign out; remote connections through the account may drop. Local sessions and pairings are kept.", "このコンピュータはアカウントからログアウトし、アカウント経由のリモート接続は切断される場合があります。ローカルセッションとペアリングは保持されます。"),
    "官方网关需要 iTool 会员；自建网关仍可通过配对使用。": ("The official gateway requires iTool Pro; a self-hosted gateway still works through pairing.", "公式ゲートウェイには iTool メンバーシップが必要です。自前のゲートウェイならペアリングで利用できます。"),
    "LinkShell 会员": ("LinkShell Membership", "LinkShell メンバーシップ"),
    "普通账户": ("Standard Account", "スタンダードアカウント"),
    "正在查询会员状态…": ("Checking membership…", "メンバーシップを確認中…"),
    "会员状态暂不可用": ("Membership status unavailable", "メンバーシップの状態を取得できません"),
    "刷新会员状态": ("Refresh membership", "メンバーシップを更新"),
    "LinkShell 已开通": ("LinkShell is active", "LinkShell は利用可能です"),
    "查看全产品年包": ("View annual bundle", "全製品の年額セットを見る"),
    "开通 iTool 会员": ("Get iTool Pro", "iTool メンバーシップに登録"),
    "LinkShell 可按月或按年单独购买，也可选择全产品年包；前往 iTool 官网查看价格。": ("Buy LinkShell monthly or annually, or choose the annual all-products bundle. View prices on iTool.", "LinkShell の月額・年額プラン、または全製品の年額セットを選べます。料金は iTool で確認できます。"),
    "请在浏览器中完成登录，完成后会自动返回账号状态。": ("Finish signing in in your browser; the account status updates when you’re done.", "ブラウザでログインを完了してください。完了するとアカウントの状態が自動で更新されます。"),
    "登录成功。手机登录同一账号后，可通过官方网关连接这台 Mac（需要 iTool 会员）。": ("Signed in. Sign in with the same account on your phone to reach this Mac through the official gateway (iTool Pro required).", "ログインしました。スマートフォンで同じアカウントにログインすると、公式ゲートウェイ経由でこの Mac に接続できます（iTool メンバーシップが必要）。"),
    "已取消登录": ("Sign-in canceled", "ログインをキャンセルしました"),
    "正在处理…": ("Working…", "処理しています…"),
    "已退出当前电脑的账号。": ("Signed out on this computer.", "このコンピュータのアカウントからログアウトしました。"),
    "已应用官方网关设置，请查看连接状态。": ("The official gateway is set. Check the connection status.", "公式ゲートウェイの設定を適用しました。接続状態を確認してください。"),
    // Service confirmation
    "停止本机服务？": ("Stop local host service?", "ローカルサービスを停止しますか？"),
    "重启本机服务？": ("Restart local host service?", "ローカルサービスを再起動しますか？"),
    "正在执行的代理任务、终端与远程连接可能中断。会话记录和配对信息会保留。": ("Running agent turns, terminals, and remote connections may be interrupted. Session history and pairings are kept.", "実行中のエージェント、ターミナル、リモート接続が中断される場合があります。セッション履歴とペアリングは保持されます。"),
    // General page
    "外观与启动": ("Appearance & Startup", "表示と起動"),
    "外观": ("Theme", "外観モード"),
    "跟随系统": ("System", "システム"),
    "浅色": ("Light", "ライト"),
    "深色": ("Dark", "ダーク"),
    "登录 Mac 时自动启动": ("Launch at Login", "ログイン時に起動"),
    "登录 Mac 后自动打开 LinkShell。每次打开桌面版都会启动后台服务并连接已配置的网关，无需再点“启动服务”。": ("Opens LinkShell when you log in to the Mac. Each time the desktop app opens, it starts the background service and connects to the configured gateway, with no need to select Start Service.", "Mac へのログイン時に LinkShell を開きます。デスクトップ版を開くたびにバックグラウンドサービスを起動し、設定済みのゲートウェイに接続するため、「サービスを開始」を押す必要はありません。"),
    "等待系统允许，请在“登录项”中启用 LinkShell。": ("Waiting for system approval. Enable LinkShell in Login Items.", "システムの許可を待っています。「ログイン項目」で LinkShell を有効にしてください。"),
    "打开系统登录项设置": ("Open Login Items", "ログイン項目を開く"),
    "让手机查看和控制这台 Mac": ("Let Your Phone View and Control This Mac", "スマートフォンからこの Mac を表示・操作"),
    "屏幕录制": ("Screen Recording", "画面収録"),
    "辅助功能": ("Accessibility", "アクセシビリティ"),
    "已授权": ("Granted", "許可済み"),
    "未授权": ("Not Granted", "未許可"),
    "虚拟麦克风": ("Virtual Microphone", "仮想マイク"),
    "已安装": ("Installed", "インストール済み"),
    "未安装": ("Not Installed", "未インストール"),
    "处理中…": ("Working…", "処理しています…"),
    "卸载": ("Uninstall", "アンインストール"),
    "请在弹窗确认…": ("Approve prompt…", "認証ダイアログで許可してください…"),
    "一键安装": ("Install Driver", "インストール"),
    "虚拟麦克风驱动已安装就绪，手机通话时可直通到 LinkShell Microphone。": ("LinkShell Microphone driver installed — your phone’s mic now passes through during calls.", "仮想マイクドライバをインストールしました。通話中はスマートフォンのマイクが LinkShell Microphone に直接届きます。"),
    "已卸载虚拟麦克风驱动。": ("Virtual microphone driver uninstalled.", "仮想マイクドライバをアンインストールしました。"),
    "需要修改系统授权时，可打开权限向导或系统设置。": ("To change system permissions, open the permission guide or System Settings.", "システムの権限を変更するときは、権限ガイドまたはシステム設定を開きます。"),
    "打开权限设置": ("Open Permission Settings", "権限の設定を開く"),
    "数据": ("Data", "データ"),
    "数据目录": ("State Directory", "状態とセッションのフォルダ"),
    "窗口关闭后，LinkShell 留在菜单栏。退出 LinkShell 会停止本机服务并断开远程连接。": ("Closing the window keeps LinkShell in the menu bar. Quitting LinkShell stops the local service and ends remote connections.", "ウインドウを閉じても LinkShell はメニューバーに残ります。LinkShell を終了するとローカルサービスが停止し、リモート接続も切断されます。"),
    "命令行工具": ("Command Line Tool", "コマンドラインツール"),
    "使用 App 内置 CLI，与 App 一起升级。已有 npm / Homebrew 安装不会被改动。": ("Uses the app’s bundled CLI and updates with the app. Existing npm / Homebrew installs are left alone.", "アプリ内蔵の CLI を使い、アプリと一緒に更新します。既存の npm／Homebrew のインストールは変更しません。"),
    "安装到 ~/.local/bin": ("Install to ~/.local/bin", "~/.local/bin にインストール"),
    "重试恢复后台服务": ("Retry Recovering the Service", "サービスの修復を再試行"),
    "当前不是独立 App 安装": ("This is not a standalone app installation", "スタンドアロン版のインストールではありません"),
    "~/.local/bin/linkshell 已存在，未覆盖。可直接使用 App 内 Contents/MacOS/linkshell-cli。": ("~/.local/bin/linkshell already exists and was not replaced. You can use Contents/MacOS/linkshell-cli inside the app directly.", "~/.local/bin/linkshell は既にあるため上書きしていません。アプリ内の Contents/MacOS/linkshell-cli をそのまま使えます。"),
    "无法运行 CLI。请确认已安装新版 LinkShell，或从终端执行 linkshell app。": ("Couldn’t run the CLI. Make sure a current LinkShell is installed, or run linkshell app from Terminal.", "CLI を実行できませんでした。新しい LinkShell がインストールされていることを確認するか、ターミナルで linkshell app を実行してください。"),
    // Usage
    "示例数据": ("Sample data", "サンプルデータ"),
    "本机统计": ("This computer", "このコンピュータ"),
    "立即同步": ("Sync Now", "今すぐ同期"),
    "全部": ("All", "すべて"),
    "今天": ("Today", "今日"),
    "7 天": ("7 days", "7 日"),
    "30 天": ("30 days", "30 日"),
    "时间范围": ("Time range", "期間"),
    "所选范围暂无可用数据；未上报用量不等于零消耗。": ("No data for this range; unreported usage does not mean zero spend.", "選択した期間のデータはありません。報告されていない使用量はゼロという意味ではありません。"),
    "总用量": ("Total Usage", "合計使用量"),
    "用量记录": ("Records", "記録"),
    "条": ("records", "件"),
    "本地日志中的去重用量记录，并非网络请求数": ("Deduplicated usage records from local logs, not network requests", "ローカルログから重複を除いた使用記録で、ネットワークのリクエスト数ではありません"),
    "个": ("sessions", "件"),
    "所选 Agent 和时间范围内的会话": ("Sessions for the chosen agent and time range", "選択したエージェントと期間のセッション"),
    "缓存读取占比": ("Cache Read Share", "キャッシュ読み取りの割合"),
    "缓存读取 Token / 总 Token，不等同于请求缓存命中率": ("Cache-read tokens / total tokens; not the request cache hit rate", "キャッシュ読み取りトークン／合計トークン。リクエストのキャッシュヒット率とは異なります"),
    "使用趋势": ("Usage Trend", "使用量の推移"),
    "全部 Agent": ("All agents", "すべてのエージェント"),
    "记录（条）": ("Records", "記録（件）"),
    "记录": ("Records", "記録"),
    "趋势指标": ("Trend metric", "推移の指標"),
    "日期": ("Date", "日付"),
    "暂无用量记录": ("No usage recorded", "使用記録はありません"),
    "按日汇总 · 悬停查看完整数值": ("Daily totals · Hover for exact values", "日別の合計 · ポインタを合わせると正確な値を表示"),
    "K = 千 · M = 百万 · B = 十亿": ("K = thousand · M = million · B = billion", "K = 千 · M = 百万 · B = 十億"),
    "模型明细": ("Model Breakdown", "モデル別の内訳"),
    "按 Agent / 模型汇总 · Token": ("By agent / model · Tokens", "エージェント／モデル別 · トークン"),
    "模型": ("Model", "モデル"),
    "输入": ("Input", "入力"),
    "输出": ("Output", "出力"),
    "缓存读取": ("Cache Read", "キャッシュ読み取り"),
    "总 Token": ("Total Tokens", "合計トークン"),
    "所选范围暂无模型用量": ("No model usage in this range", "選択した期間のモデル使用量はありません"),
    "输入不含缓存 · 本地日志统计，不代表账单或剩余额度": ("Input excludes cache · From local logs; not billing or remaining quota", "入力はキャッシュを含みません · ローカルログの集計で、請求額や残りの利用枠ではありません"),
    // Notes the host sends with each agent's usage
    "本机原生日志（含归档）": ("This computer’s own logs (including archives)", "このコンピュータのネイティブログ（アーカイブを含む）"),
    "LinkShell 接收的累计用量差值；首条仅建立基线": ("Differences in cumulative usage LinkShell received; the first record only sets the baseline", "LinkShell が受け取った累計使用量の差分。最初の記録は基準値の設定のみです"),
    "LinkShell 已记录的 Agent 用量；未上报的会话不计入": ("Agent usage LinkShell recorded; sessions that did not report are not counted", "LinkShell が記録したエージェントの使用量。報告のないセッションは含まれません"),
    "本机原生日志": ("This computer’s own logs", "このコンピュータのネイティブログ"),
    "LinkShell 已记录的 Agent 用量": ("Agent usage LinkShell recorded", "LinkShell が記録したエージェントの使用量"),
  ]

  // Sentences with a value in them.

  static func service(_ state: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "本机服务\(state)", en: "Host \(tr(state, l))", ja: "ローカルサービス：\(tr(state, l))")
  }
  static func statusLine(service: String, gateway: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "服务\(service) · 网关\(gateway)", en: "Service \(tr(service, l)) · Gateway \(tr(gateway, l))", ja: "サービス：\(tr(service, l)) · ゲートウェイ：\(tr(gateway, l))")
  }
  static func gatewayLine(_ state: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "网关：\(state)", en: "Gateway: \(tr(state, l))", ja: "ゲートウェイ：\(tr(state, l))")
  }
  static func serviceRunningGateway(_ gateway: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "本机服务运行中 · 网关\(gateway)", en: "Local service running · Gateway \(tr(gateway, l))", ja: "ローカルサービス実行中 · ゲートウェイ：\(tr(gateway, l))")
  }
  static func statusTooltip(service: String, pending: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "LinkShell · \(service) · \(pending) 个请求待确认", en: "LinkShell · \(tr(service, l)) · \(pending) waiting", ja: "LinkShell · \(tr(service, l)) · 確認待ち \(pending) 件")
  }
  static func expires(_ date: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(date) 到期", en: "Expires \(date)", ja: "\(date) まで有効")
  }
  static func onlineCount(_ count: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(count) 台在线", en: "\(count) online", ja: "\(count) 台がオンライン")
  }
  static func latestCount(_ count: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "最近 \(count) 条", en: "Latest \(count)", ja: "最新 \(count) 件")
  }
  static func deviceCount(_ count: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(count) 台", en: "\(count)", ja: "\(count) 台")
  }
  static func runningCount(_ count: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(count) 个运行中", en: "\(count) running", ja: "\(count) 件実行中")
  }
  static func requestCount(_ count: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(count) 个请求", en: count == 1 ? "1 request" : "\(count) requests", ja: "\(count) 件のリクエスト")
  }
  static func pendingRequests(_ count: Int, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(count) 个请求等待确认", en: count == 1 ? "1 request waiting" : "\(count) requests waiting", ja: "確認待ちのリクエスト \(count) 件")
  }
  static func pairingExpires(_ time: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "\(time) 后失效 · 请勿分享给他人", en: "Expires in \(time) · Do not share it", ja: "\(time) 後に失効 · 他人に共有しないでください")
  }
  static func noUsageData(_ agents: [String], _ l: NativeLanguage = language) -> String {
    l.pick(
      zh: agents.joined(separator: "、") + " 暂无用量数据",
      en: agents.joined(separator: ", ") + (agents.count == 1 ? " has" : " have") + " no usage data yet",
      ja: agents.joined(separator: "、") + " の使用量データはまだありません"
    )
  }
  static func usageFailed(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "无法读取用量，请确认后台服务已启动且为新版：\(detail)", en: "Couldn’t read usage. Make sure the background service is running and up to date: \(detail)", ja: "使用量を読み込めませんでした。バックグラウンドサービスが起動していて最新であることを確認してください：\(detail)")
  }
  static func workspaceStartFailed(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "工作台启动失败：\(detail)", en: "The workspace didn’t start: \(detail)", ja: "ワークスペースを起動できませんでした：\(detail)")
  }
  static func workspaceCannotStart(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "无法启动工作台：\(detail)", en: "Couldn’t start the workspace: \(detail)", ja: "ワークスペースを開始できません：\(detail)")
  }
  static func workspaceCannotOpen(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "无法打开工作台：\(detail)", en: "Couldn’t open the workspace: \(detail)", ja: "ワークスペースを開けません：\(detail)")
  }
  static func workspaceLoadFailed(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "工作台载入失败：\(detail)", en: "The workspace didn’t load: \(detail)", ja: "ワークスペースを読み込めませんでした：\(detail)")
  }
  static func loginItemFailed(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "无法修改开机启动：\(detail)", en: "Couldn’t change Launch at Login: \(detail)", ja: "ログイン時の起動を変更できません：\(detail)")
  }
  static func latestUnknownCurrent(_ version: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "最新稳定版 \(version)；当前 CLI 版本未知", en: "Latest stable is \(version); the current CLI version is unknown", ja: "最新の安定版は \(version) です。現在の CLI のバージョンは不明です")
  }
  static func newVersion(_ version: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "有新版本 \(version)", en: "Version \(version) is available", ja: "新しいバージョン \(version) があります")
  }
  static func checkFailed(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "检查失败：\(detail)", en: "Check failed: \(detail)", ja: "確認に失敗しました：\(detail)")
  }
  static func cliInstalled(_ path: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "已安装：\(path)。请将 ~/.local/bin 加入 PATH。", en: "Installed: \(path). Add ~/.local/bin to your PATH.", ja: "インストールしました：\(path)。~/.local/bin を PATH に追加してください。")
  }
  static func serviceStartFailed(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "后台服务启动失败：\(detail)", en: "The background service didn’t start: \(detail)", ja: "バックグラウンドサービスを起動できませんでした：\(detail)")
  }
  static func recoveryNeeded(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "服务恢复需要处理：\(detail)", en: "The service needs recovery: \(detail)", ja: "サービスの復旧が必要です：\(detail)")
  }

  // The app updater (a standalone app whose Electron could not start). `version` is empty or
  // starts with a space, as the Chinese has always been written.

  static func appDownloading(_ version: String, percent: Int? = nil, _ l: NativeLanguage = language) -> String {
    guard let percent else {
      return l.pick(zh: "正在下载 LinkShell\(version)（后台服务保持连接）…", en: "Downloading LinkShell\(version) (the service stays connected)…", ja: "LinkShell\(version) をダウンロードしています（サービスは接続したままです）…")
    }
    return l.pick(zh: "正在下载 LinkShell\(version)… \(percent)%（后台服务保持连接）", en: "Downloading LinkShell\(version)… \(percent)% (the service stays connected)", ja: "LinkShell\(version) をダウンロードしています… \(percent)%（サービスは接続したままです）")
  }
  static func appExtracting(_ version: String, percent: Int? = nil, _ l: NativeLanguage = language) -> String {
    guard let percent else {
      return l.pick(zh: "正在解压并校验 LinkShell\(version)…", en: "Extracting and verifying LinkShell\(version)…", ja: "LinkShell\(version) を展開して検証しています…")
    }
    return l.pick(zh: "正在解压并校验 LinkShell\(version)… \(percent)%", en: "Extracting and verifying LinkShell\(version)… \(percent)%", ja: "LinkShell\(version) を展開して検証しています… \(percent)%")
  }
  static func appAvailable(_ version: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "可更新至 LinkShell \(version)", en: "LinkShell \(version) is available", ja: "LinkShell \(version) を利用できます")
  }
  static func updaterNotReady(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "更新服务未就绪：\(detail)", en: "The updater isn’t ready: \(detail)", ja: "アップデートサービスの準備ができていません：\(detail)")
  }
  static func updatePaused(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "更新已暂停：\(detail)。可点击更新并重启重试。", en: "Update paused: \(detail). Click Update & Restart to retry.", ja: "アップデートを一時停止しました：\(detail)。「アップデートして再起動」から再試行できます。")
  }
  static func updateNotFinished(_ detail: String, _ l: NativeLanguage = language) -> String {
    l.pick(zh: "更新未完成：\(detail)", en: "Update not finished: \(detail)", ja: "更新は完了していません：\(detail)")
  }
}
