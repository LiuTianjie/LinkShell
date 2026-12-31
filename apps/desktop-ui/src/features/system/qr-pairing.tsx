import { useEffect, useMemo, useState, type ReactElement } from "react";
import {
  clearPairedDevice,
  createLocalPairingOffer,
  pollManagement,
  setGateway,
  unreachableFromPhones,
  useManagement,
  type DesktopDevice,
  type PairingOffer,
} from "../../core";
import { useWindowVisible } from "../../core/window-visibility";
import { DesktopIcon } from "../../icons";
import {
  Button,
  CopyButton,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
} from "../../primitives";
import { useSystemI18n } from "./system-i18n";
import "./qr-pairing.css";

/** Long enough to read the phone's name before the dialog gets out of the way. */
const PAIRED_DIALOG_CLOSE_MS = 2_500;

/**
 * Renders `PairingOffer.qr` (`boolean[][]`) as a single crisp SVG path inside a
 * light `#ffffff` quiet-zone chip so phone cameras scan reliably in both Light and Dark themes.
 */
function QrMatrixSvg({
  modules,
  label,
}: {
  modules: boolean[][];
  label: string;
}) {
  const size = modules.length;
  const path = useMemo(() => {
    let d = "";
    modules.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) d += `M${x + 4} ${y + 4}h1v1h-1z`;
      });
    });
    return d;
  }, [modules]);

  return (
    <svg
      viewBox={`0 0 ${size + 8} ${size + 8}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <path d={path} />
    </svg>
  );
}

function useSecondTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  const windowVisible = useWindowVisible();
  const ticking = active && windowVisible;
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function formatCountdownMmSs(remainingSeconds: number): string {
  const clamped = Math.max(0, Math.floor(remainingSeconds));
  const minutes = String(Math.floor(clamped / 60)).padStart(2, "0");
  const seconds = String(clamped % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function PairingOfferCard({
  offer,
  remainingSeconds,
  variant = "inline",
  onRegenerate,
  regenerating = false,
}: {
  offer: PairingOffer;
  remainingSeconds: number;
  variant?: "inline" | "dialog";
  onRegenerate?: () => void;
  regenerating?: boolean;
}) {
  const { ts } = useSystemI18n();
  const expired = remainingSeconds <= 0;

  return (
    <div
      className={
        variant === "dialog" ? "ls-qr-offer ls-qr-offer--dialog" : "ls-qr-offer"
      }
    >
      {!expired && offer.qr && offer.qr.length > 0 ? (
        <div className="ls-qr-chip">
          <QrMatrixSvg modules={offer.qr} label={ts("localPairDialog.title")} />
        </div>
      ) : (
        <div className="ls-qr-chip ls-qr-chip--expired">
          {expired ? ts("devices.qrExpired") : ts("devices.qrUnavailable")}
        </div>
      )}

      <div className="ls-qr-offer__copy">
        {!expired ? (
          <>
            <strong className="ls-qr-offer__title">
              {ts("devices.qrInstruction")}
            </strong>
            <span className="ls-system-row__detail">{ts("devices.qrCodeHint")}</span>
            <div className="ls-qr-offer__code-row">
              <code className="ls-qr-offer__code">{offer.code}</code>
              <CopyButton value={offer.code} showText />
            </div>
            <span className="ls-qr-offer__timer">
              {ts("devices.qrExpiresIn", {
                time: formatCountdownMmSs(remainingSeconds),
              })}
            </span>
          </>
        ) : (
          <>
            <strong className="ls-qr-offer__title">{ts("devices.qrExpired")}</strong>
            <span className="ls-system-row__detail">
              {ts("devices.qrExpiredHint")}
            </span>
            {onRegenerate ? (
              <div>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={regenerating}
                  onClick={onRegenerate}
                >
                  {ts("devices.regenerateBtn")}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Inline local Host pairing card for `SystemDevicesPage`: generates a 6-digit code + QR matrix.
 * The store notices the phone that used it (`pairedDevice`) and retires the offer, so closing
 * and reopening the page neither loses the success nor shows a spent code again.
 */
/** One step from unreachable to a code on screen. */
function EnableLanButton({ disabled = false }: { disabled?: boolean }) {
  const { ts } = useSystemI18n();
  const busy = useManagement((s) => s.busy);
  return (
    <Button
      size="sm"
      variant="primary"
      loading={busy}
      disabled={disabled || busy}
      onClick={() => {
        void setGateway({ kind: "lan" }).then((ready) => (ready ? createLocalPairingOffer() : undefined));
      }}
    >
      {ts("devices.enableLan")}
    </Button>
  );
}

export function LocalPairingSection({
  disabled = false,
}: {
  devices?: DesktopDevice[];
  disabled?: boolean;
}) {
  const { ts } = useSystemI18n();
  const unreachable = useManagement(unreachableFromPhones);
  const gatewayMessage = useManagement((s) => s.gatewayMessage);
  const offer = useManagement((s) => s.pairingOffer);
  const loading = useManagement((s) => s.pairingLoading);
  const error = useManagement((s) => s.pairingError);
  const paired = useManagement((s) => s.pairedDevice);
  const justPaired = Boolean(paired);

  const now = useSecondTicker(Boolean(offer));
  const remaining = offer ? Math.max(0, Math.floor((offer.expiresAt - now) / 1000)) : 0;

  const handleGenerate = async () => {
    await createLocalPairingOffer();
  };

  if (unreachable) {
    return (
      <>
        <div className="ls-system-card" role="group" aria-label={ts("devices.addGroup")}>
          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="pair-qr" size="sm" />
                {ts("devices.unreachableTitle")}
              </span>
              <span className="ls-system-row__detail">{ts("devices.unreachableDetail")}</span>
            </div>
            <div className="ls-system-row__controls">
              <EnableLanButton disabled={disabled} />
            </div>
          </div>
        </div>
        {gatewayMessage ? (
          <p className="ls-system-note" data-tone="danger" role="alert">
            {gatewayMessage}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <>
      <div className="ls-system-card" role="group" aria-label={ts("devices.addGroup")}>
        <div className="ls-system-row">
          <div className="ls-system-row__copy">
            <span className="ls-system-row__title">
              <DesktopIcon name="pair-qr" size="sm" />
              {ts("devices.pairRowTitle")}
            </span>
            <span className="ls-system-row__detail">
              {loading ? ts("devices.pairRowGenerating") : ts("devices.pairRowDetail")}
            </span>
          </div>
          <div className="ls-system-row__controls">
            <Button
              size="sm"
              variant={offer ? "secondary" : "primary"}
              loading={loading}
              disabled={disabled}
              onClick={() => void handleGenerate()}
            >
              {offer ? ts("devices.regenerateBtn") : ts("devices.generateBtn")}
            </Button>
          </div>
        </div>

        {offer && !justPaired ? (
          <PairingOfferCard
            offer={offer}
            remainingSeconds={remaining}
            onRegenerate={() => void handleGenerate()}
            regenerating={loading}
          />
        ) : null}
      </div>

      {paired ? (
        <p className="ls-system-note" data-tone="ok" role="status">
          {ts("devices.pairedSuccess", { name: paired.name })}
        </p>
      ) : null}
      {error ? (
        <p className="ls-system-note" data-tone="danger" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/**
 * Standalone top-anchored `420px` Local Pairing QR Dialog (`#18` locked export),
 * triggered from the Sidebar or Command Center to pair a phone in one click.
 */
export function LocalPairingQrDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactElement {
  const { open, onOpenChange } = props;
  const { ts } = useSystemI18n();
  const offer = useManagement((s) => s.pairingOffer);
  const loading = useManagement((s) => s.pairingLoading);
  const error = useManagement((s) => s.pairingError);
  const paired = useManagement((s) => s.pairedDevice);
  const unreachable = useManagement(unreachableFromPhones);
  const gatewayMessage = useManagement((s) => s.gatewayMessage);

  const now = useSecondTicker(open && Boolean(offer));
  const remaining = offer ? Math.max(0, Math.floor((offer.expiresAt - now) / 1000)) : 0;

  useEffect(() => {
    if (!open) return;
    // A success shown last time is old news; a spent offer is already gone from the store.
    clearPairedDevice();
    if (!unreachable && (!offer || offer.expiresAt <= Date.now() + 15_000)) {
      void createLocalPairingOffer();
    }
    // Intentionally run when dialog transitions to open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The phone's arrival shows up in the device list; poll it briskly only while a code is on screen.
  const waiting = open && Boolean(offer);
  useEffect(() => (waiting ? pollManagement() : undefined), [waiting]);

  useEffect(() => {
    if (!open || !paired) return undefined;
    const timer = setTimeout(() => onOpenChange(false), PAIRED_DIALOG_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [onOpenChange, open, paired]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      size="sm"
      dismissible
      unmountWhenClosed
      className="ls-local-pair-dialog"
    >
      <DialogHeader
        onClose={() => onOpenChange(false)}
        closeLabel={ts("modal.close")}
      >
        <DialogTitle>{ts("localPairDialog.title")}</DialogTitle>
        <DialogDescription>{ts("localPairDialog.desc")}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        {paired ? (
          <div className="ls-signin-waiting" role="status">
            <DesktopIcon name="check-circle" size="lg" />
            <p>{ts("devices.pairedSuccess", { name: paired.name })}</p>
          </div>
        ) : offer ? (
          <PairingOfferCard
            offer={offer}
            remainingSeconds={remaining}
            variant="dialog"
            regenerating={loading}
            onRegenerate={() => void createLocalPairingOffer()}
          />
        ) : loading ? (
          <div className="ls-signin-waiting" role="status">
            <DesktopIcon name="spinner" size="lg" />
            <p>{ts("devices.pairRowGenerating")}</p>
          </div>
        ) : unreachable ? (
          <EmptyState
            compact
            icon="pair-qr"
            title={ts("devices.unreachableTitle")}
            description={ts("devices.unreachableDetail")}
            actions={<EnableLanButton />}
          />
        ) : null}
        {unreachable && gatewayMessage ? (
          <p className="ls-system-note" data-tone="danger" role="alert">
            {gatewayMessage}
          </p>
        ) : null}
        {error && !unreachable ? (
          <p className="ls-system-note" data-tone="danger" role="alert">
            {error}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        {unreachable ? null : (
          <Button
            variant="secondary"
            loading={loading}
            onClick={() => void createLocalPairingOffer()}
          >
            {ts("devices.regenerateBtn")}
          </Button>
        )}
        <Button variant="primary" onClick={() => onOpenChange(false)}>
          {ts("modal.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
