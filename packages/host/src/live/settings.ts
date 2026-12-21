import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { liveProfileConfigSchema, type LiveKeySource, type LiveProfileConfig, type LiveProfileView } from "@linkshell/wire";

const execFileAsync = promisify(execFile);

export const DEFAULT_LIVE_PROFILE_ID = "gemini-4-live";
export const KEYCHAIN_SERVICE = "com.bd.linkshell.live";

const DEFAULT_PROFILES: LiveProfileConfig[] = [
  {
    id: "gemini-4-live",
    label: "Gemini 4 Live (原生语音 · 并行执行)",
    provider: "gemini-live",
    model: "models/gemini-4-live",
    apiKeyEnv: "GEMINI_API_KEY",
    budgetUsd: 1.5,
  },
];

function isSupportedGeminiLiveProfile(profile: LiveProfileConfig): boolean {
  if (profile.provider !== "gemini-live") return false;
  const m = profile.model.trim().toLowerCase();
  if (/duplex|helium|neon|flash-lite|3\.[158]/.test(m)) return false;
  return /live/.test(m);
}

const settingsFileSchema = z.object({
  defaultProfileId: z.string().min(1).max(64).optional(),
  profiles: z.array(liveProfileConfigSchema).max(32).default([]),
});

export interface ResolvedLiveSecret {
  apiKey?: string;
  keySource: LiveKeySource;
  hint?: string;
}

export interface SecretBackend {
  read(profileId: string): Promise<string | undefined>;
  write(profileId: string, apiKey: string): Promise<void>;
  remove(profileId: string): Promise<void>;
}

/** Extracts a non-sensitive redacted suffix (never returns the full secret). */
export function redactKeyHint(apiKey: string | undefined): string | undefined {
  const trimmed = apiKey?.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= 4 ? "****" : `...${trimmed.slice(-4)}`;
}

/** macOS Keychain backend using `/usr/bin/security`; no-ops cleanly on non-Darwin hosts. */
export function createMacKeychainBackend(service = KEYCHAIN_SERVICE): SecretBackend {
  const accountFor = (profileId: string) => `profile.${profileId}`;
  return {
    async read(profileId) {
      if (process.platform !== "darwin") return undefined;
      try {
        const { stdout } = await execFileAsync(
          "/usr/bin/security",
          ["find-generic-password", "-s", service, "-a", accountFor(profileId), "-w"],
          { timeout: 3000, encoding: "utf8" },
        );
        const value = stdout.trim();
        return value.length > 0 ? value : undefined;
      } catch {
        return undefined;
      }
    },
    async write(profileId, apiKey) {
      if (process.platform !== "darwin") {
        throw new Error("Keychain secret storage is only available on macOS");
      }
      await execFileAsync(
        "/usr/bin/security",
        ["add-generic-password", "-U", "-s", service, "-a", accountFor(profileId), "-w", apiKey],
        { timeout: 5000 },
      );
    },
    async remove(profileId) {
      if (process.platform !== "darwin") return;
      try {
        await execFileAsync(
          "/usr/bin/security",
          ["delete-generic-password", "-s", service, "-a", accountFor(profileId)],
          { timeout: 3000 },
        );
      } catch {
        // Missing item is already removed.
      }
    },
  };
}

function readLocalKeyFile(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

export interface LiveSettingsOptions {
  home: string;
  env?: () => NodeJS.ProcessEnv;
  secrets?: SecretBackend;
}

/**
 * Persists strictly non-secret Live profiles in `<home>/live.json` (`0600`)
 * and resolves credentials in priority order: Keychain -> env -> local `0600` key file.
 */
export class LiveSettingsStore {
  private readonly filePath: string;
  private readonly geminiKeyFile: string;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly secrets: SecretBackend;

  constructor(options: LiveSettingsOptions) {
    this.filePath = join(options.home, "live.json");
    this.geminiKeyFile = join(options.home, "live-gemini.key");
    this.env = options.env ?? (() => process.env);
    this.secrets = options.secrets ?? createMacKeychainBackend();
  }

  readConfig(): { profiles: LiveProfileConfig[]; defaultProfileId: string } {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = settingsFileSchema.parse(JSON.parse(raw));
      const supported = parsed.profiles.filter(isSupportedGeminiLiveProfile);
      const profiles = supported.length > 0 ? supported : DEFAULT_PROFILES;
      const defaultId =
        parsed.defaultProfileId && profiles.some((p) => p.id === parsed.defaultProfileId)
          ? parsed.defaultProfileId
          : profiles[0]!.id;
      return { profiles, defaultProfileId: defaultId };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { profiles: [...DEFAULT_PROFILES], defaultProfileId: DEFAULT_LIVE_PROFILE_ID };
      }
      return { profiles: [...DEFAULT_PROFILES], defaultProfileId: DEFAULT_LIVE_PROFILE_ID };
    }
  }

  saveConfig(profiles: LiveProfileConfig[], defaultProfileId?: string): void {
    const validated = profiles.map((profile) => liveProfileConfigSchema.parse(profile));
    const chosenDefault =
      defaultProfileId && validated.some((p) => p.id === defaultProfileId)
        ? defaultProfileId
        : validated[0]?.id;
    const dir = join(this.filePath, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${process.pid}.tmp`;
    const body = JSON.stringify({ defaultProfileId: chosenDefault, profiles: validated }, null, 2) + "\n";
    writeFileSync(temp, body, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(temp, 0o600);
      } catch {
        // Best-effort chmod.
      }
    }
    renameSync(temp, this.filePath);
  }

  findProfile(profileId?: string): LiveProfileConfig | undefined {
    const { profiles, defaultProfileId } = this.readConfig();
    const targetId = profileId?.trim() || defaultProfileId;
    return profiles.find((p) => p.id === targetId) ?? profiles[0];
  }

  private static providerSecretSlot(provider: string): string {
    return `__provider__.${provider.trim().toLowerCase()}`;
  }

  async resolveSecret(profile: LiveProfileConfig): Promise<ResolvedLiveSecret> {
    // 1. macOS Keychain slot: profile-specific override first, then shared provider slot
    //    (so entering one Gemini API Key unlocks all 4 Gemini 4 profiles immediately).
    const fromKeychain =
      (await this.secrets.read(profile.id)) ??
      (await this.secrets.read(LiveSettingsStore.providerSecretSlot(profile.provider)));
    if (fromKeychain) {
      return { apiKey: fromKeychain, keySource: "keychain", hint: redactKeyHint(fromKeychain) };
    }
    // 2. Configured environment variable (from login shell env)
    const currentEnv = this.env();
    const envName = profile.apiKeyEnv?.trim();
    if (envName) {
      const fromEnv = currentEnv[envName]?.trim();
      if (fromEnv) {
        return { apiKey: fromEnv, keySource: "env", hint: redactKeyHint(fromEnv) };
      }
    }
    // Fallback env alias for Gemini
    if (profile.provider === "gemini-live") {
      const googleKey = currentEnv.GOOGLE_API_KEY?.trim();
      if (googleKey) {
        return { apiKey: googleKey, keySource: "env", hint: redactKeyHint(googleKey) };
      }
      // 3. Local 0600 key file for out-of-the-box Gemini Live testing on this machine
      const fromFile = readLocalKeyFile(this.geminiKeyFile);
      if (fromFile) {
        return { apiKey: fromFile, keySource: "env", hint: redactKeyHint(fromFile) };
      }
    }
    return { keySource: "missing" };
  }

  async setSecret(profileId: string, apiKey: string): Promise<{ configured: boolean; hint?: string }> {
    const trimmed = apiKey.trim();
    const profile = this.findProfile(profileId);
    const providerSlot =
      profile && profile.id === profileId ? LiveSettingsStore.providerSecretSlot(profile.provider) : undefined;
    if (!trimmed) {
      await this.secrets.remove(profileId);
      if (providerSlot && profile) {
        await this.secrets.remove(providerSlot);
        const { profiles } = this.readConfig();
        for (const p of profiles) {
          if (p.provider === profile.provider && p.id !== profileId) {
            await this.secrets.remove(p.id);
          }
        }
      }
      if (!profile || profile.id !== profileId) return { configured: false };
      const resolved = await this.resolveSecret(profile);
      return { configured: Boolean(resolved.apiKey), ...(resolved.hint ? { hint: resolved.hint } : {}) };
    }
    await this.secrets.write(profileId, trimmed);
    if (providerSlot) {
      await this.secrets.write(providerSlot, trimmed);
    }
    return { configured: true, hint: redactKeyHint(trimmed) };
  }

  async listViews(): Promise<{ profiles: LiveProfileView[]; defaultProfileId: string }> {
    const { profiles, defaultProfileId } = this.readConfig();
    const views = await Promise.all(
      profiles.map(async (profile): Promise<LiveProfileView> => {
        const secret = await this.resolveSecret(profile);
        return {
          ...profile,
          configured: Boolean(secret.apiKey),
          keySource: secret.keySource,
          ...(secret.hint ? { hint: secret.hint } : {}),
          supportsVoice: profile.provider === "gemini-live",
        };
      }),
    );
    return { profiles: views, defaultProfileId };
  }
}
