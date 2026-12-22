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
                        if (!created) { MessageBox.Show(InstallerText.AnotherInstaller, InstallerText.SetupTitle); return 1; }
                        var destination = update == null ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "LinkShell") : update.Target;
                        var engine = new InstallerEngine(destination, () => Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"), home: update == null ? null : update.Home);
                        var window = new InstallerWindow(engine, update);
                        new Application().Run(window);
                        return window.ExitCode;
                    }
                }
            } catch (Exception error) { MessageBox.Show(InstallerText.CannotOpenInstaller(error.Message), InstallerText.SetupTitle, MessageBoxButton.OK, MessageBoxImage.Error); return 1; }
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
            Title = InstallerText.SetupTitle;
            // A 1366×768 screen at 125 % leaves about 576 px of work area. The window stays inside it;
            // the body scrolls instead, and the buttons in the footer row stay visible.
            Width = 660; Height = 590; MaxHeight = Math.Max(360, SystemParameters.WorkArea.Height - 16); ResizeMode = ResizeMode.NoResize;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            Language = XmlLanguage.GetLanguage(InstallerText.Culture);
            FontFamily = new FontFamily(InstallerText.Font); FontSize = 13;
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
            var name = new StackPanel(); name.Children.Add(Label("LinkShell", 20, true)); name.Children.Add(Label(InstallerText.Edition(version), 12, false, "Secondary")); brand.Children.Add(name); root.Children.Add(brand);
            var body = new StackPanel(); var bodyScroll = new ScrollViewer { Content = body, Padding = new Thickness(0, 0, 6, 0) }; Grid.SetRow(bodyScroll, 1); root.Children.Add(bodyScroll);
            heading = Label(InstallerText.ReadyHeading, 24, true); body.Children.Add(heading);
            description = Label(InstallerText.ReadyDescription, 13, false, "Secondary"); description.Margin = new Thickness(0, 10, 0, 22); body.Children.Add(description);
            var path = new StackPanel(); path.Children.Add(Label(InstallerText.Location, 12, false, "Secondary"));
            var focusStyle = CreateFocusVisualStyle();
            var location = new TextBox { Text = engine.Destination, IsReadOnly = true, BorderThickness = new Thickness(0), Background = Brushes.Transparent, Padding = new Thickness(0), Margin = new Thickness(0, 8, 0, 0), TextWrapping = TextWrapping.Wrap, FocusVisualStyle = focusStyle }; AutomationProperties.SetName(location, InstallerText.Location); path.Children.Add(location);
            body.Children.Add(new Border { Child = path, Background = Brush("Sidebar"), BorderBrush = Brush("Line"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(8), Padding = new Thickness(18), Margin = new Thickness(0, 0, 0, 18) });
            var status = new StackPanel(); var row = new DockPanel();
            percent = Label("0%", 13, true, "Accent"); DockPanel.SetDock(percent, Dock.Right); row.Children.Add(percent);
            stage = Label(InstallerText.StageReady, 13); row.Children.Add(stage); status.Children.Add(row);
            progress = new ProgressBar { Minimum = 0, Maximum = 100, Height = 7, Margin = new Thickness(0, 14, 0, 12), Foreground = Brush("AccentFill"), Background = Brush("Line"), BorderThickness = new Thickness(0) };
            progress.Template = (ControlTemplate)XamlReader.Parse("<ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' TargetType='ProgressBar'><Grid><Border x:Name='PART_Track' CornerRadius='3' Background='{TemplateBinding Background}'/><Border x:Name='PART_Indicator' HorizontalAlignment='Left' CornerRadius='3' Background='{TemplateBinding Foreground}'/></Grid></ControlTemplate>");
            AutomationProperties.SetName(progress, InstallerText.ProgressName); status.Children.Add(progress);
            detail = Label("", 12, false, "Secondary"); detail.TextWrapping = TextWrapping.NoWrap; detail.TextTrimming = TextTrimming.CharacterEllipsis; status.Children.Add(detail);
            progressCard = new Border { Child = status, Visibility = Visibility.Collapsed, Margin = new Thickness(0, 0, 0, 16) }; body.Children.Add(progressCard);
            result = Label(InstallerText.Notice, 12, false, "Secondary"); result.LineHeight = 21; body.Children.Add(result);
            launch = new CheckBox { Content = InstallerText.LaunchWhenDone, IsChecked = true, Margin = new Thickness(0, 16, 0, 0), Visibility = Visibility.Collapsed, FocusVisualStyle = focusStyle }; body.Children.Add(launch);
            elevatedService = new CheckBox { Content = InstallerText.ElevatedService, IsChecked = true, Margin = new Thickness(0, 10, 0, 0), Visibility = Visibility.Collapsed, FocusVisualStyle = focusStyle }; body.Children.Add(elevatedService);
            var footer = new StackPanel(); Grid.SetRow(footer, 2); root.Children.Add(footer);
            footer.Children.Add(new Border { Height = 1, Background = Brush("Line"), Margin = new Thickness(0, 18, 0, 18) });
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
            secondary = new Button { Content = InstallerText.Cancel, MinWidth = 90, Margin = new Thickness(0, 0, 12, 0), FocusVisualStyle = focusStyle }; secondary.Click += (s, e) => CancelOrClose(); buttons.Children.Add(secondary);
            // Colours come from the style: local values would override its hover and disabled triggers.
            primary = new Button { Content = InstallerText.Install, MinWidth = 124, Style = (Style)FindResource("PrimaryButton"), IsDefault = true, FocusVisualStyle = focusStyle }; primary.Click += async (s, e) => { if (installed) Finish(); else await BeginInstall(); }; buttons.Children.Add(primary); footer.Children.Add(buttons);
            Content = root;
            SourceInitialized += (s, e) => { int value = 1; try { DwmSetWindowAttribute(new WindowInteropHelper(this).Handle, 20, ref value, 4); } catch (DllNotFoundException) {} };
            Closing += (s, e) => { if (working) { e.Cancel = true; CancelOrClose(); } };
            if (update != null) {
                Title = InstallerText.UpdateTitle;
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
            heading.Text = InstallerText.InstallingHeading; description.Text = InstallerText.InstallingDescription;
            progressCard.Visibility = Visibility.Visible; progress.Value = 0; percent.Text = "0%";
            stage.Text = InstallerText.StageChecking; detail.Text = InstallerText.DetailPreparingFiles;
            result.Text = InstallerText.SafeToCancel; result.Foreground = Brush("Secondary");
            primary.Content = InstallerText.Installing; primary.IsEnabled = false; secondary.Content = InstallerText.CancelInstall; secondary.IsEnabled = true;
            try {
                if (update != null) {
                    heading.Text = InstallerText.UpdatingHeading; description.Text = InstallerText.UpdatingDescription;
                    stage.Text = InstallerText.StageWaitingExit; detail.Text = InstallerText.DetailSavedDataKept;
                    result.Text = InstallerText.WaitingWorkspace;
                    update.AnnounceReady();
                    await Task.Run(() => update.WaitForDesktopExit(cancellation.Token));
                    stage.Text = InstallerText.StageChecking; detail.Text = InstallerText.DetailPreparingFiles;
                    result.Text = InstallerText.SafeToCancel;
                }
                var updates = new Progress<InstallProgress>(value => {
                    progress.Value = value.Percent; percent.Text = value.Percent + "%"; stage.Text = value.Stage; detail.Text = value.Detail;
                });
                await Task.Run(() => engine.Install(updates, cancellation.Token, () => Dispatcher.Invoke(new Action(() => {
                    cancellation.Token.ThrowIfCancellationRequested();
                    if (update != null) update.ValidatePaths();
                    committing = true; secondary.IsEnabled = false;
                    result.Text = InstallerText.Committing;
                }))));
                installed = true; progress.Value = 100; percent.Text = "100%"; stage.Text = InstallerText.StageDone; detail.Text = InstallerText.DetailShortcutCreated;
                heading.Text = InstallerText.DoneHeading; description.Text = InstallerText.DoneDescription;
                result.Text = InstallerText.DataKept;
                primary.Content = InstallerText.Finish; secondary.Content = InstallerText.OpenFolder; secondary.IsEnabled = true; launch.Visibility = Visibility.Visible;
                if (update == null) elevatedService.Visibility = Visibility.Visible;
            } catch (OperationCanceledException) {
                ExitCode = 0; heading.Text = InstallerText.CanceledHeading; description.Text = InstallerText.CanceledDescription;
                stage.Text = InstallerText.StageCanceled; detail.Text = ""; result.Text = InstallerText.StartAgainAnytime;
                primary.Content = update == null ? InstallerText.InstallAgain : InstallerText.RetryUpdate; secondary.Content = update == null ? InstallerText.Close : InstallerText.Reopen; secondary.IsEnabled = true;
            } catch (Exception error) {
                ExitCode = 1; heading.Text = InstallerText.FailedHeading; description.Text = InstallerText.FailedDescription;
                stage.Text = InstallerText.StageFailed; detail.Text = ""; result.Text = error.Message; result.Foreground = Brush("Danger");
                primary.Content = update == null ? InstallerText.RetryInstall : InstallerText.RetryUpdate; secondary.Content = update == null ? InstallerText.Close : InstallerText.Reopen; secondary.IsEnabled = true;
            } finally { working = false; committing = false; primary.IsEnabled = true; cancellation.Dispose(); cancellation = null; }
            if (installed && update != null) Finish();
        }
        void CancelOrClose() {
            if (working) { if (!committing) { cancellation.Cancel(); secondary.IsEnabled = false; result.Text = InstallerText.Canceling; } return; }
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
            catch (Exception error) { result.Text = InstallerText.CannotOpenLinkShell(error.Message); result.Foreground = Brush("Danger"); return false; }
        }
        bool Open(string path) {
            try { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); return true; }
            catch (Exception error) { result.Text = InstallerText.InstalledButCannotOpen(error.Message); result.Foreground = Brush("Danger"); return false; }
        }
    }
}
