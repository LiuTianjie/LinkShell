import { useMemo, useState } from "react";
import { dateLocaleTag } from "@linkshell/client-core";
import {
  checkUpdates,
  installUpdate,
  newVersion as hasNewVersion,
  setDesktopSetting,
  standalone as isStandalone,
  useManagement,
} from "../../core";
import { DesktopIcon } from "../../icons";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Switch,
  Tab,
  TabList,
  Tabs,
} from "../../primitives";
import type { SystemConfirmAction } from "./SystemOverviewPage";
import { useSystemI18n } from "./system-i18n";
import "./SystemUpdatesPage.css";

type ReleaseNoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

/** Parses plain-text or Markdown-like release notes into safe structured blocks (no raw HTML). */
function parseReleaseNotes(raw: string | undefined): ReleaseNoteBlock[] {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const blocks: ReleaseNoteBlock[] = [];
  let pendingList: string[] = [];
  let pendingParagraph: string[] = [];

  const flushList = () => {
    if (pendingList.length > 0) {
      blocks.push({ kind: "list", items: pendingList });
      pendingList = [];
    }
  };
  const flushParagraph = () => {
    if (pendingParagraph.length > 0) {
      blocks.push({ kind: "paragraph", text: pendingParagraph.join("\n") });
      pendingParagraph = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      flushParagraph();
      continue;
    }
    const heading = /^#{1,4}\s+(.+)$/.exec(line);
    if (heading) {
      flushList();
      flushParagraph();
      blocks.push({ kind: "heading", text: heading[1]!.trim() });
      continue;
    }
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet) {
      flushParagraph();
      pendingList.push(bullet[1]!.trim());
      continue;
    }
    flushList();
    pendingParagraph.push(line);
  }
  flushList();
  flushParagraph();
  return blocks;
}

function formatReleaseDate(value: string | undefined, localeTag: string): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toLocaleDateString(localeTag, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function SystemUpdatesPage({
  onRequestConfirm,
}: {
  onRequestConfirm: (action: SystemConfirmAction) => void;
}) {
  const { locale, ts, tm } = useSystemI18n();
  const state = useManagement();
  const standalone = isStandalone(state);
  const newVersion = hasNewVersion(state);
  const update = state.update;
  const [notesOpen, setNotesOpen] = useState(false);

  const hostVer = state.snapshot?.machine?.hostVersion;
  const desktopVer = state.about?.version;
  const cliVer = state.snapshot?.cliVersion ?? (standalone ? desktopVer : undefined);
  const unified = Boolean(cliVer && cliVer === hostVer && cliVer === desktopVer);
  const currentVer = desktopVer ?? cliVer ?? hostVer;
  const nextVer = update.version ?? update.latest;

  const installSourceText = standalone
    ? ts("updates.sourceStandalone")
    : state.snapshot?.source === "homebrew"
      ? ts("updates.sourceHomebrew")
      : state.snapshot?.source === "npm"
        ? ts("updates.sourceNpm")
        : ts("status.unknown");

  const localeTag = dateLocaleTag(locale);
  const checkedSuffix = update.checkedAt
    ? ts("updates.lastChecked", {
        time: new Date(update.checkedAt).toLocaleTimeString(localeTag, {
          hour: "2-digit",
          minute: "2-digit",
        }),
      })
    : "";

  const noteBlocks = useMemo(() => parseReleaseNotes(update.notes), [update.notes]);
  const formattedReleaseDate = useMemo(
    () => formatReleaseDate(update.releaseDate, localeTag),
    [update.releaseDate, localeTag],
  );

  const dialogTitle = nextVer
    ? ts("updates.dialogTitle", { version: nextVer })
    : ts("updates.dialogTitleGeneric");
  const dialogSubtitle =
    currentVer && nextVer
      ? ts("updates.dialogSubtitle", { current: currentVer, next: nextVer })
      : nextVer
        ? ts("updates.dialogSubtitleNew", { next: nextVer })
        : undefined;

  const confirmAndInstall = () => {
    setNotesOpen(false);
    installUpdate();
  };

  return (
    <div className="ls-system-stack">
      <section
        className="ls-system-group"
        aria-label={ts("updates.groupTitle")}
      >
        <div className="ls-system-group__head">
          <h3 className="ls-system-group__title">{ts("updates.groupTitle")}</h3>
        </div>

        <div className="ls-system-card">
          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                {ts("updates.installSource")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <span className="ls-system-value">{installSourceText}</span>
            </div>
          </div>

          {unified ? (
            <div className="ls-system-row">
              <div className="ls-system-row__copy">
                <span className="ls-system-row__title">
                  {ts("updates.unifiedVersion")}
                </span>
              </div>
              <div className="ls-system-row__controls">
                <Badge tone="neutral">{cliVer}</Badge>
              </div>
            </div>
          ) : (
            <>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("updates.desktopVersion")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <span className="ls-system-value">
                    {desktopVer ?? ts("updates.devBuild")}
                  </span>
                </div>
              </div>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("updates.hostVersion")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <span className="ls-system-value">
                    {hostVer ?? ts("updates.notConnected")}
                  </span>
                </div>
              </div>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("updates.cliVersion")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <span className="ls-system-value">
                    {cliVer ?? hostVer ?? ts("updates.notConnected")}
                  </span>
                </div>
              </div>
            </>
          )}

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                {ts("updates.channel")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              {standalone ? (
                <Tabs
                  value={state.settings.updateChannel}
                  variant="segmented"
                  onValueChange={(next) =>
                    void setDesktopSetting(
                      "updateChannel",
                      next === "beta" ? "beta" : "stable",
                    )
                  }
                >
                  <TabList label={ts("updates.channel")}>
                    <Tab
                      value="stable"
                      disabled={update.checking || update.installing}
                    >
                      {ts("updates.channelStable")}
                    </Tab>
                    <Tab
                      value="beta"
                      disabled={update.checking || update.installing}
                    >
                      {ts("updates.channelBeta")}
                    </Tab>
                  </TabList>
                </Tabs>
              ) : (
                <span className="ls-system-value">
                  {ts("updates.channelStable")}
                </span>
              )}
            </div>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                {ts("updates.autoCheck")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Switch
                checked={state.settings.autoCheck}
                aria-label={ts("updates.autoCheck")}
                onCheckedChange={(checked) =>
                  void setDesktopSetting("autoCheck", checked)
                }
              />
            </div>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="download" size="sm" />
                {ts("updates.checkRow")}
              </span>
              <span className="ls-system-row__detail" role="status">
                {(tm(update.message) || ts("updates.notCheckedYet")) + checkedSuffix}
              </span>
            </div>
            <div className="ls-system-row__controls">
              {newVersion && standalone ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={update.installing}
                  disabled={state.busy || update.checking || update.installing}
                  onClick={() => setNotesOpen(true)}
                >
                  {update.installing
                    ? ts("updates.installingAppBtn")
                    : ts("updates.installAppBtn")}
                </Button>
              ) : null}

              {newVersion && !standalone ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={state.busy || update.checking}
                  onClick={() => onRequestConfirm({ kind: "upgrade" })}
                >
                  {ts("updates.installCliBtn")}
                </Button>
              ) : null}

              <Button
                size="sm"
                variant={newVersion ? "ghost" : "secondary"}
                loading={update.checking}
                disabled={update.checking || update.installing}
                onClick={() => void checkUpdates()}
              >
                {update.checking
                  ? ts("updates.checkingBtn")
                  : ts("updates.checkNowBtn")}
              </Button>
            </div>
          </div>
        </div>

        <p className="ls-system-note">
          {standalone ? ts("updates.footStandalone") : ts("updates.footCli")}
        </p>
      </section>

      <Dialog
        open={notesOpen && newVersion && standalone && !update.installing}
        onOpenChange={setNotesOpen}
        size="md"
        unmountWhenClosed
      >
        <DialogHeader>
          <div className="ls-update-dialog-head">
            <span className="ls-update-dialog-icon" aria-hidden="true">
              <DesktopIcon name="download" size="md" />
            </span>
            <div className="ls-update-dialog-meta">
              <DialogTitle>{dialogTitle}</DialogTitle>
              {dialogSubtitle || formattedReleaseDate ? (
                <DialogDescription className="ls-update-dialog-sub">
                  {dialogSubtitle ? <span>{dialogSubtitle}</span> : null}
                  {formattedReleaseDate ? (
                    <Badge tone="neutral">{formattedReleaseDate}</Badge>
                  ) : null}
                </DialogDescription>
              ) : null}
            </div>
          </div>
        </DialogHeader>

        <DialogBody>
          <p className="ls-update-notes-label">
            {ts("updates.dialogNotesHeading")}
          </p>
          <div className="ls-update-notes-box">
            {noteBlocks.length > 0 ? (
              noteBlocks.map((block, index) => {
                if (block.kind === "heading") {
                  return (
                    <h4 key={index} className="ls-update-notes-heading">
                      {block.text}
                    </h4>
                  );
                }
                if (block.kind === "list") {
                  return (
                    <ul key={index} className="ls-update-notes-list">
                      {block.items.map((item, itemIdx) => (
                        <li key={itemIdx}>{item}</li>
                      ))}
                    </ul>
                  );
                }
                return (
                  <p key={index} className="ls-update-notes-para">
                    {block.text}
                  </p>
                );
              })
            ) : (
              <p className="ls-update-notes-empty">
                {ts("updates.dialogNotesFallback")}
              </p>
            )}
          </div>
          <p className="ls-update-dialog-notice">
            {ts("updates.dialogRestartNotice")}
          </p>
        </DialogBody>

        <DialogFooter>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setNotesOpen(false)}
          >
            {ts("updates.dialogLater")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={state.busy || update.checking || update.installing}
            onClick={confirmAndInstall}
          >
            {ts("updates.dialogConfirm")}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
