import { baseName } from "./format";
import { localText } from "./locale-text";

export type FileNameValidationResult =
  | { ok: true; name: string }
  | { ok: false; error: string };

export type RenameTargetResult =
  | { ok: true; path: string; name: string }
  | { ok: false; error: string };

/** Strips trailing slashes while preserving a bare `/` or `C:\` root. */
function trimTrailingSeparators(path: string): string {
  if (path === "/" || /^[A-Za-z]:[\\/]?$/.test(path)) return path;
  return path.replace(/[\\/]+$/, "");
}

/** Validates a single directory or file entry name before sending `fs.rename`. */
export function validateFileName(raw: string, currentName?: string): FileNameValidationResult {
  const name = raw.trim();
  if (!name) return { ok: false, error: localText({ zh: "名称不能为空", en: "Name can't be empty", ja: "名前を入力してください" }) };
  if (name === "." || name === "..") return { ok: false, error: localText({ zh: "不能使用 . 或 .. 作为名称", en: "Can't use . or .. as a name", ja: ". や .. は名前に使えません" }) };
  if (/[\\/\0]/.test(name)) return { ok: false, error: localText({ zh: "名称不能包含路径分隔符（/ 或 \\）", en: "Name can't contain a path separator (/ or \\)", ja: "名前にパス区切り文字（/ または \\）は使えません" }) };
  if (name.length > 255) return { ok: false, error: localText({ zh: "名称过长（最多 255 个字符）", en: "Name is too long (255 characters max)", ja: "名前が長すぎます（最大 255 文字）" }) };
  if (currentName !== undefined && name === currentName) {
    return { ok: false, error: localText({ zh: "新名称与当前名称相同", en: "That's already the name", ja: "現在の名前と同じです" }) };
  }
  return { ok: true, name };
}

/** Computes the sibling target path for `fs.rename` from `sourcePath` and `nextName`. */
export function renameTargetPath(sourcePath: string, nextName: string): RenameTargetResult {
  const cleanSource = trimTrailingSeparators(sourcePath);
  const currentName = baseName(cleanSource);
  const validation = validateFileName(nextName, currentName);
  if (!validation.ok) return validation;

  const sepIndex = Math.max(cleanSource.lastIndexOf("/"), cleanSource.lastIndexOf("\\"));
  if (sepIndex < 0) {
    return { ok: true, path: validation.name, name: validation.name };
  }
  const sep = cleanSource[sepIndex] ?? "/";
  const dir = cleanSource.slice(0, sepIndex);
  if (!dir) {
    return { ok: true, path: `${sep}${validation.name}`, name: validation.name };
  }
  return { ok: true, path: `${dir}${sep}${validation.name}`, name: validation.name };
}

/** Returns true when `candidate` equals `target` or lies nested underneath it. */
export function isSameOrChildPath(candidate: string | null | undefined, target: string): boolean {
  if (!candidate) return false;
  const normCandidate = trimTrailingSeparators(candidate);
  const normTarget = trimTrailingSeparators(target);
  if (normCandidate === normTarget) return true;
  return (
    normCandidate.startsWith(`${normTarget}/`) ||
    normCandidate.startsWith(`${normTarget}\\`)
  );
}

/** Updates a selected/open file path when an entry or ancestor folder is renamed. */
export function rewritePathPrefix(currentPath: string, oldPrefix: string, newPrefix: string): string {
  const normCurrent = trimTrailingSeparators(currentPath);
  const normOld = trimTrailingSeparators(oldPrefix);
  const normNew = trimTrailingSeparators(newPrefix);
  if (normCurrent === normOld) return normNew;
  if (normCurrent.startsWith(`${normOld}/`) || normCurrent.startsWith(`${normOld}\\`)) {
    return `${normNew}${normCurrent.slice(normOld.length)}`;
  }
  return currentPath;
}

export function deleteConfirmCopy(target: { name: string; isFile: boolean }): {
  title: string;
  message: string;
} {
  if (target.isFile) {
    return {
      title: localText({ zh: "删除文件？", en: "Delete File?", ja: "ファイルを削除しますか？" }),
      message: localText({ zh: `将永久删除「${target.name}」，此操作无法撤销。`, en: `“${target.name}” will be deleted permanently. This can't be undone.`, ja: `「${target.name}」を完全に削除します。元に戻せません。` }),
    };
  }
  return {
    title: localText({ zh: "删除文件夹？", en: "Delete Folder?", ja: "フォルダを削除しますか？" }),
    message: localText({ zh: `将删除文件夹「${target.name}」及其中的全部内容，此操作无法撤销。`, en: `The folder “${target.name}” and everything in it will be deleted. This can't be undone.`, ja: `フォルダ「${target.name}」と中身をすべて削除します。元に戻せません。` }),
  };
}
