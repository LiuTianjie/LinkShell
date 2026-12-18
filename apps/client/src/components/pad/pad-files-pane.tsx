import { FilesContent } from "@/screens/files-screen";

/** Dedicated iPad embedded file browser tool pane; never mounted on phones or iPhone Duo. */
export function PadFilesPane({
  initialPath,
  onPathChange,
}: {
  initialPath?: string;
  onPathChange?: (path: string) => void;
}) {
  return <FilesContent initialPath={initialPath} embedded compact onPathChange={onPathChange} />;
}
