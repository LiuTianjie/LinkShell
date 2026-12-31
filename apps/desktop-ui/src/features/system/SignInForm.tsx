import {
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { ReferralSummary } from "@linkshell/client-core";
import { openExternalUrl } from "../../bridge/desktop-bridge";
import { fetchDesktopReferralSummary, type SignInMethod } from "../../core";
import { DesktopIcon } from "../../icons";
import { Button, CopyButton, Field, IconButton, Input } from "../../primitives";
import { isImeComposing } from "../../primitives/utils";
import { useSystemI18n } from "./system-i18n";
import "./SignInForm.css";

type OAuthProvider = "github" | "google";

const SIGN_UP_URLS = {
  zh: "https://itool.tech/zh/register",
  en: "https://itool.tech/en/register",
  ja: "https://itool.tech/en/register",
} as const;

const FORGOT_PASSWORD_URLS = {
  zh: "https://itool.tech/zh/forgot-password",
  en: "https://itool.tech/en/forgot-password",
  ja: "https://itool.tech/en/forgot-password",
} as const;

const STILL_WAITING_MS = 45_000;

function GitHubBrandSvg() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.385-1.335-1.755-1.335-1.755-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23a11.5 11.5 0 0 1 3-.405c1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

function GoogleBrandSvg() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09a7.12 7.12 0 0 1 0-4.18V7.07H2.18A11.99 11.99 0 0 0 1 12c0 1.94.46 3.77 1.18 5.07l3.66-2.98z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
    </svg>
  );
}

function ExternalTextLink({
  href,
  children,
}: {
  href: string;
  children: string;
}) {
  const onClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    openExternalUrl(href);
  };
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="ls-signin-link"
      onClick={onClick}
    >
      {children}
    </a>
  );
}

interface SignInFormProps {
  pending?: SignInMethod;
  link?: string;
  error?: string;
  disabled?: boolean;
  showZeroLoginNote?: boolean;
  showBrowserAuth?: boolean;
  onPassword: (email: string, password: string) => void;
  onProvider: (provider: OAuthProvider) => void;
  onBrowser: () => void;
  onCancel: () => void;
  onEdit?: () => void;
}

export function SignInForm({
  pending,
  link,
  error,
  disabled = false,
  showZeroLoginNote = false,
  showBrowserAuth = true,
  onPassword,
  onProvider,
  onBrowser,
  onCancel,
  onEdit,
}: SignInFormProps) {
  const { locale, ts } = useSystemI18n();
  const baseId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [validation, setValidation] = useState<{
    field: "email" | "password";
    message: string;
  }>();
  const emailRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);

  const waitingOnBrowser = pending !== undefined && pending !== "password";
  const blocked = disabled || pending !== undefined;
  const shownError = validation?.message ?? (error ? error : undefined);

  const handleEdited = () => {
    setValidation(undefined);
    onEdit?.();
  };

  const handleSubmit = () => {
    if (blocked) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setValidation({ field: "email", message: ts("authModal.errEmptyEmail") });
      emailRef.current?.focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+$/.test(trimmedEmail)) {
      setValidation({ field: "email", message: ts("authModal.errBadEmail") });
      emailRef.current?.focus();
      return;
    }
    if (!password) {
      if (document.activeElement === emailRef.current) {
        setValidation(undefined);
        passwordRef.current?.focus();
        return;
      }
      setValidation({
        field: "password",
        message: ts("authModal.errEmptyPassword"),
      });
      passwordRef.current?.focus();
      return;
    }
    setValidation(undefined);
    onPassword(trimmedEmail, password);
  };

  if (waitingOnBrowser) {
    return (
      <PkceWaitingState
        method={pending}
        link={link}
        onCancel={onCancel}
      />
    );
  }

  return (
    <div className="ls-signin-form">
      <div className="ls-signin-providers">
        <button
          type="button"
          className="ls-signin-provider-btn"
          data-provider="google"
          disabled={blocked}
          onClick={() => onProvider("google")}
        >
          <GoogleBrandSvg />
          <span>{ts("authModal.continueGoogle")}</span>
        </button>
        <button
          type="button"
          className="ls-signin-provider-btn"
          data-provider="github"
          disabled={blocked}
          onClick={() => onProvider("github")}
        >
          <GitHubBrandSvg />
          <span>{ts("authModal.continueGithub")}</span>
        </button>
      </div>

      <div
        className="ls-signin-divider"
        role="separator"
        aria-label={ts("authModal.orEmail")}
      >
        <span>{ts("authModal.orEmail")}</span>
      </div>

      <form
        className="ls-signin-fields"
        noValidate
        aria-busy={pending === "password"}
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
      >
        <Field
          label={ts("authModal.emailLabel")}
          htmlFor={`${baseId}-email`}
          error={validation?.field === "email" ? validation.message : undefined}
        >
          <Input
            ref={emailRef}
            id={`${baseId}-email`}
            type="email"
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="email"
            enterKeyHint="next"
            placeholder={ts("authModal.emailPlaceholder")}
            value={email}
            disabled={blocked}
            aria-invalid={validation?.field === "email" || undefined}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            onChange={(event) => {
              setEmail(event.target.value);
              handleEdited();
            }}
          />
        </Field>

        <Field
          label={
            <span className="ls-signin-label-row">
              <span>{ts("authModal.passwordLabel")}</span>
              <ExternalTextLink href={FORGOT_PASSWORD_URLS[locale]}>
                {ts("authModal.forgotPassword")}
              </ExternalTextLink>
            </span>
          }
          htmlFor={`${baseId}-password`}
          error={
            validation?.field === "password"
              ? validation.message
              : !validation && shownError
                ? shownError
                : undefined
          }
        >
          <Input
            ref={passwordRef}
            id={`${baseId}-password`}
            type={showPassword ? "text" : "password"}
            name="password"
            autoComplete="current-password"
            enterKeyHint="done"
            placeholder={ts("authModal.passwordPlaceholder")}
            value={password}
            disabled={blocked}
            aria-invalid={validation?.field === "password" || undefined}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            onChange={(event) => {
              setPassword(event.target.value);
              handleEdited();
            }}
            trailingSlot={
              <IconButton
                icon={showPassword ? "eye-off" : "eye"}
                size="icon-sm"
                variant="ghost"
                label={
                  showPassword
                    ? ts("authModal.hidePassword")
                    : ts("authModal.showPassword")
                }
                aria-pressed={showPassword}
                disabled={blocked}
                onClick={() => setShowPassword((prev) => !prev)}
              />
            }
          />
        </Field>

        <Button
          type="submit"
          size="lg"
          variant="primary"
          className="ls-system-full-btn ls-signin-submit-btn"
          loading={pending === "password"}
          loadingLabel={ts("authModal.signingInSubmit")}
          disabled={blocked}
        >
          {ts("authModal.signInSubmit")}
        </Button>
      </form>

      <div className="ls-signin-footer-links">
        <span>{ts("authModal.noAccount")}</span>
        <ExternalTextLink href={SIGN_UP_URLS[locale]}>
          {ts("authModal.signUp")}
        </ExternalTextLink>
        {showBrowserAuth ? (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="ls-signin-link ls-signin-link--subtle"
              disabled={blocked}
              onClick={onBrowser}
            >
              {ts("authModal.browserAuth")}
            </button>
          </>
        ) : null}
      </div>

      {showZeroLoginNote ? (
        <p className="ls-signin-local-note">{ts("authModal.localZeroLoginNote")}</p>
      ) : null}
    </div>
  );
}

function PkceWaitingState({
  method,
  link,
  onCancel,
}: {
  method: Exclude<SignInMethod, "password">;
  link?: string;
  onCancel: () => void;
}) {
  const { ts } = useSystemI18n();
  const [stale, setStale] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setStale(true), STILL_WAITING_MS);
    return () => clearTimeout(timer);
  }, []);

  const providerLabel =
    method === "github" ? "GitHub" : method === "google" ? "Google" : undefined;

  return (
    <div className="ls-signin-waiting" role="status" aria-live="polite">
      <DesktopIcon name="spinner" size="lg" />
      <h3>
        {providerLabel
          ? ts("authModal.waitingProvider", { provider: providerLabel })
          : ts("authModal.waitingBrowser")}
      </h3>
      <p>{ts("authModal.waitingSub")}</p>
      {stale ? (
        <p className="ls-system-note" data-tone="warning">
          {ts("authModal.waitingStale")}
        </p>
      ) : null}
      <div className="ls-signin-waiting__actions">
        {providerLabel && link ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              leadingIcon="external-link"
              onClick={() => openExternalUrl(link)}
            >
              {ts("authModal.reopenBrowser")}
            </Button>
            <CopyButton
              value={link}
              label={ts("authModal.copyAuthLink")}
              copiedLabel={ts("authModal.copiedAuthLink")}
              showText
            />
          </>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {ts("modal.cancel")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Referral invite card for signed-in accounts (`SystemOverviewPage` & `SignInPairModal`).
 */
export function ReferralSummaryCard({
  userId,
  disabled = false,
}: {
  userId?: string;
  disabled?: boolean;
}) {
  const { locale, tCore } = useSystemI18n();
  const [summary, setSummary] = useState<ReferralSummary>();

  useEffect(() => {
    if (!userId) {
      setSummary(undefined);
      return undefined;
    }
    let alive = true;
    void fetchDesktopReferralSummary(userId, locale)
      .then((next) => {
        if (alive) setSummary(next);
      })
      .catch(() => {
        if (alive) setSummary(undefined);
      });
    return () => {
      alive = false;
    };
  }, [userId, locale]);

  if (!summary) return null;

  return (
    <div className="ls-referral-card">
      <div className="ls-referral-card__copy">
        <span className="ls-referral-card__title">
          <DesktopIcon name="sparkles" size="sm" />
          {tCore("desktop.membership.referralTitle")}
        </span>
        <p className="ls-referral-card__desc">
          {tCore("desktop.membership.referralDesc")}
        </p>
        <span className="ls-referral-card__stats">
          {tCore("desktop.membership.referralStats", {
            invited: summary.invited,
            rewarded: summary.rewarded,
            days: summary.earnedDays,
          })}
        </span>
      </div>
      <div className="ls-referral-card__controls">
        <div className="ls-referral-code-group">
          <code className="ls-referral-code-group__code">{summary.code}</code>
          <CopyButton
            className="ls-referral-code-group__copy"
            value={summary.shareUrl}
            label={tCore("desktop.membership.copyInviteLink")}
            copiedLabel={tCore("common.copied")}
            disabled={disabled}
            showText
          />
        </div>
      </div>
    </div>
  );
}
