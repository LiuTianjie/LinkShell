using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8", FrameworkDisplayName = ".NET Framework 4.8")]

namespace LinkShell.Windows {
    internal sealed class InstallProgress {
        public readonly int Percent;
        public readonly string Stage, Detail;
        public InstallProgress(int percent, string stage, string detail) { Percent = percent; Stage = stage; Detail = detail; }
    }

    // UI and tests share the same extraction and replacement transaction.
    internal sealed class InstallerEngine {
        static InstallerEngine() {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        }
        public readonly string Destination;
        readonly Func<Stream> payload;
        readonly Action<string, string> runCli;
        readonly Action<string> shortcut, checkRunning;

        public InstallerEngine(string destination, Func<Stream> archive, Action<string, string> cli = null, Action<string> createShortcut = null, Action<string> running = null, string home = null) {
            Destination = Path.GetFullPath(destination).TrimEnd(Path.DirectorySeparatorChar);
            payload = archive; runCli = cli ?? ((root, action) => RunCli(root, action, home)); shortcut = createShortcut ?? (root => CreateShortcut(root, home)); checkRunning = running ?? CheckRunning;
        }

        public void Install(IProgress<InstallProgress> progress, CancellationToken token, Action enterCommit) {
            // Stage beside the destination, so directory renames stay on the same volume.
            string scratch = Destination + ".install-" + Guid.NewGuid().ToString("N");
            string backup = Destination + ".previous-" + Guid.NewGuid().ToString("N");
            bool replacing = false, prepared = false;
            try {
                CheckDestination(); checkRunning(Destination); token.ThrowIfCancellationRequested();
                Report(progress, 2, "检查安装环境", "正在检查文件和磁盘空间…");
                using (var stream = payload()) {
                    if (stream == null) throw new InvalidDataException("安装文件缺失，请重新下载安装包。");
                    using (var zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
                        foreach (var entry in zip.Entries) SafePath(scratch, entry.FullName);
                        long total = zip.Entries.Sum(entry => entry.Length);
                        if (new DriveInfo(Path.GetPathRoot(Destination)).AvailableFreeSpace < total + 16 * 1024 * 1024) throw new IOException("磁盘空间不足，请释放至少 " + Megabytes(total + 16 * 1024 * 1024) + " MB 空间后重试。");
                        Directory.CreateDirectory(IOPath(scratch));
                        Extract(zip, scratch, total, progress, token);
                    }
                }
                foreach (string file in new[] { "LinkShell.exe", "resources/app/package.json", "LinkShell.Screen.exe", "LinkShell.Media.exe", "standalone.json", "runtime/node.exe", "runtime/cli/dist/cli/src/index.js" }) {
                    if (!File.Exists(IOPath(Path.Combine(scratch, file)))) throw new InvalidDataException("安装包不完整，缺少 " + file + "。请重新下载安装包。");
                }
                token.ThrowIfCancellationRequested();
                CheckDestination(); checkRunning(Destination);
                replacing = File.Exists(Path.Combine(Destination, "standalone.json"));
                enterCommit();
                Report(progress, 88, replacing ? "准备更新后台服务" : "写入应用", replacing ? "保存服务状态、机器身份和设备配对…" : "正在写入 LinkShell…");
                try {
                    if (replacing) {
                        prepared = true;
                        runCli(Destination, "prepare-update");
                        ReleaseTargetHelpers(Destination);
                        MoveBundle(Destination, backup);
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(Destination));
                    MoveBundle(scratch, Destination);
                    Report(progress, 94, "恢复后台服务", replacing ? "检查服务恢复与配对信息…" : "正在完成安装…");
                    if (replacing) runCli(Destination, "recover-update");
                } catch (Exception installError) {
                    Report(progress, 94, "正在恢复原有安装", "请保持窗口打开…");
                    try {
                        if (Directory.Exists(backup)) {
                            if (Directory.Exists(Destination)) {
                                // Prefer the known-good backup CLI so a broken new node.exe or AV block
                                // never aborts restoring the backup bundle. ReleaseTargetHelpers sweeps
                                // any lingering processes locked inside Destination regardless.
                                try {
                                    runCli(backup, "stop-update-host");
                                } catch (Exception) {
                                    try { runCli(Destination, "stop-update-host"); } catch (Exception) { }
                                }
                                try { ReleaseTargetHelpers(Destination); } catch (Exception) { }
                                MoveBundle(Destination, Destination + ".failed-" + Guid.NewGuid().ToString("N"));
                            }
                            RestoreBackup(backup, Destination);
                        }
                        if (prepared) runCli(Destination, "recover-update");
                    } catch (Exception recoveryError) {
                        throw new IOException("安装失败，自动恢复未完成。请保留安装目录和旁边的 previous / failed 副本。\n安装：" + installError.Message + "\n恢复：" + recoveryError.Message, installError);
                    }
                    throw new IOException((prepared ? "更新失败，已恢复原有安装。\n" : "安装失败。\n") + installError.Message, installError);
                }
                // The new bundle's CLI has run, so no rollback needs the old copies. Each one is a whole app.
                RemoveOldBundles(progress);
                Report(progress, 98, "创建开始菜单入口", "正在添加 LinkShell 快捷方式…");
                try { shortcut(Destination); }
                catch (Exception error) { throw new IOException("应用文件已安装，但无法创建开始菜单入口。可从安装目录运行 LinkShell.exe，或重试安装。\n" + error.Message, error); }
                Report(progress, 100, "安装完成", "已创建开始菜单快捷方式");
            } finally {
                if (Directory.Exists(IOPath(scratch))) {
                    try { RetryFileOperation(() => Directory.Delete(IOPath(scratch), true)); }
                    catch (Exception) { /* Best-effort scratch cleanup must never mask the install error. */ }
                }
            }
        }

        void CheckDestination() {
            if (Directory.Exists(Destination) && !File.Exists(Path.Combine(Destination, "standalone.json"))) throw new IOException("目标目录已存在且不属于 LinkShell，请先检查：" + Destination);
            if (File.Exists(Destination)) throw new IOException("安装位置被同名文件占用：" + Destination);
        }
        void RemoveOldBundles(IProgress<InstallProgress> progress) {
            string prefix = Path.GetFileName(Destination);
            DirectoryInfo[] old;
            try {
                old = new DirectoryInfo(IOPath(Path.GetDirectoryName(Destination))).GetDirectories(prefix + ".*")
                    .Where(directory => OldBundle(directory.Name, prefix) && (directory.Attributes & FileAttributes.ReparsePoint) == 0).ToArray();
            } catch (IOException) { return; } catch (UnauthorizedAccessException) { return; }
            if (old.Length == 0) return;
            Report(progress, 96, "清理旧版本", "正在删除上一版本的文件…");
            foreach (var directory in old) {
                // A file something still holds keeps its copy; the next install tries again.
                try { RetryFileOperation(() => Directory.Delete(directory.FullName, true)); }
                catch (IOException) {} catch (UnauthorizedAccessException) {}
            }
        }
        static bool OldBundle(string name, string prefix) {
            foreach (string kind in new[] { ".previous-", ".failed-" }) {
                string head = prefix + kind;
                if (name.Length == head.Length + 32 && name.StartsWith(head, StringComparison.OrdinalIgnoreCase) && name.Substring(head.Length).All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return true;
            }
            return false;
        }
        static void RestoreBackup(string backup, string destination) {
            try { MoveBundle(backup, destination); return; }
            catch (IOException error) { if (!TransientFileError(error)) throw; }
            catch (UnauthorizedAccessException error) { if (!TransientFileError(error)) throw; }
            // A scanner or a process using the known-good CLI can hold the directory against
            // renaming while the files remain readable. Keep the original until recovery succeeds.
            string staged = destination + ".install-" + Guid.NewGuid().ToString("N");
            try { CopyBackup(IOPath(backup), IOPath(staged)); MoveBundle(staged, destination); }
            finally { if (Directory.Exists(IOPath(staged))) { try { Directory.Delete(IOPath(staged), true); } catch (IOException) {} catch (UnauthorizedAccessException) {} } }
        }
        static void CopyBackup(string source, string dest) {
            if ((File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0) throw new IOException("无法恢复包含重解析点的备份目录。");
            Directory.CreateDirectory(dest);
            foreach (var item in new DirectoryInfo(source).EnumerateFileSystemInfos()) {
                if ((item.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("无法恢复包含重解析点的备份目录。");
                string output = Path.Combine(dest, item.Name);
                if ((item.Attributes & FileAttributes.Directory) != 0) CopyBackup(item.FullName, output);
                else File.Copy(item.FullName, output, false);
            }
        }
        static void MoveBundle(string source, string destination) { RetryFileOperation(() => Directory.Move(IOPath(source), IOPath(destination))); }
        static string IOPath(string path) {
            // Extended paths work without changing the machine-wide long-path policy.
            if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) return path;
            return path.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + Path.GetFullPath(path);
        }
        static void RetryFileOperation(Action action) {
            // Scanners can briefly hold a freshly extracted executable after its stream closes.
            for (int attempt = 0; ; attempt++) {
                try { action(); return; }
                catch (IOException error) { if (attempt >= 5 || !TransientFileError(error)) throw; }
                catch (UnauthorizedAccessException error) { if (attempt >= 5 || !TransientFileError(error)) throw; }
                Thread.Sleep(100 * (attempt + 1));
            }
        }
        static bool TransientFileError(Exception error) { int code = error.HResult & 0xffff; return code == 5 || code == 32 || code == 33; }
        static string SafePath(string root, string entry) {
            string path = Path.GetFullPath(Path.Combine(root, entry));
            if (!path.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) && !String.Equals(path.TrimEnd(Path.DirectorySeparatorChar), root, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("安装包包含无效的文件路径。");
            return path;
        }
        static string Megabytes(long bytes) { return (bytes / 1048576d).ToString("0.0"); }
        static void Report(IProgress<InstallProgress> progress, int value, string stage, string detail) { progress.Report(new InstallProgress(value, stage, detail)); }
        static void Extract(ZipArchive zip, string root, long total, IProgress<InstallProgress> progress, CancellationToken token) {
            long done = 0; int files = 0, count = zip.Entries.Count(entry => !entry.FullName.EndsWith("/"));
            var clock = Stopwatch.StartNew(); long last = -100; var buffer = new byte[131072];
            foreach (var entry in zip.Entries) {
                token.ThrowIfCancellationRequested();
                string path = SafePath(root, entry.FullName);
                if (entry.FullName.EndsWith("/")) { Directory.CreateDirectory(IOPath(path)); continue; }
                Directory.CreateDirectory(IOPath(Path.GetDirectoryName(path)));
                using (var input = entry.Open()) using (var output = new FileStream(IOPath(path), FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    int read;
                    while ((read = input.Read(buffer, 0, buffer.Length)) != 0) {
                        token.ThrowIfCancellationRequested(); output.Write(buffer, 0, read); done += read;
                        if (clock.ElapsedMilliseconds - last >= 80) {
                            last = clock.ElapsedMilliseconds;
                            Report(progress, 5 + (int)(80d * done / Math.Max(1, total)), "正在解压安装文件", Megabytes(done) + " / " + Megabytes(total) + " MB  ·  " + files + " / " + count + " 个文件  ·  " + Path.GetFileName(path));
                        }
                    }
                }
                files++;
            }
            Report(progress, 85, "文件解压完成", Megabytes(done) + " MB  ·  " + files + " 个文件");
        }
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int length);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);

        static string TryQueryProcessPath(Process process) {
            const uint ProcessQueryLimitedInformation = 0x1000;
            IntPtr handle = IntPtr.Zero;
            try {
                handle = OpenProcess(ProcessQueryLimitedInformation, false, unchecked((uint)process.Id));
                if (handle != IntPtr.Zero) {
                    int capacity = 1024;
                    var buffer = new StringBuilder(capacity);
                    if (QueryFullProcessImageNameW(handle, 0, buffer, ref capacity)) return buffer.ToString();
                }
            } catch (Win32Exception) {
            } catch (InvalidOperationException) {
            } finally {
                if (handle != IntPtr.Zero) CloseHandle(handle);
            }
            try {
                if (!process.HasExited) return process.MainModule.FileName;
            } catch (Win32Exception) {
            } catch (InvalidOperationException) {
            } catch (UnauthorizedAccessException) {
            }
            return null;
        }

        static bool IsProtectedScreenServicePath(string imagePath) {
            if (String.IsNullOrEmpty(imagePath)) return false;
            string normalized = imagePath.Replace('/', '\\');
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!String.IsNullOrEmpty(programFiles)) {
                string protectedBinary = Path.Combine(programFiles, "LinkShell", "ScreenService", "LinkShell.Screen.exe");
                if (String.Equals(normalized, protectedBinary, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return normalized.IndexOf(@"\LinkShell\ScreenService\LinkShell.Screen.exe", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        /// <summary>
        /// Sweeps any remaining user-session helper processes locked inside <paramref name="root"/>
        /// right before bundle replacement, while strictly excluding the elevated LocalSystem ScreenService.
        /// </summary>
        static void ReleaseTargetHelpers(string root) {
            string normalizedRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            int selfPid = Process.GetCurrentProcess().Id;
            string[] names = new[] { "LinkShell.Media", "LinkShell.Screen", "LinkShell.Viewer", "node" };
            foreach (string name in names) {
                foreach (var process in Process.GetProcessesByName(name)) {
                    try {
                        if (process.Id == selfPid || process.HasExited) continue;
                        string imagePath = TryQueryProcessPath(process);
                        if (String.IsNullOrEmpty(imagePath) || IsProtectedScreenServicePath(imagePath)) continue;
                        string fullImage = Path.GetFullPath(imagePath);
                        if (!fullImage.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase)) continue;
                        if (!process.WaitForExit(1500)) {
                            try { process.Kill(); process.WaitForExit(3000); }
                            catch (Win32Exception) { }
                            catch (InvalidOperationException) { }
                        }
                    } catch (Win32Exception) {
                    } catch (InvalidOperationException) {
                    } finally { process.Dispose(); }
                }
            }
        }

        static void CheckRunning(string root) {
            string target = Path.GetFullPath(Path.Combine(root, "LinkShell.exe"));
            foreach (var process in Process.GetProcessesByName("LinkShell")) {
                try {
                    string imagePath = TryQueryProcessPath(process);
                    if (!String.IsNullOrEmpty(imagePath) && String.Equals(Path.GetFullPath(imagePath), target, StringComparison.OrdinalIgnoreCase)) {
                        throw new IOException("LinkShell 界面仍在运行。请先从系统托盘退出，再点击重试安装。");
                    }
                } catch (Win32Exception) {
                } catch (InvalidOperationException) {
                } finally { process.Dispose(); }
            }
        }
        static void CreateShortcut(string root, string home) {
            CreateShortcutAt(root, Environment.GetFolderPath(Environment.SpecialFolder.Programs), home);
        }

        // Keep the native IShellLinkW vtable order. HRESULTs become exceptions rather than
        // being preserved as ignored return values, and every string uses the Unicode API.
        [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellLinkW {
            void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, IntPtr findData, uint flags);
            void GetIDList(out IntPtr pidl);
            void SetIDList(IntPtr pidl);
            void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder description, int length);
            void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string description);
            void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder directory, int length);
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
            void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder arguments, int length);
            void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string arguments);
            void GetHotkey(out ushort hotkey);
            void SetHotkey(ushort hotkey);
            void GetShowCmd(out int command);
            void SetShowCmd(int command);
            void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, out int index);
            void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
            void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
            void Resolve(IntPtr window, uint flags);
            void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
        }

        internal static void CreateShortcutAt(string root, string directory, string home = null) {
            Directory.CreateDirectory(directory);
            string shortcutPath = Path.Combine(directory, "LinkShell.lnk");
            object link = null;
            string step = "加载 Windows 快捷方式组件";
            try {
                link = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"), true));
                var shortcut = (IShellLinkW)link;
                var file = (System.Runtime.InteropServices.ComTypes.IPersistFile)link;
                if (File.Exists(shortcutPath)) {
                    // Preserve options this install does not change, as the previous shortcut writer did.
                    step = "读取已有开始菜单快捷方式";
                    file.Load(shortcutPath, 0);
                }
                step = "设置快捷方式目标";
                shortcut.SetPath(Path.Combine(root, "LinkShell.exe"));
                step = "设置快捷方式工作目录";
                shortcut.SetWorkingDirectory(root);
                if (home != null) {
                    step = "设置快捷方式启动参数";
                    shortcut.SetArguments("--home " + Quote(home));
                }
                step = "保存开始菜单快捷方式";
                file.Save(shortcutPath, true);
            } catch (Exception error) {
                // Keep the native operation and HRESULT even when COM activation wraps its exception.
                Exception cause = error;
                while (cause is TargetInvocationException && cause.InnerException != null) cause = cause.InnerException;
                throw new IOException(step + "失败（0x" + cause.HResult.ToString("X8") + "）：" + cause.Message, cause);
            } finally { if (link != null) Marshal.FinalReleaseComObject(link); }
        }
        static string Quote(string value) { return "\"" + value.TrimEnd('\\') + new string('\\', 2 * (value.Length - value.TrimEnd('\\').Length)) + "\""; }
        static void RunCli(string root, string action, string home) {
            var start = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "\"" + Path.Combine(root, "runtime", "cli", "dist", "cli", "src", "index.js") + "\" desktop --action " + action) {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            start.EnvironmentVariables["LINKSHELL_APP_BUNDLE"] = root;
            start.EnvironmentVariables["LINKSHELL_WINDOWS_HELPER"] = Path.Combine(root, "LinkShell.Screen.exe");
            start.EnvironmentVariables["LINKSHELL_WINDOWS_MEDIA"] = Path.Combine(root, "LinkShell.Media.exe");
            start.EnvironmentVariables["LINKSHELL_WINDOWS_VIEWER"] = Path.Combine(root, "LinkShell.Viewer.exe");
            if (home != null) start.EnvironmentVariables["LINKSHELL_HOME"] = home;
            using (var child = Process.Start(start)) {
                var output = child.StandardOutput.ReadToEndAsync(); var errors = child.StandardError.ReadToEndAsync();
                if (!child.WaitForExit(90000)) { child.Kill(); child.WaitForExit(); throw new TimeoutException("停止或恢复后台服务超时，请检查服务状态。"); }
                if (child.ExitCode != 0) throw new IOException(output.Result + errors.Result);
            }
        }
    }
}
