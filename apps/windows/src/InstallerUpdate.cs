using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace LinkShell.Windows {
    // The downloaded installer takes over only after its own window is ready and the desktop exits.
    internal sealed class InstallerUpdate : IDisposable {
        static InstallerUpdate() {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        }
        public readonly string Target, Home, Ready;
        readonly Process parent;
        bool announced;

        InstallerUpdate(string target, string home, string ready, Process waiting) {
            Target = target; Home = home; Ready = ready; parent = waiting;
        }

        internal static InstallerUpdate Parse(string[] args) {
            if (args.Length == 0) return null;
            if (args[0] != "--update") throw new ArgumentException(InstallerText.UnknownArguments);
            var values = new Dictionary<string, string>(StringComparer.Ordinal);
            for (int i = 1; i < args.Length; i += 2) {
                string key = args[i];
                if ((key != "--target" && key != "--home" && key != "--ready" && key != "--wait-pid") || i + 1 >= args.Length || values.ContainsKey(key)) throw new ArgumentException(InstallerText.ArgumentsIncompleteOrRepeated);
                values.Add(key, args[i + 1]);
            }
            if (values.Count != 4) throw new ArgumentException(InstallerText.ArgumentsIncomplete);
            int pid;
            if (!Int32.TryParse(values["--wait-pid"], out pid) || pid <= 0 || pid == Process.GetCurrentProcess().Id) throw new ArgumentException(InstallerText.InvalidProcessArgument);
            string target = Absolute(values["--target"]), home = Absolute(values["--home"]), ready = Absolute(values["--ready"]);
            if (String.Equals(target, Path.GetPathRoot(target), StringComparison.OrdinalIgnoreCase)) throw new ArgumentException(InstallerText.InvalidTarget);
            if (String.Equals(home, target, StringComparison.OrdinalIgnoreCase) || home.StartsWith(target + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new ArgumentException(InstallerText.DataInsideApp);
            foreach (string file in new[] { "LinkShell.exe", "resources/app/package.json", "LinkShell.Screen.exe", "standalone.json", "runtime/node.exe", "runtime/cli/dist/cli/src/index.js" }) {
                if (!File.Exists(Path.Combine(target, file))) throw new IOException(InstallerText.NotDesktopInstall(target));
            }
            EnsureDataOutsideBundle(target, home);
            string installer;
            using (var current = Process.GetCurrentProcess()) installer = ProcessImagePath(current);
            string installerDirectory = Path.GetDirectoryName(installer);
            if (Path.GetFileName(ready) != "ready" || File.Exists(ready) || !SameExistingEntry(Path.GetDirectoryName(ready), installerDirectory, true)) throw new ArgumentException(InstallerText.InvalidReadyFile);
            if (WithinDirectory(ResolvedDirectory(installerDirectory, false), ResolvedDirectory(target, false))) throw new ArgumentException(InstallerText.RunOutsideTarget);
            Process waiting = null;
            try {
                try { waiting = Process.GetProcessById(pid); }
                catch (ArgumentException) { }
                if (waiting != null) {
                    try {
                        if (!waiting.HasExited && !SameExistingEntry(ProcessImagePath(waiting), Path.Combine(target, "LinkShell.exe"), false)) throw new ArgumentException(InstallerText.ParentMismatch);
                    } catch (InvalidOperationException) {
                        if (!waiting.HasExited) throw;
                    }
                }
                return new InstallerUpdate(target, home, ready, waiting);
            } catch { if (waiting != null) waiting.Dispose(); throw; }
        }

        static string Absolute(string value) {
            if (String.IsNullOrWhiteSpace(value) || !Path.IsPathRooted(value) || value.IndexOf('"') >= 0 || value.IndexOf('\0') >= 0) throw new ArgumentException(InstallerText.PathNotAbsolute);
            bool drive = value.Length >= 3 && Char.IsLetter(value[0]) && value[1] == ':' && (value[2] == '\\' || value[2] == '/');
            if (!drive && !value.StartsWith(@"\\", StringComparison.Ordinal)) throw new ArgumentException(InstallerText.PathNotAbsolute);
            // .NET expands existing 8.3 names, unlike Node's path.resolve. The original home
            // spelling participates in the desktop scope and Host pipe name, so keep that spelling.
            var buffer = new StringBuilder(512);
            uint length = GetFullPathNameW(value, (uint)buffer.Capacity, buffer, IntPtr.Zero);
            if (length == 0) throw PathFailure(value, Marshal.GetLastWin32Error());
            if (length >= buffer.Capacity) {
                if (length > 32768) throw new ArgumentException(InstallerText.PathTooLong);
                buffer = new StringBuilder((int)length + 1);
                length = GetFullPathNameW(value, (uint)buffer.Capacity, buffer, IntPtr.Zero);
                if (length == 0) throw PathFailure(value, Marshal.GetLastWin32Error());
                if (length >= buffer.Capacity) throw new ArgumentException(InstallerText.PathChanged);
            }
            string full = buffer.ToString();
            return String.Equals(full, Path.GetPathRoot(full), StringComparison.OrdinalIgnoreCase) ? full : full.TrimEnd(Path.DirectorySeparatorChar);
        }

        [StructLayout(LayoutKind.Sequential)]
        struct HandleFileInformation {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
            public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out HandleFileInformation information);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern uint GetFileAttributesW(string name);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern uint GetFullPathNameW(string name, uint length, StringBuilder path, IntPtr filePart);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);

        static string ProcessImagePath(Process process) {
            // A new renderer may not yet have a module list. Its kernel image path is already
            // available and is bound to the process handle, including while it is starting.
            var buffer = new StringBuilder(512);
            uint length = (uint)buffer.Capacity;
            if (QueryFullProcessImageNameW(process.Handle, 0, buffer, ref length)) return buffer.ToString();
            int error = Marshal.GetLastWin32Error();
            if (error == 122) {
                buffer = new StringBuilder(32768); length = (uint)buffer.Capacity;
                if (QueryFullProcessImageNameW(process.Handle, 0, buffer, ref length)) return buffer.ToString();
                error = Marshal.GetLastWin32Error();
            }
            if (process.HasExited) throw new InvalidOperationException(InstallerText.ProcessExited);
            throw new IOException(InstallerText.CannotVerifyProcess(new Win32Exception(error).Message));
        }

        static bool SameExistingEntry(string first, string second, bool directory) {
            var a = EntryInformation(first, directory);
            var b = EntryInformation(second, directory);
            // The same executable/directory may arrive through long names, 8.3 names or a junction.
            return a.VolumeSerialNumber == b.VolumeSerialNumber && a.FileIndexHigh == b.FileIndexHigh && a.FileIndexLow == b.FileIndexLow;
        }

        static HandleFileInformation EntryInformation(string path, bool directory) {
            using (var handle = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw PathFailure(path, Marshal.GetLastWin32Error());
                HandleFileInformation information;
                if (!GetFileInformationByHandle(handle, out information)) throw PathFailure(path, Marshal.GetLastWin32Error());
                if (((information.Attributes & 0x10) != 0) != directory) throw new IOException(InstallerText.PathTypeMismatch(path));
                return information;
            }
        }

        static bool WithinDirectory(string path, string directory) {
            return String.Equals(path, directory, StringComparison.OrdinalIgnoreCase) || path.StartsWith(directory.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
        }

        static void EnsureDataOutsideBundle(string target, string home) {
            string realTarget = ResolvedDirectory(target, false), realHome = ResolvedDirectory(home, true);
            if (String.Equals(realTarget, Path.GetPathRoot(realTarget), StringComparison.OrdinalIgnoreCase)) throw new ArgumentException(InstallerText.TargetIsDriveRoot);
            if (WithinDirectory(realHome, realTarget)) throw new ArgumentException(InstallerText.DataActuallyInsideApp);
        }

        static string ResolvedDirectory(string path, bool allowMissingTail) {
            var tail = new List<string>();
            string candidate = path;
            while (true) {
                // Follow junctions in every ancestor. A lexical check can otherwise approve a data
                // directory which the install transaction will rename and remove with the old bundle.
                using (var handle = CreateFileW(candidate, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
                    if (!handle.IsInvalid) {
                        HandleFileInformation information;
                        if (!GetFileInformationByHandle(handle, out information)) throw PathFailure(candidate, Marshal.GetLastWin32Error());
                        if ((information.Attributes & 0x10) == 0) throw new IOException(InstallerText.NotDirectory(candidate));
                        var buffer = new StringBuilder(512);
                        uint size = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
                        if (size == 0) throw PathFailure(candidate, Marshal.GetLastWin32Error());
                        if (size >= buffer.Capacity) {
                            if (size > 32768) throw new IOException(InstallerText.ResolveTooLong);
                            buffer = new StringBuilder((int)size + 1);
                            size = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
                            if (size == 0) throw PathFailure(candidate, Marshal.GetLastWin32Error());
                            if (size >= buffer.Capacity) throw new IOException(InstallerText.ResolveChanged);
                        }
                        string resolved = buffer.ToString();
                        if (resolved.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) resolved = @"\\" + resolved.Substring(8);
                        else if (resolved.StartsWith(@"\\?\", StringComparison.Ordinal) && resolved.Length >= 6 && resolved[5] == ':') resolved = resolved.Substring(4);
                        for (int i = tail.Count - 1; i >= 0; i--) resolved = Path.Combine(resolved, tail[i]);
                        return String.Equals(resolved, Path.GetPathRoot(resolved), StringComparison.OrdinalIgnoreCase) ? resolved : resolved.TrimEnd('\\');
                    }
                    int error = Marshal.GetLastWin32Error();
                    if (!allowMissingTail || (error != 2 && error != 3)) throw PathFailure(candidate, error);
                    uint attributes = GetFileAttributesW(candidate);
                    int attributesError = Marshal.GetLastWin32Error();
                    // An existing but unresolvable junction is not a missing data-directory suffix.
                    if (attributes != UInt32.MaxValue || (attributesError != 2 && attributesError != 3)) throw PathFailure(candidate, attributes == UInt32.MaxValue ? attributesError : error);
                }
                string ancestor = Path.GetDirectoryName(candidate);
                if (String.IsNullOrEmpty(ancestor) || String.Equals(ancestor, candidate, StringComparison.OrdinalIgnoreCase)) throw new IOException(InstallerText.CannotResolve(path));
                tail.Add(Path.GetFileName(candidate));
                candidate = ancestor;
            }
        }

        static IOException PathFailure(string path, int error) { return new IOException(InstallerText.CannotResolve(path) + "\n" + new Win32Exception(error).Message); }

        internal void ValidatePaths() { EnsureDataOutsideBundle(Target, Home); }

        internal void AnnounceReady() {
            if (announced) return;
            ValidatePaths();
            using (var output = new FileStream(Ready, FileMode.CreateNew, FileAccess.Write, FileShare.Read)) {
                byte[] bytes = Encoding.ASCII.GetBytes(Process.GetCurrentProcess().Id.ToString());
                output.Write(bytes, 0, bytes.Length);
                output.Flush(true);
            }
            announced = true;
        }

        internal void WaitForDesktopExit(CancellationToken cancellation) {
            var elapsed = Stopwatch.StartNew();
            while (parent != null && !parent.HasExited) {
                cancellation.ThrowIfCancellationRequested();
                if (elapsed.ElapsedMilliseconds >= 60000) throw new TimeoutException(InstallerText.DesktopNotQuit);
                parent.WaitForExit(200);
            }
            // Chromium's renderer/GPU children and Electron's native viewer (`LinkShell.Viewer.exe`) can
            // outlive the main process briefly and still hold the bundle. Host-owned helpers
            // (`LinkShell.Media.exe`, `LinkShell.Screen.exe`) intentionally remain alive under `node.exe`
            // until `InstallerEngine` runs `prepare-update` + `ReleaseTargetHelpers`.
            while (DesktopRunning()) {
                cancellation.ThrowIfCancellationRequested();
                if (elapsed.ElapsedMilliseconds >= 60000) throw new TimeoutException(InstallerText.WindowProcessesNotQuit);
                cancellation.WaitHandle.WaitOne(200);
            }
            cancellation.ThrowIfCancellationRequested();
            ValidatePaths();
        }

        internal static bool IsProtectedScreenServicePath(string imagePath) {
            if (String.IsNullOrEmpty(imagePath)) return false;
            string normalized = imagePath.Replace('/', '\\');
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!String.IsNullOrEmpty(programFiles)) {
                string protectedBinary = Path.Combine(programFiles, "LinkShell", "ScreenService", "LinkShell.Screen.exe");
                if (String.Equals(normalized, protectedBinary, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return normalized.IndexOf(@"\LinkShell\ScreenService\LinkShell.Screen.exe", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        bool DesktopRunning() {
            string[] names = new[] { "LinkShell", "LinkShell.Viewer" };
            string[] files = new[] { "LinkShell.exe", "LinkShell.Viewer.exe" };
            for (int i = 0; i < names.Length; i++) {
                string expectedBinary = Path.Combine(Target, files[i]);
                if (!File.Exists(expectedBinary)) continue;
                foreach (var process in Process.GetProcessesByName(names[i])) {
                    using (process) {
                        try {
                            if (process.HasExited) continue;
                            string imagePath = ProcessImagePath(process);
                            if (IsProtectedScreenServicePath(imagePath)) continue;
                            if (SameExistingEntry(imagePath, expectedBinary, false)) return true;
                        } catch (InvalidOperationException) { if (!process.HasExited) throw; }
                        catch (Win32Exception) { }
                    }
                }
            }
            return false;
        }

        internal void Launch() {
            var start = new ProcessStartInfo(Path.Combine(Target, "LinkShell.exe"), "--home " + Quote(Home)) { UseShellExecute = false, WorkingDirectory = Target };
            start.EnvironmentVariables["LINKSHELL_HOME"] = Home;
            using (var process = Process.Start(start)) { if (process == null) throw new IOException(InstallerText.LaunchFailed); }
        }

        // Windows doubles backslashes before the closing quote, including a home at a drive root.
        static string Quote(string value) { return "\"" + value.TrimEnd('\\') + new string('\\', 2 * (value.Length - value.TrimEnd('\\').Length)) + "\""; }
        public void Dispose() { if (parent != null) parent.Dispose(); }
    }
}
