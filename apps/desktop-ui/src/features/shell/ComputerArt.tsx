import { useEffect, useState } from "react";
import type { HostLink, Locale } from "@linkshell/client-core";
import type { MachineFormFactor, MachineInfo } from "@linkshell/wire";
import { STORAGE_KEYS, readLocal, saveLocal, type Computer } from "../../core";

import airArt from "../../assets/computers/air.webp";
import allInOneArt from "../../assets/computers/computer.png";
import genericArt from "../../assets/computers/generic.webp";
import miniArt from "../../assets/computers/mini.webp";
import notebookArt from "../../assets/computers/notebook.webp";
import studioArt from "../../assets/computers/studio.webp";
import towerArt from "../../assets/computers/tower.webp";
import "./ComputerArt.css";

type ComputerIllustrationKind =
  | "air"
  | "notebook"
  | "studio"
  | "mini"
  | "tower"
  | "allInOne"
  | "generic";

type ComputerProfile = Pick<
  MachineInfo,
  "platform" | "formFactor" | "hardwareModel"
>;

interface SavedComputerProfile extends ComputerProfile {
  peerId: string;
}

const ART_BY_KIND: Record<ComputerIllustrationKind, string> = {
  air: airArt,
  notebook: notebookArt,
  studio: studioArt,
  mini: miniArt,
  tower: towerArt,
  allInOne: allInOneArt,
  generic: genericArt,
};

const WIDTH_PROPORTIONS: Record<ComputerIllustrationKind, number> = {
  air: 0.94,
  notebook: 0.9,
  studio: 0.74,
  mini: 0.74,
  tower: 0.96,
  allInOne: 0.82,
  generic: 0.88,
};

const HEIGHT_SCALE: Partial<Record<ComputerIllustrationKind, number>> = {
  studio: 0.86,
  mini: 0.74,
  allInOne: 0.94,
  generic: 0.94,
};

const CHASSIS_LABELS: Record<
  MachineFormFactor,
  Record<Locale, string>
> = {
  notebook: { zh: "笔记本", en: "Notebook", ja: "ノート" },
  "mac-mini": { zh: "Mac mini", en: "Mac mini", ja: "Mac mini" },
  tower: { zh: "塔式台式机", en: "Tower", ja: "タワー" },
  desktop: { zh: "台式机", en: "Desktop", ja: "デスクトップ" },
  "all-in-one": { zh: "一体机", en: "All-in-one", ja: "一体型" },
};

const ARTWORK_STORAGE_PREFIX = "linkshell.desktop.computerArt.v1:";
const MAX_ARTWORK_CACHE = 24;
const artworkMemory = new Map<string, string>();
const artworkInflight = new WeakMap<HostLink, { id: string; promise: Promise<string | undefined> }>();
const profileMemory = new Map<string, SavedComputerProfile>();
let profilesHydrated = false;

function ensureProfilesHydrated(): void {
  if (profilesHydrated) return;
  profilesHydrated = true;
  const saved = readLocal<Record<string, SavedComputerProfile>>(STORAGE_KEYS.computerProfiles, {});
  if (!saved || typeof saved !== "object") return;
  for (const [peerId, entry] of Object.entries(saved)) {
    if (entry && typeof entry.platform === "string" && entry.peerId === peerId) {
      profileMemory.set(peerId, entry);
    }
  }
}

export function rememberComputerProfile(peerId: string | undefined, machine: MachineInfo | undefined): void {
  if (!peerId || !machine || machine.locked) return;
  ensureProfilesHydrated();
  const next: SavedComputerProfile = {
    peerId,
    platform: machine.platform,
    formFactor: machine.formFactor,
    hardwareModel: machine.platform === "darwin" ? machine.hardwareModel : undefined,
  };
  const prev = profileMemory.get(peerId);
  if (
    prev &&
    prev.platform === next.platform &&
    prev.formFactor === next.formFactor &&
    prev.hardwareModel?.family === next.hardwareModel?.family &&
    prev.hardwareModel?.productName === next.hardwareModel?.productName &&
    prev.hardwareModel?.artworkId === next.hardwareModel?.artworkId
  ) {
    return;
  }
  profileMemory.set(peerId, next);
  const snapshot: Record<string, SavedComputerProfile> = {};
  for (const [id, entry] of profileMemory.entries()) snapshot[id] = entry;
  saveLocal(STORAGE_KEYS.computerProfiles, snapshot);
}

export function resolveComputerProfile(
  computer: Computer | undefined,
  liveMachine?: MachineInfo | null,
): ComputerProfile {
  ensureProfilesHydrated();
  const peer = computer?.machine;
  const peerId = peer?.id;
  const cached = peerId ? profileMemory.get(peerId) : undefined;
  const platform = liveMachine?.platform ?? peer?.platform ?? cached?.platform ?? "";
  if (liveMachine?.locked || (!liveMachine && peer?.locked)) {
    return { platform };
  }
  if (liveMachine) {
    return {
      platform: liveMachine.platform,
      formFactor: liveMachine.formFactor,
      hardwareModel: liveMachine.platform === "darwin" ? liveMachine.hardwareModel : undefined,
    };
  }
  const verified = cached?.platform === platform ? cached : undefined;
  const formFactor = peer?.formFactor ?? verified?.formFactor;
  return {
    platform,
    formFactor,
    hardwareModel: verified?.formFactor === formFactor ? verified?.hardwareModel : undefined,
  };
}

function computerIllustrationKind(profile?: ComputerProfile): ComputerIllustrationKind {
  switch (profile?.hardwareModel?.family) {
    case "MacBook Air":
      return "air";
    case "MacBook Pro":
    case "MacBook":
      return "notebook";
    case "Mac Studio":
      return "studio";
    case "Mac mini":
      return "mini";
  }
  switch (profile?.formFactor) {
    case "mac-mini":
      return "mini";
    case "notebook":
      return "notebook";
    case "all-in-one":
      return "allInOne";
    case "tower":
    case "desktop":
      if (profile.platform === "win32") return "tower";
  }
  return "generic";
}

export function formatComputerModel(profile: ComputerProfile, locale: Locale): string | undefined {
  if (profile.hardwareModel?.family) return profile.hardwareModel.family;
  if (profile.formFactor) return CHASSIS_LABELS[profile.formFactor]?.[locale];
  return undefined;
}

function rememberArtwork(id: string, uri: string): void {
  if (artworkMemory.has(id)) artworkMemory.delete(id);
  else if (artworkMemory.size >= MAX_ARTWORK_CACHE) {
    const oldest = artworkMemory.keys().next().value;
    if (oldest) artworkMemory.delete(oldest);
  }
  artworkMemory.set(id, uri);
}

function readStoredArtwork(id: string): string | undefined {
  try {
    if (typeof window === "undefined" || !window.localStorage) return undefined;
    const raw = window.localStorage.getItem(`${ARTWORK_STORAGE_PREFIX}${id}`);
    return raw ? `data:image/webp;base64,${raw}` : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredArtwork(id: string, webpBase64: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(`${ARTWORK_STORAGE_PREFIX}${id}`, webpBase64);
  } catch {
    // Storage quota exceeded or unavailable; in-memory cache still retains it for this session.
  }
}

function fetchHostArtwork(id: string, link: HostLink): Promise<string | undefined> {
  const existing = artworkInflight.get(link);
  if (existing?.id === id) return existing.promise;
  const promise = link
    .call("machine.artwork", { id })
    .then(({ webp }) => {
      if (!webp) return undefined;
      writeStoredArtwork(id, webp);
      return `data:image/webp;base64,${webp}`;
    })
    .catch(() => undefined)
    .finally(() => {
      if (artworkInflight.get(link)?.promise === promise) {
        artworkInflight.delete(link);
      }
    });
  artworkInflight.set(link, { id, promise });
  return promise;
}

function useOfficialComputerArtwork(
  artworkId: string | undefined,
  link: HostLink | undefined,
  canFetch: boolean,
): string | undefined {
  const [resolved, setResolved] = useState<{ id: string; uri: string } | undefined>(() => {
    if (!artworkId) return undefined;
    const cached = artworkMemory.get(artworkId) ?? readStoredArtwork(artworkId);
    if (cached) {
      rememberArtwork(artworkId, cached);
      return { id: artworkId, uri: cached };
    }
    return undefined;
  });

  useEffect(() => {
    if (!artworkId) return undefined;
    const mem = artworkMemory.get(artworkId);
    if (mem) {
      rememberArtwork(artworkId, mem);
      setResolved({ id: artworkId, uri: mem });
      return undefined;
    }
    const stored = readStoredArtwork(artworkId);
    if (stored) {
      rememberArtwork(artworkId, stored);
      setResolved({ id: artworkId, uri: stored });
      return undefined;
    }
    if (!canFetch || !link) return undefined;
    let alive = true;
    void fetchHostArtwork(artworkId, link).then((uri) => {
      if (alive && uri) {
        rememberArtwork(artworkId, uri);
        setResolved({ id: artworkId, uri });
      }
    });
    return () => {
      alive = false;
    };
  }, [artworkId, link, canFetch]);

  if (!artworkId) return undefined;
  return artworkMemory.get(artworkId) ?? (resolved?.id === artworkId ? resolved.uri : undefined);
}

interface ComputerArtProps {
  profile: ComputerProfile;
  link?: HostLink;
  canFetchArtwork?: boolean;
  width?: number;
  height?: number;
  className?: string;
}

/**
 * Hardware product illustration matching the mobile app (`ComputerArt`):
 * renders the authenticated Mac's official AppKit artwork (`machine.artwork`) when available,
 * and falls back cleanly to form-factor studio renders (`MacBook Air`, `MacBook Pro`,
 * `Mac Studio`, `Mac mini`, `Windows Tower`, `All-in-One`, or neutral display).
 */
export function ComputerArt({
  profile,
  link,
  canFetchArtwork = false,
  width = 58,
  height = 44,
  className,
}: ComputerArtProps) {
  const kind = computerIllustrationKind(profile);
  const officialUri = useOfficialComputerArtwork(
    profile.hardwareModel?.artworkId,
    link,
    canFetchArtwork,
  );
  const src = officialUri ?? ART_BY_KIND[kind];
  const imgW = officialUri
    ? width * (kind === "mini" ? 0.74 : kind === "studio" ? 0.76 : 0.94)
    : width * WIDTH_PROPORTIONS[kind];
  const imgH = officialUri
    ? height * 0.94
    : height * (HEIGHT_SCALE[kind] ?? 1);

  return (
    <span
      className={className ? `ls-computer-art ${className}` : "ls-computer-art"}
      data-kind={kind}
      aria-hidden="true"
      style={{ inlineSize: width, blockSize: height }}
    >
      <img
        src={src}
        alt=""
        draggable={false}
        className="ls-computer-art__img"
        style={{ maxInlineSize: imgW, maxBlockSize: imgH }}
      />
    </span>
  );
}
