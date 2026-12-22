using System;
using System.Globalization;

namespace LinkShell.Windows {
    // Every string the installer and the updater show. Chinese is the source; each entry hands
    // Pick all three languages, so an entry missing one does not compile.
    internal static class InstallerText {
        const int Zh = 0, En = 1, Ja = 2;
        static int language = -1;

        // LINKSHELL_INSTALLER_LANG, then the desktop's LINKSHELL_LOCALE (the updater inherits the
        // desktop's environment), force zh / en / ja; tests set one so their assertions don't depend
        // on the runner's Windows language. Otherwise the Windows display language decides.
        static int Language {
            get {
                if (language < 0) language = Detect(Environment.GetEnvironmentVariable("LINKSHELL_INSTALLER_LANG"), Environment.GetEnvironmentVariable("LINKSHELL_LOCALE"), CultureInfo.CurrentUICulture.Name);
                return language;
            }
        }
        static int Detect(string forced, string shared, string culture) {
            int value = Forced(forced);
            if (value < 0) value = Forced(shared);
            if (value >= 0) return value;
            string name = (culture ?? "").ToLowerInvariant();
            if (name.StartsWith("zh", StringComparison.Ordinal)) return Zh;
            if (name.StartsWith("ja", StringComparison.Ordinal)) return Ja;
            return En;
        }
        static int Forced(string value) {
            string name = (value ?? "").Trim().ToLowerInvariant();
            if (name.StartsWith("zh", StringComparison.Ordinal)) return Zh;
            if (name.StartsWith("ja", StringComparison.Ordinal)) return Ja;
            if (name.StartsWith("en", StringComparison.Ordinal)) return En;
            return -1;
        }
        static string Pick(string zh, string en, string ja) { int value = Language; return value == Ja ? ja : value == En ? en : zh; }

        // Japanese text falls back to a Japanese UI font first, so kanji keep Japanese glyph shapes.
        public static string Font { get { return Pick("Segoe UI, Microsoft YaHei UI", "Segoe UI, Microsoft YaHei UI", "Segoe UI, Yu Gothic UI, Meiryo UI, Microsoft YaHei UI"); } }
        public static string Culture { get { return Pick("zh-CN", "en-US", "ja-JP"); } }

        // Window
        public static string SetupTitle { get { return Pick("LinkShell 安装", "LinkShell Setup", "LinkShell セットアップ"); } }
        public static string UpdateTitle { get { return Pick("LinkShell 更新", "LinkShell Update", "LinkShell の更新"); } }
        public static string AnotherInstaller { get { return Pick("另一个 LinkShell 安装程序正在运行，请回到该窗口继续。", "Another LinkShell installer is already running. Switch to that window to continue.", "別の LinkShell インストーラが実行中です。そのウィンドウに戻って続けてください。"); } }
        public static string CannotOpenInstaller(string message) { return Pick("无法打开安装程序：" + message, "Couldn't open the installer: " + message, "インストーラを開けませんでした：" + message); }
        public static string Edition(string version) { return Pick("Windows 桌面版  ·  " + version, "Windows Desktop  ·  " + version, "Windows デスクトップ版  ·  " + version); }
        public static string ReadyHeading { get { return Pick("准备安装 LinkShell", "Ready to install LinkShell", "LinkShell のインストール準備"); } }
        public static string ReadyDescription { get { return Pick("从手机连接这台电脑，跟进 Agent 任务、终端和远程屏幕。", "Connect to this computer from your phone to follow agent tasks, terminals and the remote screen.", "スマートフォンからこのコンピュータに接続して、エージェントのタスク、ターミナル、リモート画面を確認できます。"); } }
        public static string Location { get { return Pick("安装位置", "Install location", "インストール先"); } }
        public static string ProgressName { get { return Pick("安装进度", "Installation progress", "インストールの進行状況"); } }
        public static string StageReady { get { return Pick("准备安装", "Preparing", "準備中"); } }
        public static string Notice { get { return Pick("仅为当前用户安装，无需管理员权限。\n更新前请从托盘退出 LinkShell；更新会暂时停止其托管的服务，可能中断任务。账号、配对和会话历史会保留。", "Installs for the current user only. No administrator rights needed.\nBefore updating, quit LinkShell from the tray. Updating briefly stops the services it manages and may interrupt tasks. Your account, pairings and session history are kept.", "現在のユーザーにのみインストールします。管理者権限は不要です。\n更新する前にトレイから LinkShell を終了してください。更新中は LinkShell が管理するサービスが一時的に停止し、タスクが中断される場合があります。アカウント、ペアリング、セッション履歴は保持されます。"); } }
        public static string LaunchWhenDone { get { return Pick("安装完成后启动 LinkShell", "Launch LinkShell when setup finishes", "インストール完了後に LinkShell を起動"); } }
        public static string ElevatedService { get { return Pick("开启管理员窗口与 UAC 远程控制服务（推荐，点完成时仅需授权一次）", "Turn on the system service for admin windows and UAC control (recommended; approve once when you click Finish)", "管理者ウィンドウと UAC 操作のシステムサービスを有効にする（推奨。「完了」を押すと一度だけ許可を求められます）"); } }
        public static string Cancel { get { return Pick("取消", "Cancel", "キャンセル"); } }
        public static string Install { get { return Pick("安装", "Install", "インストール"); } }
        public static string Installing { get { return Pick("正在安装…", "Installing…", "インストール中…"); } }
        public static string CancelInstall { get { return Pick("取消安装", "Cancel", "キャンセル"); } }
        public static string Finish { get { return Pick("完成", "Finish", "完了"); } }
        public static string OpenFolder { get { return Pick("打开安装目录", "Open Install Folder", "インストール先を開く"); } }
        public static string InstallAgain { get { return Pick("重新安装", "Install Again", "再インストール"); } }
        public static string RetryInstall { get { return Pick("重试安装", "Try Again", "インストールを再試行"); } }
        public static string RetryUpdate { get { return Pick("重试更新", "Retry Update", "更新を再試行"); } }
        public static string Close { get { return Pick("关闭", "Close", "閉じる"); } }
        public static string Reopen { get { return Pick("重新打开 LinkShell", "Reopen LinkShell", "LinkShell を再度開く"); } }
        public static string InstallingHeading { get { return Pick("正在安装 LinkShell", "Installing LinkShell", "LinkShell をインストールしています"); } }
        public static string InstallingDescription { get { return Pick("安装完成后，即可从开始菜单打开。", "When it finishes, open it from the Start menu.", "完了後はスタートメニューから開けます。"); } }
        public static string UpdatingHeading { get { return Pick("正在更新 LinkShell", "Updating LinkShell", "LinkShell を更新しています"); } }
        public static string UpdatingDescription { get { return Pick("更新完成后将自动重新打开。", "LinkShell reopens when the update finishes.", "更新が完了すると自動的に再度開きます。"); } }
        public static string StageWaitingExit { get { return Pick("等待 LinkShell 退出", "Waiting for LinkShell to quit", "LinkShell の終了を待っています"); } }
        public static string DetailSavedDataKept { get { return Pick("保存的账号、配对和会话历史会保留。", "Your saved account, pairings and session history are kept.", "保存されたアカウント、ペアリング、セッション履歴は保持されます。"); } }
        public static string WaitingWorkspace { get { return Pick("正在等待工作台退出，请保持此窗口打开。", "Waiting for the workspace to quit. Keep this window open.", "ワークスペースの終了を待っています。このウィンドウは開いたままにしてください。"); } }
        public static string DetailPreparingFiles { get { return Pick("正在准备安装文件…", "Preparing setup files…", "インストールファイルを準備しています…"); } }
        public static string SafeToCancel { get { return Pick("正在解压文件，此阶段可以安全取消。", "Extracting files. You can safely cancel at this stage.", "ファイルを展開しています。この段階では安全にキャンセルできます。"); } }
        public static string Committing { get { return Pick("正在应用安装并处理后台服务，请保持窗口打开。", "Applying the installation and handling the background service. Keep this window open.", "インストールを適用し、バックグラウンドサービスを処理しています。ウィンドウは開いたままにしてください。"); } }
        public static string DoneHeading { get { return Pick("LinkShell 已准备就绪", "LinkShell is ready", "LinkShell の準備ができました"); } }
        public static string DoneDescription { get { return Pick("安装成功。开始连接你的手机。", "Installation succeeded. Now connect your phone.", "インストールに成功しました。スマートフォンを接続しましょう。"); } }
        public static string DataKept { get { return Pick("账号、配对和会话历史已保留。", "Your account, pairings and session history were kept.", "アカウント、ペアリング、セッション履歴は保持されています。"); } }
        public static string CanceledHeading { get { return Pick("安装已取消", "Setup canceled", "インストールをキャンセルしました"); } }
        public static string CanceledDescription { get { return Pick("临时文件已清理，现有安装保持不变。", "Temporary files were removed. The existing installation is unchanged.", "一時ファイルを削除しました。既存のインストールは変更されていません。"); } }
        public static string StageCanceled { get { return Pick("已取消", "Canceled", "キャンセル済み"); } }
        public static string StartAgainAnytime { get { return Pick("可以随时重新开始安装。", "You can start the installation again at any time.", "いつでもインストールをやり直せます。"); } }
        public static string FailedHeading { get { return Pick("安装未完成", "Setup didn't finish", "インストールが完了しませんでした"); } }
        public static string FailedDescription { get { return Pick("解决下方问题后，可以重新尝试。", "Fix the problem below, then try again.", "下記の問題を解決してから、もう一度お試しください。"); } }
        public static string StageFailed { get { return Pick("安装失败", "Installation failed", "インストールに失敗しました"); } }
        public static string Canceling { get { return Pick("正在取消并清理临时文件…", "Canceling and removing temporary files…", "キャンセルして一時ファイルを削除しています…"); } }
        public static string CannotOpenLinkShell(string message) { return Pick("无法打开 LinkShell：" + message, "Couldn't open LinkShell: " + message, "LinkShell を開けませんでした：" + message); }
        public static string InstalledButCannotOpen(string message) { return Pick("安装已完成，但无法打开：" + message, "Installed, but couldn't open it: " + message, "インストールは完了しましたが、開けませんでした：" + message); }

        // Install transaction (InstallerEngine)
        public static string StageChecking { get { return Pick("检查安装环境", "Checking the system", "インストール環境を確認中"); } }
        public static string DetailCheckingDisk { get { return Pick("正在检查文件和磁盘空间…", "Checking files and disk space…", "ファイルとディスク容量を確認しています…"); } }
        public static string PayloadMissing { get { return Pick("安装文件缺失，请重新下载安装包。", "Setup files are missing. Download the installer again.", "インストールファイルがありません。インストーラをもう一度ダウンロードしてください。"); } }
        public static string DiskSpace(string megabytes) { return Pick("磁盘空间不足，请释放至少 " + megabytes + " MB 空间后重试。", "Not enough disk space. Free at least " + megabytes + " MB and try again.", "ディスク容量が不足しています。" + megabytes + " MB 以上の空き容量を確保してから再試行してください。"); }
        public static string PackageIncomplete(string file) { return Pick("安装包不完整，缺少 " + file + "。请重新下载安装包。", "The installer is incomplete: " + file + " is missing. Download the installer again.", "インストーラが不完全です（" + file + " がありません）。インストーラをもう一度ダウンロードしてください。"); }
        public static string StagePrepareUpdate { get { return Pick("准备更新后台服务", "Preparing the background service", "バックグラウンドサービスの更新を準備中"); } }
        public static string StageWriting { get { return Pick("写入应用", "Writing the app", "アプリを書き込み中"); } }
        public static string DetailSavingState { get { return Pick("保存服务状态、机器身份和设备配对…", "Saving service state, machine identity and device pairings…", "サービスの状態、マシン ID、デバイスのペアリングを保存しています…"); } }
        public static string DetailWriting { get { return Pick("正在写入 LinkShell…", "Writing LinkShell…", "LinkShell を書き込んでいます…"); } }
        public static string StageRecoverService { get { return Pick("恢复后台服务", "Restoring the background service", "バックグラウンドサービスを復元中"); } }
        public static string DetailCheckingRecovery { get { return Pick("检查服务恢复与配对信息…", "Checking service recovery and pairings…", "サービスの復元とペアリング情報を確認しています…"); } }
        public static string DetailFinishing { get { return Pick("正在完成安装…", "Finishing the installation…", "インストールを完了しています…"); } }
        public static string StageRestoring { get { return Pick("正在恢复原有安装", "Restoring the previous installation", "元のインストールを復元中"); } }
        public static string DetailKeepOpen { get { return Pick("请保持窗口打开…", "Keep this window open…", "ウィンドウは開いたままにしてください…"); } }
        public static string RecoveryIncomplete(string install, string recovery) { return Pick("安装失败，自动恢复未完成。请保留安装目录和旁边的 previous / failed 副本。\n安装：" + install + "\n恢复：" + recovery, "Installation failed and automatic recovery didn't finish. Keep the install folder and the previous / failed copies beside it.\nInstall: " + install + "\nRecovery: " + recovery, "インストールに失敗し、自動復元も完了しませんでした。インストール先フォルダと、その横にある previous / failed のコピーを残してください。\nインストール：" + install + "\n復元：" + recovery); }
        public static string UpdateRolledBack { get { return Pick("更新失败，已恢复原有安装。\n", "Update failed. The previous installation was restored.\n", "更新に失敗したため、元のインストールを復元しました。\n"); } }
        public static string InstallFailed { get { return Pick("安装失败。\n", "Installation failed.\n", "インストールに失敗しました。\n"); } }
        public static string StageShortcut { get { return Pick("创建开始菜单入口", "Adding to the Start menu", "スタートメニューに登録中"); } }
        public static string DetailShortcut { get { return Pick("正在添加 LinkShell 快捷方式…", "Adding the LinkShell shortcut…", "LinkShell のショートカットを追加しています…"); } }
        public static string ShortcutFailed(string message) { return Pick("应用文件已安装，但无法创建开始菜单入口。可从安装目录运行 LinkShell.exe，或重试安装。\n" + message, "The app is installed, but it couldn't be added to the Start menu. Run LinkShell.exe from the install folder, or try again.\n" + message, "アプリはインストールされましたが、スタートメニューに登録できませんでした。インストール先の LinkShell.exe を実行するか、もう一度インストールしてください。\n" + message); }
        public static string StageDone { get { return Pick("安装完成", "Installation complete", "インストール完了"); } }
        public static string DetailShortcutCreated { get { return Pick("已创建开始菜单快捷方式", "Start menu shortcut created", "スタートメニューのショートカットを作成しました"); } }
        public static string ForeignDestination(string path) { return Pick("目标目录已存在且不属于 LinkShell，请先检查：" + path, "The destination folder already exists and isn't a LinkShell installation. Check it first: " + path, "インストール先のフォルダは既に存在し、LinkShell のものではありません。先に確認してください：" + path); }
        public static string DestinationIsFile(string path) { return Pick("安装位置被同名文件占用：" + path, "A file with the same name is in the install location: " + path, "インストール先に同じ名前のファイルがあります：" + path); }
        public static string StageCleanup { get { return Pick("清理旧版本", "Removing the old version", "旧バージョンを削除中"); } }
        public static string DetailCleanup { get { return Pick("正在删除上一版本的文件…", "Deleting files from the previous version…", "前のバージョンのファイルを削除しています…"); } }
        public static string BackupReparsePoint { get { return Pick("无法恢复包含重解析点的备份目录。", "Can't restore a backup folder that contains reparse points.", "再解析ポイントを含むバックアップフォルダは復元できません。"); } }
        public static string InvalidEntryPath { get { return Pick("安装包包含无效的文件路径。", "The installer contains an invalid file path.", "インストーラに無効なファイルパスが含まれています。"); } }
        public static string StageExtracting { get { return Pick("正在解压安装文件", "Extracting files", "ファイルを展開中"); } }
        public static string Extracting(string done, string total, int files, int count, string name) { string size = done + " / " + total + " MB  ·  " + files + " / " + count; return Pick(size + " 个文件  ·  " + name, size + " files  ·  " + name, size + " ファイル  ·  " + name); }
        public static string StageExtracted { get { return Pick("文件解压完成", "Files extracted", "ファイルの展開が完了"); } }
        public static string Extracted(string done, int files) { string size = done + " MB  ·  " + files; return Pick(size + " 个文件", size + " files", size + " ファイル"); }
        public static string StillRunning { get { return Pick("LinkShell 界面仍在运行。请先从系统托盘退出，再点击重试安装。", "LinkShell is still running. Quit it from the system tray, then click Try Again.", "LinkShell がまだ実行中です。システムトレイから終了してから、「インストールを再試行」をクリックしてください。"); } }
        public static string ShortcutStepLoad { get { return Pick("加载 Windows 快捷方式组件", "Loading the Windows shortcut component", "Windows のショートカットコンポーネントの読み込み"); } }
        public static string ShortcutStepRead { get { return Pick("读取已有开始菜单快捷方式", "Reading the existing Start menu shortcut", "既存のスタートメニューのショートカットの読み取り"); } }
        public static string ShortcutStepTarget { get { return Pick("设置快捷方式目标", "Setting the shortcut target", "ショートカットのリンク先の設定"); } }
        public static string ShortcutStepDirectory { get { return Pick("设置快捷方式工作目录", "Setting the shortcut working folder", "ショートカットの作業フォルダの設定"); } }
        public static string ShortcutStepArguments { get { return Pick("设置快捷方式启动参数", "Setting the shortcut arguments", "ショートカットの起動引数の設定"); } }
        public static string ShortcutStepSave { get { return Pick("保存开始菜单快捷方式", "Saving the Start menu shortcut", "スタートメニューのショートカットの保存"); } }
        public static string ShortcutStepFailed(string step, string code, string message) { return Pick(step + "失败（0x" + code + "）：" + message, step + " failed (0x" + code + "): " + message, step + "に失敗しました（0x" + code + "）：" + message); }
        public static string ServiceTimeout { get { return Pick("停止或恢复后台服务超时，请检查服务状态。", "Stopping or restoring the background service timed out. Check the service status.", "バックグラウンドサービスの停止または復元がタイムアウトしました。サービスの状態を確認してください。"); } }

        // Update handoff (InstallerUpdate)
        public static string UnknownArguments { get { return Pick("无法识别安装参数，请重新打开安装程序。", "Unrecognized setup arguments. Open the installer again.", "インストールの引数を認識できません。インストーラを開き直してください。"); } }
        public static string ArgumentsIncompleteOrRepeated { get { return Pick("更新参数不完整或重复。", "Update arguments are incomplete or repeated.", "更新の引数が不足しているか重複しています。"); } }
        public static string ArgumentsIncomplete { get { return Pick("更新参数不完整。", "Update arguments are incomplete.", "更新の引数が不足しています。"); } }
        public static string InvalidProcessArgument { get { return Pick("更新进程参数无效。", "The update process argument is invalid.", "更新プロセスの引数が無効です。"); } }
        public static string InvalidTarget { get { return Pick("更新目录无效。", "The update folder is invalid.", "更新先フォルダが無効です。"); } }
        public static string DataInsideApp { get { return Pick("LinkShell 数据目录位于应用目录内，请先将数据移到应用目录外再更新。", "The LinkShell data folder is inside the app folder. Move it outside the app folder before updating.", "LinkShell のデータフォルダがアプリフォルダ内にあります。データをアプリフォルダの外に移動してから更新してください。"); } }
        public static string NotDesktopInstall(string target) { return Pick("更新目录不是完整的 LinkShell 桌面安装：" + target, "The update folder isn't a complete LinkShell desktop installation: " + target, "更新先フォルダは完全な LinkShell デスクトップのインストールではありません：" + target); }
        public static string InvalidReadyFile { get { return Pick("更新交接文件位置无效。", "The update handoff file location is invalid.", "更新の引き継ぎファイルの場所が無効です。"); } }
        public static string RunOutsideTarget { get { return Pick("请从安装目录外启动更新程序。", "Start the updater from outside the install folder.", "更新プログラムはインストール先フォルダの外から起動してください。"); } }
        public static string ParentMismatch { get { return Pick("请求更新的进程与安装目录不匹配。", "The process requesting the update doesn't match the install folder.", "更新を要求したプロセスがインストール先フォルダと一致しません。"); } }
        public static string PathNotAbsolute { get { return Pick("更新路径必须是完整路径。", "Update paths must be full paths.", "更新パスは完全なパスで指定する必要があります。"); } }
        public static string PathTooLong { get { return Pick("更新路径过长。", "The update path is too long.", "更新パスが長すぎます。"); } }
        public static string PathChanged { get { return Pick("更新路径发生变化。", "The update path changed.", "更新パスが変更されました。"); } }
        public static string ProcessExited { get { return Pick("进程已退出。", "The process has exited.", "プロセスは終了しました。"); } }
        public static string CannotVerifyProcess(string message) { return Pick("无法验证更新进程：" + message, "Couldn't verify the update process: " + message, "更新プロセスを検証できませんでした：" + message); }
        public static string PathTypeMismatch(string path) { return Pick("更新路径类型不匹配：" + path, "The update path is the wrong type: " + path, "更新パスの種類が一致しません：" + path); }
        public static string TargetIsDriveRoot { get { return Pick("应用目录实际指向磁盘根目录，无法安全更新。", "The app folder actually points to a drive root, so it can't be updated safely.", "アプリフォルダの実体がドライブのルートを指しているため、安全に更新できません。"); } }
        public static string DataActuallyInsideApp { get { return Pick("LinkShell 数据目录实际位于应用目录内，请先将数据移到应用目录外再更新。", "The LinkShell data folder actually resolves inside the app folder. Move it outside the app folder before updating.", "LinkShell のデータフォルダの実体がアプリフォルダ内にあります。データをアプリフォルダの外に移動してから更新してください。"); } }
        public static string NotDirectory(string path) { return Pick("更新路径不是目录：" + path, "The update path isn't a folder: " + path, "更新パスがフォルダではありません：" + path); }
        public static string ResolveTooLong { get { return Pick("无法验证更新目录的实际位置：路径过长。", "Couldn't verify where the update folder really is: the path is too long.", "更新フォルダの実際の場所を確認できません：パスが長すぎます。"); } }
        public static string ResolveChanged { get { return Pick("无法验证更新目录的实际位置：路径发生变化。", "Couldn't verify where the update folder really is: the path changed.", "更新フォルダの実際の場所を確認できません：パスが変更されました。"); } }
        public static string CannotResolve(string path) { return Pick("无法验证更新目录的实际位置：" + path, "Couldn't verify where the update folder really is: " + path, "更新フォルダの実際の場所を確認できません：" + path); }
        public static string DesktopNotQuit { get { return Pick("LinkShell 尚未退出。请保存内容并从托盘退出，再点击重试更新。", "LinkShell hasn't quit. Save your work, quit it from the tray, then click Retry Update.", "LinkShell がまだ終了していません。作業内容を保存してトレイから終了し、「更新を再試行」をクリックしてください。"); } }
        public static string WindowProcessesNotQuit { get { return Pick("LinkShell 后台窗口进程尚未退出，请稍后点击重试更新。", "LinkShell's background window processes haven't quit yet. Click Retry Update in a moment.", "LinkShell のバックグラウンドのウィンドウプロセスがまだ終了していません。しばらくしてから「更新を再試行」をクリックしてください。"); } }
        public static string LaunchFailed { get { return Pick("未能启动 LinkShell。", "Couldn't start LinkShell.", "LinkShell を起動できませんでした。"); } }
    }
}
