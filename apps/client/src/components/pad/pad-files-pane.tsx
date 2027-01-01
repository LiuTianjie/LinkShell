import { FilesContent } from "@/screens/files-screen";

/** Dedicated iPad embedded file browser tool pane; never mounted on phones or iPhone Duo. */
export function PadFilesPane({
  initialPath,
  active = true,
  onPathChange,
}: {
  initialPath?: string;
  active?: boolean;
  onPathChange?: (path: string) => void;
}) {
  return <FilesContent active={active} initialPath={initialPath} embedded compact onPathChange={onPathChange} />;
}
