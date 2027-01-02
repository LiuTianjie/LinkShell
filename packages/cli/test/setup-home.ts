import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs before any module under test is imported, so every default home (daemon.ts, auth.ts, the host package)
// resolves to a throwaway directory. Without it a helper called without `home` signals the developer's real host.
// /tmp keeps run/host.sock under the 104-byte unix socket limit.
const base = process.platform === "win32" ? tmpdir() : "/tmp";
process.env.LINKSHELL_HOME = mkdtempSync(join(base, "lsh-test-"));
