import { Platform } from "react-native";

/** The iOS major version, 0 elsewhere (or when the runtime doesn't say). */
export function iosMajorVersion(os: string = Platform.OS, version: string | number = Platform.Version): number {
  if (os !== "ios") return 0;
  const major = typeof version === "string" ? parseInt(version, 10) : Number(version);
  return Number.isFinite(major) ? major : 0;
}

/**
 * Bars that need a material of their own: iOS before 26. The app's bars are transparent so iOS 26
 * can draw its liquid glass and scroll edge effect under them; iOS 18 draws nothing there, so the
 * content would scroll under the status bar, the title and the tab labels with no backing.
 */
export function barsNeedMaterial(os: string = Platform.OS, version: string | number = Platform.Version): boolean {
  const major = iosMajorVersion(os, version);
  return os === "ios" && major > 0 && major < 26;
}

/** The system material those bars get: the one UIKit's own bars use. */
export const BAR_MATERIAL = "systemChromeMaterial" as const;

/** A transparent native header's options for that: the material before iOS 26, nothing on 26+. */
export function headerBarMaterial(): { headerBlurEffect?: typeof BAR_MATERIAL } {
  return barsNeedMaterial() ? { headerBlurEffect: BAR_MATERIAL } : {};
}
