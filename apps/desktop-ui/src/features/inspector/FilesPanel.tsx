import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type JSX,
} from "react";
import {
  UPLOAD_TIMEOUT_MS,
  uploadAttachmentBase64,
} from "@linkshell/client-core";
import type {
  AgentInfo,
  DirectoryEntry,
} from "@linkshell/wire";
import { fileToBase64 } from "../../core/attachments";
import type { NativeContextMenuItem } from "../../bridge/desktop-bridge";
import type { Connection } from "../../core/connections";
import {
  STORAGE_KEYS,
  readLocal,
  saveLocal,
} from "../../core/storage";
import { DesktopIcon } from "../../icons";
import {
  Button,
  ContextMenu,
  EmptyState,
  IconButton,
  Input,
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuSeparator,
  showToast,
  useDialogs,
} from "../../primitives";
import { FileExtBadge } from "./file-ext-badge";
import {
  INSPECTOR_FILES_CHANGED_EVENT,
  INSPECTOR_FILE_SAVED_EVENT,
  INSPECTOR_FOCUS_FILE_SEARCH_EVENT,
  INSPECTOR_NAVIGATE_FOLDER_EVENT,
  closeOpenTabsForDeletedPath,
  findDirtyFileTabsForPath,
  isSameOrDescendantPath,
  peekPendingFilesFolder,
  rebaseRenamedPath,
  retargetOpenTabsAfterRename,
  takeFileSearchFocus,
  takePendingFilesFolder,
  type PendingFilesFolderRequest,
} from "./inspector-tabs-store";
import { parentOfPath } from "../session/session-helpers";
import {
  canOpenOnThisComputer,
  formatByteSize,
  openPathInExternalApp,
  parseFileSpec,
  triggerRemoteFileDownload,
  type ExternalOpenTarget,
} from "./FileViewerTabPanel";
import {
  useConnectionTargetPlatform,
  useInspectorI18n,
} from "./i18n-inspector";
import { useInstalledEditors } from "../../core/installed-editors";
import "./FilesPanel.css";

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function joinChildPath(parent: string, childName: string): string {
  const sep = parent.includes("\\") ? "\\" : "/";
  const trimmed = parent.endsWith(sep) ? parent.slice(0, -1) : parent;
  return `${trimmed}${sep}${childName}`;
}

function folderDisplayName(dirPath: string | undefined): string {
  if (!dirPath) return "~";
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  if (!cleaned) return "/";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function splitSearchEntryLabel(rawName: string): {
  base: string;
  relDir: string;
} {
  const norm = rawName.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) {
    return { base: rawName, relDir: "" };
  }
  return {
    base: norm.slice(idx + 1) || rawName,
    relDir: norm.slice(0, idx),
  };
}

function joinSiblingPath(existingPath: string, nextName: string): string {
  const cleaned = existingPath.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const sep = idx >= 0 ? cleaned[idx]! : cleaned.includes("\\") ? "\\" : "/";
  const parent = idx > 0 ? cleaned.slice(0, idx) : idx === 0 ? cleaned.slice(0, 1) : "";
  if (!parent) return nextName;
  if (parent === "/" || parent === "\\") return `${parent}${nextName}`;
  return `${parent}${sep}${nextName}`;
}

function isValidEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  return !/[\\/\0]/.test(trimmed);
}

interface FilesPanelProps {
  connection?: Connection;
  online: boolean;
  cwd?: string;
  agents?: AgentInfo[];
  initialFileSpec?: string;
  onOpenFile?: (specOrPath: string) => void;
  onOpenTerminalAt?: (dir: string) => void;
}

export function FilesPanel({
  connection,
  online,
  cwd,
  initialFileSpec,
  onOpenFile,
  onOpenTerminalAt,
}: FilesPanelProps): JSX.Element {
  const targetPlatform = useConnectionTargetPlatform(connection);
  const { t, ti, revealLabel } = useInspectorI18n(targetPlatform);
  const dialogs = useDialogs();

  const ownerKey = connection?.computer.key ?? "default";
  const [showHidden, setShowHidden] = useState<boolean>(() =>
    readLocal<boolean>(STORAGE_KEYS.hiddenFilesShown, false),
  );

  const [currentDir, setCurrentDir] = useState<string>(
    () => peekPendingFilesFolder(ownerKey) ?? cwd ?? "",
  );
  const [parentDir, setParentDir] = useState<string | undefined>(undefined);
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [dirTruncated, setDirTruncated] = useState(false);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<DirectoryEntry[] | null>(null);
  const [searchRefreshNonce, setSearchRefreshNonce] = useState(0);
  const [activeFilePath, setActiveFilePath] = useState<string | undefined>(
    undefined,
  );

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const dirScrollMemoryRef = useRef(new Map<string, number>());
  const dragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const openLocally = canOpenOnThisComputer(connection);
  const editors = useInstalledEditors();

  useEffect(() => {
    const focusSearch = () => {
      const input = searchWrapRef.current?.querySelector<HTMLInputElement>("input");
      if (!input) return;
      takeFileSearchFocus();
      input.focus();
      input.select();
    };
    if (takeFileSearchFocus()) focusSearch();
    window.addEventListener(INSPECTOR_FOCUS_FILE_SEARCH_EVENT, focusSearch);
    return () => window.removeEventListener(INSPECTOR_FOCUS_FILE_SEARCH_EVENT, focusSearch);
  }, []);

  // Restore per-directory scrollTop when navigating folders; reset to top when search changes.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (searchQuery.trim().length > 0) {
      el.scrollTop = 0;
      return;
    }
    el.scrollTop = dirScrollMemoryRef.current.get(currentDir) ?? 0;
  }, [currentDir, searchQuery]);

  const copyPath = useCallback(
    (path: string) => {
      void navigator.clipboard?.writeText(path).catch(() => undefined);
      showToast({ message: ti("copiedPathToast"), tone: "ok" });
    },
    [ti],
  );
  const dirLoadSeqRef = useRef(0);
  const forwardedInitialSpecRef = useRef<string | undefined>(undefined);
  const prevRootRef = useRef<{ connection?: Connection; cwd?: string }>({
    connection,
    cwd,
  });

  const loadDirectory = useCallback(
    async (targetDir?: string, hiddenOverride?: boolean) => {
      if (!connection || !online) return;
      const reqSeq = ++dirLoadSeqRef.current;
      setDirLoading(true);
      setDirError(null);
      try {
        const effectivePath =
          targetDir !== undefined
            ? targetDir || undefined
            : currentDir || cwd || undefined;
        const res = await connection.link.call("fs.list", {
          path: effectivePath,
          files: true,
          hidden: hiddenOverride ?? showHidden,
        });
        if (reqSeq !== dirLoadSeqRef.current) return;
        setCurrentDir(res?.path ?? "");
        setParentDir(res?.parent);
        setEntries(Array.isArray(res?.entries) ? res.entries : []);
        setDirTruncated(Boolean(res?.truncated));
        setDirError(null);
      } catch (err) {
        if (reqSeq !== dirLoadSeqRef.current) return;
        setEntries([]);
        setParentDir(undefined);
        setDirError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqSeq === dirLoadSeqRef.current) {
          setDirLoading(false);
        }
      }
    },
    [connection, online, currentDir, cwd, showHidden],
  );

  useEffect(() => {
    const prev = prevRootRef.current;
    const rootChanged = prev.connection !== connection || prev.cwd !== cwd;
    if (rootChanged) {
      prevRootRef.current = { connection, cwd };
      dirLoadSeqRef.current += 1;
      const nextRoot = cwd ?? "";
      setCurrentDir(nextRoot);
      setParentDir(undefined);
      setEntries([]);
      setDirError(null);
      setSearchQuery("");
      setSearchHits(null);
      setActiveFilePath(undefined);
      if (connection && online) {
        void loadDirectory(nextRoot);
      }
      return;
    }
    if (!connection || !online) return;
    // A pending folder-navigation request is consumed immediately by the effect below.
    if (peekPendingFilesFolder(ownerKey)) return;
    void loadDirectory(currentDir || cwd || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Reload when host comes online, root cwd changes, or hidden toggle changes.
  }, [connection, online, cwd, showHidden]);

  const applyFolderRequest = useCallback(
    (request: PendingFilesFolderRequest) => {
      setSearchQuery("");
      setSearchHits(null);
      const preloaded = request.initialListing;
      if (preloaded && preloaded.hidden === showHidden) {
        dirLoadSeqRef.current += 1;
        setCurrentDir(preloaded.path || request.path);
        setParentDir(preloaded.parent);
        setEntries(Array.isArray(preloaded.entries) ? preloaded.entries : []);
        setDirTruncated(Boolean(preloaded.truncated));
        setDirError(null);
        setDirLoading(false);
        return;
      }
      void loadDirectory(request.path);
    },
    [loadDirectory, showHidden],
  );

  // Saving, renaming, or deleting from the viewer changes directory listings.
  useEffect(() => {
    const reload = () => {
      if (connection && online) {
        void loadDirectory(currentDir || cwd || "");
        setSearchRefreshNonce((n) => n + 1);
      }
    };
    window.addEventListener(INSPECTOR_FILE_SAVED_EVENT, reload);
    window.addEventListener(INSPECTOR_FILES_CHANGED_EVENT, reload);
    return () => {
      window.removeEventListener(INSPECTOR_FILE_SAVED_EVENT, reload);
      window.removeEventListener(INSPECTOR_FILES_CHANGED_EVENT, reload);
    };
  }, [connection, online, currentDir, cwd, loadDirectory]);

  // Navigate directly to a directory when a file viewer breadcrumb segment or folder link is opened.
  useEffect(() => {
    if (!connection || !online) return undefined;
    const applyPending = () => {
      const request = takePendingFilesFolder(ownerKey);
      if (!request) return;
      applyFolderRequest(request);
    };
    applyPending();
    const onNavigateFolder = (event: Event) => {
      const detail = (
        event as CustomEvent<
          { computerKey?: string } & Partial<PendingFilesFolderRequest>
        >
      ).detail;
      if (detail?.computerKey && detail.computerKey !== ownerKey) return;
      const request =
        takePendingFilesFolder(ownerKey) ??
        (detail?.path
          ? { path: detail.path, initialListing: detail.initialListing }
          : undefined);
      if (!request) return;
      applyFolderRequest(request);
    };
    window.addEventListener(INSPECTOR_NAVIGATE_FOLDER_EVENT, onNavigateFolder);
    return () => {
      window.removeEventListener(
        INSPECTOR_NAVIGATE_FOLDER_EVENT,
        onNavigateFolder,
      );
    };
  }, [applyFolderRequest, connection, online, ownerKey]);

  useEffect(() => {
    if (
      initialFileSpec &&
      onOpenFile &&
      forwardedInitialSpecRef.current !== initialFileSpec
    ) {
      forwardedInitialSpecRef.current = initialFileSpec;
      const parsed = parseFileSpec(initialFileSpec);
      setActiveFilePath(parsed.path);
      onOpenFile(initialFileSpec);
    }
  }, [initialFileSpec, onOpenFile]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed || !connection || !online) {
      setSearchHits(null);
      return undefined;
    }
    const base = currentDir || cwd;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (base) {
            const proj = await connection.link.call("fs.projectFiles", {
              cwd: base,
              query: trimmed,
              limit: 80,
            });
            if (!cancelled) {
              const projFiles = Array.isArray(proj?.files) ? proj.files : [];
              setSearchHits(
                projFiles.map((f) => ({
                  name: f.relativePath,
                  path: f.path,
                  file: !f.isDir,
                })),
              );
              return;
            }
          }
        } catch {
          // Fall back to fs.search or local filter on older hosts.
        }
        try {
          const fallback = await connection.link.call("fs.search", {
            query: trimmed,
            limit: 60,
          });
          if (!cancelled) {
            setSearchHits(
              Array.isArray(fallback?.entries) ? fallback.entries : [],
            );
          }
        } catch {
          if (!cancelled) {
            const lower = trimmed.toLowerCase();
            setSearchHits(
              entries.filter((e) => e.name.toLowerCase().includes(lower)),
            );
          }
        }
      })();
    }, 140);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, searchRefreshNonce, connection, online, currentDir, cwd, entries]);

  const handleOpenExternal = useCallback(
    async (targetPath: string, app: ExternalOpenTarget) => {
      try {
        await openPathInExternalApp({
          targetPath,
          app,
          connection,
          onOpenTerminalAt,
        });
      } catch (err) {
        await dialogs.alert(err instanceof Error ? err.message : String(err));
      }
    },
    [connection, dialogs, onOpenTerminalAt],
  );

  const handleDownload = useCallback(
    async (targetPath: string) => {
      if (!connection) return;
      try {
        await triggerRemoteFileDownload(connection, targetPath);
      } catch (err) {
        await dialogs.alert(err instanceof Error ? err.message : String(err));
      }
    },
    [connection, dialogs],
  );

  const handleCreateFolder = useCallback(async () => {
    const parent = currentDir || cwd;
    if (!connection || !parent) return;
    const name = await dialogs.prompt(ti("newFolderPrompt"), {
      title: ti("newFolder"),
      placeholder: "src",
      submitLabel: ti("newFolder"),
      cancelLabel: ti("cancel"),
    });
    if (!name) return;
    try {
      await connection.link.call("fs.mkdir", { parent, name });
      await loadDirectory(parent);
    } catch (err) {
      await dialogs.alert(err instanceof Error ? err.message : String(err));
    }
  }, [currentDir, cwd, connection, dialogs, ti, loadDirectory]);

  const uploadFilesToCurrentDir = useCallback(
    async (files: File[]) => {
      const dir = currentDir || cwd;
      if (!connection || !online || !dir || files.length === 0) return;

      let uploadedCount = 0;
      for (const file of files) {
        if (file.size > MAX_UPLOAD_BYTES) {
          await dialogs.alert(ti("uploadTooLarge", { name: file.name }));
          continue;
        }
        try {
          await uploadAttachmentBase64({
            dir,
            name: file.name,
            base64: await fileToBase64(file),
            callUpload: (params, timeoutMs) =>
              connection.link.call("fs.upload", params, timeoutMs),
            timeoutMs: UPLOAD_TIMEOUT_MS,
          });
          uploadedCount += 1;
        } catch (err) {
          await dialogs.alert(err instanceof Error ? err.message : String(err));
        }
      }
      if (uploadedCount > 0) {
        await loadDirectory(dir);
        showToast({
          message: ti("uploadedFilesToast", { count: uploadedCount }),
          tone: "ok",
        });
      }
    },
    [currentDir, cwd, connection, online, dialogs, ti, loadDirectory],
  );

  const handleUploadChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      await uploadFilesToCurrentDir(files);
    },
    [uploadFilesToCurrentDir],
  );

  const isFileDragEvent = (event: DragEvent<HTMLDivElement>): boolean => {
    const types = event.dataTransfer?.types;
    if (types && Array.from(types).includes("Files")) return true;
    return (event.dataTransfer?.files?.length ?? 0) > 0;
  };

  const handleExplorerDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!online || !(currentDir || cwd) || !isFileDragEvent(event)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingFiles(true);
    },
    [currentDir, cwd, online],
  );

  const handleExplorerDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!online || !(currentDir || cwd) || !isFileDragEvent(event)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "copy";
      }
    },
    [currentDir, cwd, online],
  );

  const handleExplorerDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (dragDepthRef.current <= 0) return;
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingFiles(false);
      }
    },
    [],
  );

  const handleExplorerDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!online || !(currentDir || cwd) || files.length === 0) return;
      event.preventDefault();
      void uploadFilesToCurrentDir(files);
    },
    [currentDir, cwd, online, uploadFilesToCurrentDir],
  );

  const handleRenameEntry = useCallback(
    async (entryPath: string, currentName: string) => {
      if (!connection || !online) return;
      const nextName = await dialogs.prompt(ti("renamePrompt"), {
        title: ti("rename"),
        initial: currentName,
        submitLabel: ti("rename"),
        cancelLabel: ti("cancel"),
      });
      if (nextName === null) return;
      const trimmed = nextName.trim();
      if (!trimmed || trimmed === currentName) return;
      if (!isValidEntryName(trimmed)) {
        await dialogs.alert(ti("invalidRenameName"));
        return;
      }
      const dirtyTabs = findDirtyFileTabsForPath(ownerKey, entryPath);
      if (dirtyTabs.length > 0) {
        const discard = await dialogs.confirm(
          ti("dirtyRenameConfirm", { name: currentName }),
          {
            title: ti("rename"),
            confirmLabel: ti("rename"),
            cancelLabel: ti("cancel"),
            destructive: true,
          },
        );
        if (!discard) return;
      }
      const nextPath = joinSiblingPath(entryPath, trimmed);
      try {
        const res = await connection.link.call("fs.rename", {
          from: entryPath,
          to: nextPath,
        });
        const actualTo = res?.path || nextPath;
        retargetOpenTabsAfterRename(ownerKey, entryPath, actualTo);
        if (activeFilePath && isSameOrDescendantPath(activeFilePath, entryPath)) {
          setActiveFilePath(rebaseRenamedPath(activeFilePath, entryPath, actualTo));
        }
        await loadDirectory(currentDir || cwd || "");
        setSearchRefreshNonce((n) => n + 1);
      } catch (err) {
        await dialogs.alert(err instanceof Error ? err.message : String(err));
      }
    },
    [activeFilePath, connection, currentDir, cwd, dialogs, loadDirectory, online, ownerKey, ti],
  );

  const handleDeleteEntry = useCallback(
    async (entryPath: string, currentName: string, isFile: boolean) => {
      if (!connection || !online) return;
      const dirtyTabs = findDirtyFileTabsForPath(ownerKey, entryPath);
      const confirmed = await dialogs.confirm(
        dirtyTabs.length > 0
          ? ti("dirtyDeleteConfirm", { name: currentName })
          : isFile
            ? ti("deleteFileConfirm", { name: currentName })
            : ti("deleteFolderConfirm", { name: currentName }),
        {
          title: isFile ? ti("deleteFileTitle") : ti("deleteFolderTitle"),
          confirmLabel: ti("delete"),
          cancelLabel: ti("cancel"),
          destructive: true,
        },
      );
      if (!confirmed) return;
      try {
        await connection.link.call("fs.delete", {
          path: entryPath,
          ...(isFile ? {} : { recursive: true }),
        });
        closeOpenTabsForDeletedPath(ownerKey, entryPath);
        if (activeFilePath && isSameOrDescendantPath(activeFilePath, entryPath)) {
          setActiveFilePath(undefined);
        }
        const targetDir = isSameOrDescendantPath(currentDir, entryPath)
          ? (parentDir ?? cwd ?? "")
          : (currentDir || cwd || "");
        await loadDirectory(targetDir);
        setSearchRefreshNonce((n) => n + 1);
      } catch (err) {
        await dialogs.alert(err instanceof Error ? err.message : String(err));
      }
    },
    [activeFilePath, connection, currentDir, cwd, dialogs, loadDirectory, online, ownerKey, parentDir, ti],
  );

  const toggleShowHidden = useCallback(() => {
    setShowHidden((prev) => {
      const next = !prev;
      saveLocal(STORAGE_KEYS.hiddenFilesShown, next);
      return next;
    });
  }, []);

  const handleOpenEntry = useCallback(
    (entryPath: string, isFile: boolean) => {
      if (isFile) {
        setActiveFilePath(entryPath);
        onOpenFile?.(entryPath);
      } else {
        setSearchQuery("");
        void loadDirectory(entryPath);
      }
    },
    [loadDirectory, onOpenFile],
  );

  const displayedEntries = searchHits ?? entries;
  const activeDirPath = currentDir || cwd || "";
  const effectiveParentDir =
    parentDir ??
    (activeDirPath && parentOfPath(activeDirPath) !== activeDirPath
      ? parentOfPath(activeDirPath)
      : undefined);
  const isSearching = Boolean(searchHits);

  return (
    <div
      className="ls-files-explorer inspector-panel-fill"
      data-testid="files-explorer-panel"
      data-dragging-files={isDraggingFiles ? "true" : undefined}
      onDragEnter={handleExplorerDragEnter}
      onDragOver={handleExplorerDragOver}
      onDragLeave={handleExplorerDragLeave}
      onDrop={handleExplorerDrop}
    >
      <div className="ls-files-header inspector-subbar">
        <div className="ls-files-header__left">
          <IconButton
            icon="arrow-up"
            size="icon-sm"
            label={ti("parentDir")}
            disabled={!effectiveParentDir || !online}
            onClick={() => {
              if (effectiveParentDir) void loadDirectory(effectiveParentDir);
            }}
          />
          <span
            className="ls-files-header__title ls-truncate"
            title={activeDirPath || "~"}
          >
            {folderDisplayName(activeDirPath)}
          </span>
        </div>

        <div className="ls-files-header__actions">
          <IconButton
            icon="refresh"
            size="icon-sm"
            label={ti("refresh")}
            loading={dirLoading}
            disabled={!online}
            onClick={() => {
              void loadDirectory();
            }}
          />

          <Menu
            label={ti("moreActions")}
            trigger={
              <IconButton
                icon="more-horizontal"
                size="icon-sm"
                label={ti("moreActions")}
              />
            }
          >
            <MenuCheckboxItem
              checked={showHidden}
              onCheckedChange={() => toggleShowHidden()}
            >
              {t("desktop.inspector.showHidden")}
            </MenuCheckboxItem>
            <MenuItem
              icon="folder-plus"
              disabled={!online || !activeDirPath}
              onSelect={() => {
                void handleCreateFolder();
              }}
            >
              {ti("newFolder")}
            </MenuItem>
            <MenuItem
              icon="upload"
              disabled={!online || !activeDirPath}
              onSelect={() => uploadInputRef.current?.click()}
            >
              {ti("uploadFiles")}
            </MenuItem>
            {activeDirPath ? (
              <>
                {openLocally ? (
                  <>
                    <MenuSeparator />
                    {editors.includes("vscode") ? (
                      <MenuItem
                        icon="code"
                        onSelect={() => {
                          void handleOpenExternal(activeDirPath, "vscode");
                        }}
                      >
                        {ti("openInVscode")}
                      </MenuItem>
                    ) : null}
                    {editors.includes("cursor") ? (
                      <MenuItem
                        icon="code"
                        onSelect={() => {
                          void handleOpenExternal(activeDirPath, "cursor");
                        }}
                      >
                        {ti("openInCursor")}
                      </MenuItem>
                    ) : null}
                    <MenuItem
                      icon="folder-open"
                      onSelect={() => {
                        void handleOpenExternal(activeDirPath, "reveal");
                      }}
                    >
                      {revealLabel}
                    </MenuItem>
                  </>
                ) : null}
                <MenuSeparator />
                <MenuItem
                  icon="terminal"
                  onSelect={() => {
                    void handleOpenExternal(activeDirPath, "terminal");
                  }}
                >
                  {ti("openInTerminal")}
                </MenuItem>
              </>
            ) : null}
          </Menu>

          <input
            ref={uploadInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              void handleUploadChange(e);
            }}
          />
        </div>
      </div>

      <div className="ls-files-search" ref={searchWrapRef}>
        <Input
          size="sm"
          type="search"
          leadingIcon="search"
          value={searchQuery}
          placeholder={ti("filterFilesPlaceholder")}
          aria-label={ti("filterFilesPlaceholder")}
          trailingSlot={
            searchQuery ? (
              <IconButton
                icon="close"
                size="icon-sm"
                label={ti("clearSearch")}
                onClick={() => setSearchQuery("")}
              />
            ) : undefined
          }
          onChange={(e) => setSearchQuery(e.target.value)}
        />
      </div>

      <div
        ref={listRef}
        className="ls-files-list inspector-files-list inspector-panel-scroll"
        role="list"
        onScroll={(event) => {
          if (!isSearching) {
            dirScrollMemoryRef.current.set(currentDir, event.currentTarget.scrollTop);
          }
        }}
      >
        {dirError ? (
          <EmptyState
            compact
            icon="folder"
            title={ti("missingDirTitle")}
            description={dirError}
            actions={
              <Button
                size="xs"
                variant="secondary"
                leadingIcon="folder-open"
                onClick={() => {
                  const homeDir =
                    connection?.store.getState().machine?.home ?? "";
                  setDirError(null);
                  setCurrentDir(homeDir);
                  void loadDirectory(homeDir);
                }}
              >
                {ti("openHomeDir")}
              </Button>
            }
          />
        ) : displayedEntries.length === 0 && isSearching ? (
          <EmptyState compact icon="search" title={ti("noSearchHitsTitle")} />
        ) : displayedEntries.length === 0 ? (
          <EmptyState
            compact
            icon="folder"
            title={ti("emptyDirTitle")}
            description={ti("emptyDirHiddenHint")}
            actions={
              <Button
                size="xs"
                variant="secondary"
                leadingIcon={showHidden ? "eye-off" : "eye"}
                onClick={toggleShowHidden}
              >
                {t("desktop.inspector.showHidden")}
              </Button>
            }
          />
        ) : (
          <>
          {dirTruncated && !isSearching ? (
            <div className="inspector-banner" role="status">
              <span>{ti("dirTruncatedNote")}</span>
            </div>
          ) : null}
          {displayedEntries.map((entry) => {
            const isFile = Boolean(entry.file);
            const entryPath =
              entry.path || joinChildPath(currentDir, entry.name);
            const { base, relDir } = isSearching
              ? splitSearchEntryLabel(entry.name)
              : { base: entry.name, relDir: "" };
            const nativeItems = (): NativeContextMenuItem[] => [
              { id: "open", label: base },
              { id: "sep-1", label: "", type: "separator" },
              ...(openLocally
                ? [
                    ...(editors.includes("vscode") ? [{ id: "vscode", label: ti("openInVscode") }] : []),
                    ...(editors.includes("cursor") ? [{ id: "cursor", label: ti("openInCursor") }] : []),
                    { id: "reveal", label: revealLabel },
                  ]
                : []),
              { id: "copyPath", label: t("desktop.menu.copyPath") },
              ...(isFile
                ? [{ id: "download", label: t("desktop.inspector.download") }]
                : []),
              { id: "sep-2", label: "", type: "separator" },
              { id: "rename", label: ti("rename") },
              { id: "delete", label: ti("delete") },
            ];

            return (
              <ContextMenu
                key={entryPath}
                label={base}
                nativeItems={nativeItems}
                onNativeSelect={(actionId) => {
                  if (actionId === "open") {
                    handleOpenEntry(entryPath, isFile);
                  } else if (
                    actionId === "vscode" ||
                    actionId === "cursor" ||
                    actionId === "reveal"
                  ) {
                    void handleOpenExternal(entryPath, actionId);
                  } else if (actionId === "copyPath") {
                    copyPath(entryPath);
                  } else if (actionId === "download" && isFile) {
                    void handleDownload(entryPath);
                  } else if (actionId === "rename") {
                    void handleRenameEntry(entryPath, base);
                  } else if (actionId === "delete") {
                    void handleDeleteEntry(entryPath, base, isFile);
                  }
                }}
                menu={
                  <>
                    <MenuItem
                      icon={isFile ? "file-code" : "folder-open"}
                      onSelect={() => handleOpenEntry(entryPath, isFile)}
                    >
                      {base}
                    </MenuItem>
                    <MenuSeparator />
                    {openLocally ? (
                      <>
                        {editors.includes("vscode") ? (
                          <MenuItem
                            icon="code"
                            onSelect={() => {
                              void handleOpenExternal(entryPath, "vscode");
                            }}
                          >
                            {ti("openInVscode")}
                          </MenuItem>
                        ) : null}
                        <MenuItem
                          icon="folder-open"
                          onSelect={() => {
                            void handleOpenExternal(entryPath, "reveal");
                          }}
                        >
                          {revealLabel}
                        </MenuItem>
                      </>
                    ) : null}
                    <MenuItem
                      icon="copy"
                      onSelect={() => copyPath(entryPath)}
                    >
                      {t("desktop.menu.copyPath")}
                    </MenuItem>
                    {isFile ? (
                      <MenuItem
                        icon="download"
                        onSelect={() => {
                          void handleDownload(entryPath);
                        }}
                      >
                        {t("desktop.inspector.download")}
                      </MenuItem>
                    ) : null}
                    <MenuSeparator />
                    <MenuItem
                      icon="edit"
                      disabled={!online}
                      onSelect={() => {
                        void handleRenameEntry(entryPath, base);
                      }}
                    >
                      {ti("rename")}
                    </MenuItem>
                    <MenuItem
                      icon="trash"
                      destructive
                      disabled={!online}
                      onSelect={() => {
                        void handleDeleteEntry(entryPath, base, isFile);
                      }}
                    >
                      {ti("delete")}
                    </MenuItem>
                  </>
                }
              >
                <button
                  type="button"
                  role="listitem"
                  data-selected={
                    activeFilePath === entryPath ? "true" : undefined
                  }
                  title={entryPath}
                  className="inspector-file-row"
                  onClick={() => handleOpenEntry(entryPath, isFile)}
                >
                  {isFile ? (
                    <FileExtBadge path={entryPath} />
                  ) : (
                    <DesktopIcon
                      name="folder"
                      size="sm"
                      className="inspector-file-row__folder-icon"
                    />
                  )}
                  <span className="inspector-file-row__name ls-truncate">
                    {base}
                  </span>
                  {relDir ? (
                    <span className="inspector-file-row__rel ls-truncate">
                      {relDir}
                    </span>
                  ) : null}
                  {isFile && entry.size !== undefined ? (
                    <span className="inspector-file-row__size" data-tabular="">
                      {formatByteSize(entry.size)}
                    </span>
                  ) : null}
                </button>
              </ContextMenu>
            );
          })}
          </>
        )}
      </div>

      {isDraggingFiles ? (
        <div
          className="ls-files-dropzone"
          role="region"
          aria-label={ti("dropFilesToUploadTitle")}
          data-testid="files-dropzone-overlay"
        >
          <div className="ls-files-dropzone__card">
            <DesktopIcon name="upload" size="lg" />
            <div className="ls-files-dropzone__title">
              {ti("dropFilesToUploadTitle")}
            </div>
            <div className="ls-files-dropzone__desc">
              {ti("dropFilesToUploadDesc", {
                dir: folderDisplayName(activeDirPath),
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
