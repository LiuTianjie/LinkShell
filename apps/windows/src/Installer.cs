using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace LinkShell.Windows {
    internal static class Installer {
        [STAThread] static int Main(string[] args) {
            try {
                using (var update = InstallerUpdate.Parse(args)) {
                    bool created;
                    using (var single = new Mutex(true, "Local\\LinkShell-Installer", out created)) {
                        if (!created) { MessageBox.Show("另一个 LinkShell 安装程序正在运行，请回到该窗口继续。", "LinkShell 安装"); return 1; }
                        var destination = update == null ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "LinkShell") : update.Target;
                        var engine = new InstallerEngine(destination, () => Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"), home: update == null ? null : update.Home);
                        var window = new InstallerWindow(engine, update);
                        new Application().Run(window);
                        return window.ExitCode;
                    }
                }
            } catch (Exception error) { MessageBox.Show("无法打开安装程序：" + error.Message, "LinkShell 安装", MessageBoxButton.OK, MessageBoxImage.Error); return 1; }
        }
    }

    internal sealed class InstallerWindow : Window {
        readonly InstallerEngine engine;
        readonly InstallerUpdate update;
        readonly TextBlock heading, description, stage, percent, detail, result;
        readonly ProgressBar progress;
        readonly Button primary, secondary;
        readonly Border progressCard;
        readonly CheckBox launch, elevatedService;
        readonly string version;
        CancellationTokenSource cancellation;
        bool working, committing, installed, updateStarted;
        public int ExitCode { get; private set; }
        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr handle, int attribute, ref int value, int size);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern IntPtr OpenSCManagerW(string machineName, string databaseName, uint desiredAccess);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern IntPtr OpenServiceW(IntPtr scManager, string serviceName, uint desiredAccess);
        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool CloseServiceHandle(IntPtr scObject);

        public InstallerWindow(InstallerEngine installEngine, InstallerUpdate automaticUpdate = null) {
            engine = installEngine;
            update = automaticUpdate;
            Title = "LinkShell 安装";
            Width = 660; Height = 590; ResizeMode = ResizeMode.NoResize;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            FontFamily = new FontFamily("Segoe UI, Microsoft YaHei UI"); FontSize = 13;
            UseLayoutRounding = true; SnapsToDevicePixels = true;
            using (var stream = Resource("DesktopTheme.xaml")) Resources.MergedDictionaries.Add((ResourceDictionary)XamlReader.Load(stream));
            Background = Brush("Background"); Foreground = Brush("Primary");
            using (var stream = Resource("installer-version.txt")) using (var reader = new StreamReader(stream)) version = reader.ReadToEnd().Trim();
            using (var stream = Resource("brand.png")) {
                var image = new BitmapImage(); image.BeginInit(); image.CacheOption = BitmapCacheOption.OnLoad; image.StreamSource = stream; image.EndInit(); image.Freeze(); Icon = image;
            }
            var root = new Grid { Margin = new Thickness(36, 30, 36, 26) };
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            root.RowDefinitions.Add(new RowDefinition());
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var brand = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 28) };
            brand.Children.Add(new Image { Source = Icon, Width = 42, Height = 42, Margin = new Thickness(0, 0, 14, 0) });
            var name = new StackPanel(); name.Children.Add(Label("LinkShell", 20, true)); name.Children.Add(Label("Windows 桌面版  ·  " + version, 12, false, "Secondary")); brand.Children.Add(name); root.Children.Add(brand);
            var body = new StackPanel(); var bodyScroll = new ScrollViewer { Content = body, Padding = new Thickness(0, 0, 6, 0) }; Grid.SetRow(bodyScroll, 1); root.Children.Add(bodyScroll);
            heading = Label("准备安装 LinkShell", 27, true); body.Children.Add(heading);
            description = Label("从手机连接这台电脑，跟进 Agent 任务、终端和远程屏幕。", 13, false, "Secondary"); description.Margin = new Thickness(0, 10, 0, 22); body.Children.Add(description);
            var path = new StackPanel(); path.Children.Add(Label("安装位置", 12, false, "Secondary"));
            var focusStyle = CreateFocusVisualStyle();
            var location = new TextBox { Text = engine.Destination, IsReadOnly = true, BorderThickness = new Thickness(0), Background = Brushes.Transparent, Padding = new Thickness(0), Margin = new Thickness(0, 8, 0, 0), TextWrapping = TextWrapping.Wrap, FocusVisualStyle = focusStyle }; AutomationProperties.SetName(location, "安装位置"); path.Children.Add(location);
            body.Children.Add(new Border { Child = path, Background = Brush("Sidebar"), BorderBrush = Brush("Line"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(10), Padding = new Thickness(18), Margin = new Thickness(0, 0, 0, 18) });
            var status = new StackPanel(); var row = new DockPanel();
            percent = Label("0%", 13, true, "Accent"); DockPanel.SetDock(percent, Dock.Right); row.Children.Add(percent);
            stage = Label("准备安装", 13); row.Children.Add(stage); status.Children.Add(row);
            progress = new ProgressBar { Minimum = 0, Maximum = 100, Height = 7, Margin = new Thickness(0, 14, 0, 12), Foreground = Brush("AccentFill"), Background = Brush("Line"), BorderThickness = new Thickness(0) };
            progress.Template = (ControlTemplate)XamlReader.Parse("<ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' TargetType='ProgressBar'><Grid><Border x:Name='PART_Track' CornerRadius='3' Background='{TemplateBinding Background}'/><Border x:Name='PART_Indicator' HorizontalAlignment='Left' CornerRadius='3' Background='{TemplateBinding Foreground}'/></Grid></ControlTemplate>");
            AutomationProperties.SetName(progress, "安装进度"); status.Children.Add(progress);
            detail = Label("", 11, false, "Secondary"); detail.TextWrapping = TextWrapping.NoWrap; detail.TextTrimming = TextTrimming.CharacterEllipsis; status.Children.Add(detail);
            progressCard = new Border { Child = status, Visibility = Visibility.Collapsed, Margin = new Thickness(0, 0, 0, 16) }; body.Children.Add(progressCard);
            result = Label("仅为当前用户安装，无需管理员权限。\n更新前请从托盘退出 LinkShell；更新会暂时停止其托管的服务，可能中断任务。账号、配对和会话历史会保留。", 12, false, "Secondary"); result.LineHeight = 21; body.Children.Add(result);
            launch = new CheckBox { Content = "安装完成后启动 LinkShell", IsChecked = true, Margin = new Thickness(0, 16, 0, 0), Visibility = Visibility.Collapsed, FocusVisualStyle = focusStyle }; body.Children.Add(launch);
            elevatedService = new CheckBox { Content = "开启管理员窗口与 UAC 远程控制服务（推荐，点完成时仅需授权一次）", IsChecked = true, Margin = new Thickness(0, 10, 0, 0), Visibility = Visibility.Collapsed, FocusVisualStyle = focusStyle }; body.Children.Add(elevatedService);
            var footer = new StackPanel(); Grid.SetRow(footer, 2); root.Children.Add(footer);
            footer.Children.Add(new Border { Height = 1, Background = Brush("Line"), Margin = new Thickness(0, 18, 0, 18) });
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
            secondary = new Button { Content = "取消", MinWidth = 90, Margin = new Thickness(0, 0, 12, 0), FocusVisualStyle = focusStyle }; secondary.Click += (s, e) => CancelOrClose(); buttons.Children.Add(secondary);
            primary = new Button { Content = "安装", MinWidth = 124, Background = Brush("AccentFill"), Foreground = Brush("OnAccent"), FontWeight = FontWeights.SemiBold, BorderBrush = Brush("AccentFill"), BorderThickness = new Thickness(2), IsDefault = true, FocusVisualStyle = focusStyle }; primary.Click += async (s, e) => { if (installed) Finish(); else await BeginInstall(); }; buttons.Children.Add(primary); footer.Children.Add(buttons);
            Content = root;
            SourceInitialized += (s, e) => { int value = 1; try { DwmSetWindowAttribute(new WindowInteropHelper(this).Handle, 20, ref value, 4); } catch (DllNotFoundException) {} };
            Closing += (s, e) => { if (working) { e.Cancel = true; CancelOrClose(); } };
            if (update != null) {
                Title = "LinkShell 更新";
                Loaded += async (s, e) => { if (!updateStarted) { updateStarted = true; await BeginInstall(); } };
            }
        }

        static Stream Resource(string name) { return Assembly.GetExecutingAssembly().GetManifestResourceStream(name); }
        Brush Brush(string key) { return (Brush)FindResource(key); }
        Style CreateFocusVisualStyle() {
            var style = new Style(typeof(Control));
            var border = new FrameworkElementFactory(typeof(Border));
            border.SetValue(Border.BorderBrushProperty, Brush("Accent"));
            border.SetValue(Border.BorderThicknessProperty, new Thickness(2));
            border.SetValue(Border.CornerRadiusProperty, new CornerRadius(7));
            border.SetValue(FrameworkElement.MarginProperty, new Thickness(-3));
            border.SetValue(UIElement.SnapsToDevicePixelsProperty, true);
            var template = new ControlTemplate(typeof(Control)) { VisualTree = border };
            style.Setters.Add(new Setter(Control.TemplateProperty, template));
            return style;
        }
        TextBlock Label(string value, double size, bool bold = false, string tone = "Primary") { return new TextBlock { Text = value, FontSize = size, FontWeight = bold ? FontWeights.SemiBold : FontWeights.Normal, Foreground = Brush(tone), VerticalAlignment = VerticalAlignment.Center }; }

        internal async Task BeginInstall() {
            if (working) return;
            working = true; committing = false; ExitCode = 0;
            cancellation = new CancellationTokenSource();
            heading.Text = "正在安装 LinkShell"; description.Text = "安装完成后，即可从开始菜单打开。";
            progressCard.Visibility = Visibility.Visible; progress.Value = 0; percent.Text = "0%";
            stage.Text = "检查安装环境"; detail.Text = "正在准备安装文件…";
            result.Text = "正在解压文件，此阶段可以安全取消。"; result.Foreground = Brush("Secondary");
            primary.Content = "正在安装…"; primary.IsEnabled = false; secondary.Content = "取消安装"; secondary.IsEnabled = true;
            try {
                if (update != null) {
                    heading.Text = "正在更新 LinkShell"; description.Text = "更新完成后将自动重新打开。";
                    stage.Text = "等待 LinkShell 退出"; detail.Text = "保存的账号、配对和会话历史会保留。";
                    result.Text = "正在等待工作台退出，请保持此窗口打开。";
                    update.AnnounceReady();
                    await Task.Run(() => update.WaitForDesktopExit(cancellation.Token));
                    stage.Text = "检查安装环境"; detail.Text = "正在准备安装文件…";
                    result.Text = "正在解压文件，此阶段可以安全取消。";
                }
                var updates = new Progress<InstallProgress>(value => {
                    progress.Value = value.Percent; percent.Text = value.Percent + "%"; stage.Text = value.Stage; detail.Text = value.Detail;
                });
                await Task.Run(() => engine.Install(updates, cancellation.Token, () => Dispatcher.Invoke(new Action(() => {
                    cancellation.Token.ThrowIfCancellationRequested();
                    if (update != null) update.ValidatePaths();
                    committing = true; secondary.IsEnabled = false;
                    result.Text = "正在应用安装并处理后台服务，请保持窗口打开。";
                }))));
                installed = true; progress.Value = 100; percent.Text = "100%"; stage.Text = "安装完成"; detail.Text = "已创建开始菜单快捷方式";
                heading.Text = "LinkShell 已准备就绪"; description.Text = "安装成功。开始连接你的手机。";
                result.Text = "账号、配对和会话历史已保留。";
                primary.Content = "完成"; secondary.Content = "打开安装目录"; secondary.IsEnabled = true; launch.Visibility = Visibility.Visible;
                if (update == null) elevatedService.Visibility = Visibility.Visible;
            } catch (OperationCanceledException) {
                ExitCode = 0; heading.Text = "安装已取消"; description.Text = "临时文件已清理，现有安装保持不变。";
                stage.Text = "已取消"; detail.Text = ""; result.Text = "可以随时重新开始安装。";
                primary.Content = update == null ? "重新安装" : "重试更新"; secondary.Content = update == null ? "关闭" : "重新打开 LinkShell"; secondary.IsEnabled = true;
            } catch (Exception error) {
                ExitCode = 1; heading.Text = "安装未完成"; description.Text = "解决下方问题后，可以重新尝试。";
                stage.Text = "安装失败"; detail.Text = ""; result.Text = error.Message; result.Foreground = Brush("Danger");
                primary.Content = update == null ? "重试安装" : "重试更新"; secondary.Content = update == null ? "关闭" : "重新打开 LinkShell"; secondary.IsEnabled = true;
            } finally { working = false; committing = false; primary.IsEnabled = true; cancellation.Dispose(); cancellation = null; }
            if (installed && update != null) Finish();
        }
        void CancelOrClose() {
            if (working) { if (!committing) { cancellation.Cancel(); secondary.IsEnabled = false; result.Text = "正在取消并清理临时文件…"; } return; }
            if (installed) { Open(engine.Destination); return; }
            if (update != null) { if (LaunchUpdated()) Close(); return; }
            Close();
        }
        void Finish() {
            if ((update == null && elevatedService.IsChecked == true) || (update != null && NeedsElevatedScreenServiceUpgrade())) {
                InstallElevatedScreenServiceBestEffort();
            }
            if (launch.IsChecked == true && !(update == null ? Open(Path.Combine(engine.Destination, "LinkShell.exe")) : LaunchUpdated())) return;
            Close();
        }
        static bool IsElevatedScreenServiceInstalled() {
            const uint ScManagerConnect = 0x0001;
            const uint ServiceQueryStatus = 0x0004;
            const int ErrorAccessDenied = 5;
            IntPtr scm = IntPtr.Zero;
            IntPtr svc = IntPtr.Zero;
            try {
                scm = OpenSCManagerW(null, null, ScManagerConnect);
                if (scm == IntPtr.Zero) return false;
                svc = OpenServiceW(scm, "LinkShellScreenService", ServiceQueryStatus);
                if (svc != IntPtr.Zero) return true;
                return Marshal.GetLastWin32Error() == ErrorAccessDenied;
            } catch {
                return false;
            } finally {
                if (svc != IntPtr.Zero) CloseServiceHandle(svc);
                if (scm != IntPtr.Zero) CloseServiceHandle(scm);
            }
        }
        static bool FilesIdentical(string first, string second) {
            try {
                var aInfo = new FileInfo(first);
                var bInfo = new FileInfo(second);
                if (!aInfo.Exists || !bInfo.Exists || aInfo.Length != bInfo.Length) return false;
                var bufA = new byte[65536];
                var bufB = new byte[65536];
                using (var sa = new FileStream(first, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var sb = new FileStream(second, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
                    for (;;) {
                        int readA = sa.Read(bufA, 0, bufA.Length);
                        int readB = sb.Read(bufB, 0, bufB.Length);
                        if (readA != readB) return false;
                        if (readA == 0) return true;
                        for (int i = 0; i < readA; i++) {
                            if (bufA[i] != bufB[i]) return false;
                        }
                    }
                }
            } catch {
                return false;
            }
        }
        bool NeedsElevatedScreenServiceUpgrade() {
            if (!IsElevatedScreenServiceInstalled()) return false;
            string helper = Path.Combine(engine.Destination, "LinkShell.Screen.exe");
            if (!File.Exists(helper)) return false;
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!String.IsNullOrEmpty(programFiles)) {
                string installedBinary = Path.Combine(programFiles, "LinkShell", "ScreenService", "LinkShell.Screen.exe");
                if (File.Exists(installedBinary) && FilesIdentical(helper, installedBinary)) return false;
            }
            return true;
        }
        static bool IsValidSidString(string value) {
            if (String.IsNullOrEmpty(value) || value.Length > 128 || !value.StartsWith("S-", StringComparison.Ordinal)) return false;
            for (int i = 2; i < value.Length; i++) {
                char c = value[i];
                if ((c < '0' || c > '9') && c != '-') return false;
            }
            return true;
        }
        static string QuoteCommandLineArg(string value) {
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < value.Length; i++) {
                char c = value[i];
                if (c == '\\') {
                    backslashes++;
                } else if (c == '"') {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                } else {
                    if (backslashes > 0) {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
        void InstallElevatedScreenServiceBestEffort() {
            try {
                string helper = Path.Combine(engine.Destination, "LinkShell.Screen.exe");
                if (!File.Exists(helper)) return;
                string sid;
                using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User != null ? identity.User.Value : "";
                if (!IsValidSidString(sid)) return;
                string home = (update != null && !String.IsNullOrEmpty(update.Home))
                    ? update.Home
                    : (Environment.GetEnvironmentVariable("LINKSHELL_HOME") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".linkshell"));
                if (String.IsNullOrWhiteSpace(home) || home.IndexOf('"') >= 0 || home.IndexOf('\0') >= 0 || home.IndexOf('\r') >= 0 || home.IndexOf('\n') >= 0) return;
                string trimmedHome = home.TrimEnd('\\');
                string normalizedHome = (trimmedHome.Length == 2 && trimmedHome[1] == ':')
                    ? (trimmedHome + "\\")
                    : (String.Equals(home, Path.GetPathRoot(home), StringComparison.OrdinalIgnoreCase) ? home : trimmedHome);
                var psi = new ProcessStartInfo(helper, "--install-service " + QuoteCommandLineArg(sid) + " " + QuoteCommandLineArg(normalizedHome)) {
                    UseShellExecute = true,
                    Verb = "runas",
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                using (var proc = Process.Start(psi)) {
                    if (proc != null) proc.WaitForExit(30000);
                }
            } catch { /* User may cancel UAC and enable the elevated service later in Settings. */ }
        }
        bool LaunchUpdated() {
            try { update.Launch(); return true; }
            catch (Exception error) { result.Text = "无法打开 LinkShell：" + error.Message; result.Foreground = Brush("Danger"); return false; }
        }
        bool Open(string path) {
            try { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); return true; }
            catch (Exception error) { result.Text = "安装已完成，但无法打开：" + error.Message; result.Foreground = Brush("Danger"); return false; }
        }
    }
}
