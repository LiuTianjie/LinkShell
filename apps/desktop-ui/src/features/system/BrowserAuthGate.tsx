import { LOCALE_LABELS, type LocalePreference } from "@linkshell/client-core";
import { useStore } from "zustand";
import { engine, useI18n, useRouter } from "../../core";
import { DesktopIcon } from "../../icons";
import {
  IconButton,
  Menu,
  MenuRadioGroup,
  MenuRadioItem,
} from "../../primitives";
import { SignInForm } from "./SignInForm";
import { useSystemI18n } from "./system-i18n";
import { useWorkspaceLogin } from "./useWorkspaceLogin";
import "./BrowserAuthGate.css";

const AUTH_LOCALE_SHORT_LABELS: Record<"zh" | "en" | "ja", string> = {
  zh: "中文",
  en: "English",
  ja: "日本語",
};

const AUTH_LOCALE_OPTIONS: ReadonlyArray<{ value: LocalePreference; label: string }> = [
  { value: "zh", label: LOCALE_LABELS.zh },
  { value: "en", label: LOCALE_LABELS.en },
  { value: "ja", label: LOCALE_LABELS.ja },
];

/**
 * First-screen official Web Workspace Sign-In Stage.
 * Presented immediately when a browser visitor has neither signed in nor paired a computer:
 * sign-in is the clear primary path (Google / GitHub / iTool email), while 6-digit/QR pairing
 * sits calmly underneath as an optional secondary action.
 */
export function BrowserAuthGate() {
  const { locale, setPreference, t } = useI18n();
  const { ts } = useSystemI18n();
  const locked = useStore(engine.state, (s) => s.locked);
  const openSystemModal = useRouter((s) => s.openSystemModal);
  const setConnectModalOpen = useRouter((s) => s.setConnectModalOpen);

  const login = useWorkspaceLogin({ active: true });
  const currentLocaleLabel = AUTH_LOCALE_SHORT_LABELS[locale] ?? AUTH_LOCALE_SHORT_LABELS.zh;

  return (
    <main className="desktop-main desktop-auth-gate">
      <header className="desktop-auth-gate__header">
        <div className="desktop-auth-gate__brand">
          <img
            src="/favicon.png"
            alt=""
            aria-hidden="true"
            draggable={false}
            width={26}
            height={26}
            data-icon="linkshell-mark"
            className="desktop-auth-gate__logo"
          />
          <span className="desktop-auth-gate__wordmark">LinkShell</span>
        </div>

        <div className="desktop-auth-gate__controls">
          <Menu
            placement="bottom-end"
            label={ts("settings.language")}
            trigger={
              <button
                type="button"
                className="desktop-auth-gate__lang-btn"
                aria-label={ts("settings.language")}
              >
                <DesktopIcon name="globe" size="sm" />
                <span>{currentLocaleLabel}</span>
                <DesktopIcon name="chevron-down" size="xs" />
              </button>
            }
          >
            <MenuRadioGroup
              value={locale}
              label={ts("settings.language")}
              onValueChange={(next) => setPreference(next as LocalePreference)}
            >
              {AUTH_LOCALE_OPTIONS.map((option) => (
                <MenuRadioItem key={option.value} value={option.value}>
                  {option.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </Menu>

          <IconButton
            icon="settings"
            variant="ghost"
            label={t("desktop.localManagement")}
            tooltip={t("desktop.localManagement")}
            className="local-host-capsule__status"
            onClick={() => openSystemModal("settings")}
          />
        </div>
      </header>

      <div className="desktop-auth-gate__body">
        <section
          className="desktop-auth-gate__card"
          aria-labelledby="linkshell-auth-gate-title"
        >
          <div className="desktop-auth-gate__head">
            <h1 id="linkshell-auth-gate-title" className="desktop-auth-gate__title">
              {ts("authGate.title")}
            </h1>
            <p className="desktop-auth-gate__subtitle">
              {ts("authGate.subtitle")}
            </p>
          </div>

          <SignInForm
            pending={login.pendingMethod}
            link={login.authLink}
            error={login.authError}
            disabled={locked}
            showZeroLoginNote={false}
            showBrowserAuth={false}
            onPassword={(email, password) =>
              void login.runLogin({ method: "password", email, password })
            }
            onProvider={(provider) =>
              void login.runLogin({ method: provider })
            }
            onBrowser={() => void login.runLogin({ method: "web" })}
            onCancel={login.cancelLogin}
            onEdit={login.clearError}
          />

          <div className="desktop-auth-gate__pair-row">
            <span>{ts("authGate.orPairHint")}</span>
            <button
              type="button"
              className="desktop-auth-gate__pair-btn"
              disabled={locked}
              onClick={() => setConnectModalOpen(true, "pair")}
            >
              <DesktopIcon name="pair-qr" size="xs" />
              <span>{ts("authGate.pairAction")}</span>
            </button>
          </div>
        </section>
      </div>
    </main>
  );
}
