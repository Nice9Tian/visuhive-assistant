import type { FileBackend, FileManifestItem } from './types.ts';

export interface ResolvedFilePath {
  folderSegments: string[];
  leafTitle: string;
  folderPathKey: string;
}

export interface DirectFileNode {
  file: FileManifestItem;
  leafTitle: string;
  folderSegments: string[];
  folderPathKey: string;
}

export interface FolderCardNode {
  name: string;
  path: string[];
  pathKey: string;
  fileCount: number;
  subfolderCount: number;
  totalBytes: number;
  descendantIds: string[];
  latestUpdatedAt: string;
  backends: FileBackend[];
  hasProtected: boolean;
  hasSecret: boolean;
  previewNames: string[];
  directEntryCount: number;
}

export interface DirectoryLevel {
  currentPath: string[];
  folders: FolderCardNode[];
  directFiles: DirectFileNode[];
  descendantIds: string[];
  totalFiles: number;
  totalBytes: number;
}

export interface EncodedUploadTargetPath {
  group: string | undefined;
  title: string | undefined;
  targetSegments: string[];
}

const BACKEND_ORDER: readonly FileBackend[] = ['visuhive', 'neco-linux', 'google-drive'];
const MAX_GROUP_LEN = 80;
const MAX_SUBPREFIX_LEN = 150;
const MAX_TITLE_LEN = 200;

/**
 * 将路径字符串按 `/` 切分并清洗：去除空白、空段、`.` 与 `..`。
 */
export function splitPathSegments(raw?: string | null): string[] {
  if (!raw) return [];
  return String(raw)
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * 将文件的 `group` 与 `title` 合并解析为统一目录树路径与末级显示标题。
 */
export function resolveFileHierarchyPath(
  file: Pick<FileManifestItem, 'group' | 'title' | 'fileName'>,
): ResolvedFilePath {
  const groupSegments = splitPathSegments(file.group);
  const rawTitle = (file.title || file.fileName || '').trim();
  const titleParts = splitPathSegments(rawTitle);

  let titleDirSegments: string[];
  let leafTitle: string;

  if (titleParts.length >= 2) {
    titleDirSegments = titleParts.slice(0, -1);
    leafTitle = titleParts[titleParts.length - 1]!;
    if (
      groupSegments.length > 0
      && titleDirSegments.length >= groupSegments.length
      && groupSegments.every((seg, i) => titleDirSegments[i] === seg)
    ) {
      titleDirSegments = titleDirSegments.slice(groupSegments.length);
    }
  } else {
    titleDirSegments = [];
    leafTitle = titleParts[0] || rawTitle || file.fileName;
  }

  const folderSegments = [...groupSegments, ...titleDirSegments];
  return {
    folderSegments,
    leafTitle,
    folderPathKey: folderSegments.join('/'),
  };
}

export function isPathPrefix(
  folderSegments: readonly string[],
  prefix: readonly string[],
): boolean {
  if (folderSegments.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (folderSegments[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * 当目标路径下已无任何文件时，逐级向上回退到最近的非空祖先路径（直至根目录 `[]`）。
 */
export function clampValidFolderPath(
  files: ReadonlyArray<Pick<FileManifestItem, 'group' | 'title' | 'fileName'>>,
  desiredPath: readonly string[],
): string[] {
  if (desiredPath.length === 0) return [];
  const allPaths = files.map((file) => resolveFileHierarchyPath(file).folderSegments);
  for (let len = desiredPath.length; len > 0; len -= 1) {
    const candidate = desiredPath.slice(0, len);
    if (allPaths.some((segs) => isPathPrefix(segs, candidate))) {
      return candidate;
    }
  }
  return [];
}

function parseTimestampMs(raw: string): number {
  if (!raw) return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return num < 1e12 ? num * 1000 : num;
  }
  return Date.parse(trimmed.replace(' ', 'T'));
}

function isTimestampNewer(candidate: string, current: string): boolean {
  if (!candidate) return false;
  if (!current) return true;
  const a = parseTimestampMs(candidate);
  const b = parseTimestampMs(current);
  if (!Number.isNaN(a) && !Number.isNaN(b)) {
    return a > b;
  }
  return candidate > current;
}

interface FolderAccumulator {
  name: string;
  path: string[];
  pathKey: string;
  fileCount: number;
  directSubfolderSet: Set<string>;
  directChildFileNames: string[];
  totalBytes: number;
  descendantIds: string[];
  latestUpdatedAt: string;
  backendSet: Set<FileBackend>;
  hasProtected: boolean;
  hasSecret: boolean;
}

/**
 * 构建指定目录层级下的子文件夹卡片列表与直属文件列表。
 */
export function buildDirectoryLevel(
  files: ReadonlyArray<FileManifestItem>,
  currentPath: readonly string[],
): DirectoryLevel {
  const normalizedCurrent = currentPath.slice();
  const folderMap = new Map<string, FolderAccumulator>();
  const directFiles: DirectFileNode[] = [];
  const descendantIds: string[] = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const file of files) {
    const resolved = resolveFileHierarchyPath(file);
    if (!isPathPrefix(resolved.folderSegments, normalizedCurrent)) {
      continue;
    }

    const size = Number.isFinite(file.size) && file.size > 0 ? file.size : 0;
    descendantIds.push(file.id);
    totalFiles += 1;
    totalBytes += size;

    if (resolved.folderSegments.length === normalizedCurrent.length) {
      directFiles.push({
        file,
        leafTitle: resolved.leafTitle,
        folderSegments: resolved.folderSegments,
        folderPathKey: resolved.folderPathKey,
      });
      continue;
    }

    const nextSeg = resolved.folderSegments[normalizedCurrent.length]!;
    let acc = folderMap.get(nextSeg);
    if (!acc) {
      const path = [...normalizedCurrent, nextSeg];
      acc = {
        name: nextSeg,
        path,
        pathKey: path.join('/'),
        fileCount: 0,
        directSubfolderSet: new Set<string>(),
        directChildFileNames: [],
        totalBytes: 0,
        descendantIds: [],
        latestUpdatedAt: '',
        backendSet: new Set<FileBackend>(),
        hasProtected: false,
        hasSecret: false,
      };
      folderMap.set(nextSeg, acc);
    }

    acc.fileCount += 1;
    acc.totalBytes += size;
    acc.descendantIds.push(file.id);
    acc.backendSet.add(file.backend || 'visuhive');
    if (file.protected) acc.hasProtected = true;
    if (file.access === 'secret') acc.hasSecret = true;

    const ts = file.updatedAt || file.createdAt || '';
    if (isTimestampNewer(ts, acc.latestUpdatedAt)) {
      acc.latestUpdatedAt = ts;
    }

    if (resolved.folderSegments.length > normalizedCurrent.length + 1) {
      acc.directSubfolderSet.add(resolved.folderSegments[normalizedCurrent.length + 1]!);
    } else {
      acc.directChildFileNames.push(resolved.leafTitle);
    }
  }

  const folders: FolderCardNode[] = [...folderMap.values()]
    .map((acc) => {
      const sortedSubfolders = [...acc.directSubfolderSet].sort((a, b) =>
        a.localeCompare(b, 'zh-Hans-CN'),
      );
      const previewNames: string[] = [];
      for (const name of sortedSubfolders) {
        if (previewNames.length >= 3) break;
        previewNames.push(name);
      }
      for (const name of acc.directChildFileNames) {
        if (previewNames.length >= 3) break;
        previewNames.push(name);
      }
      const backends = BACKEND_ORDER.filter((b) => acc.backendSet.has(b));

      return {
        name: acc.name,
        path: acc.path,
        pathKey: acc.pathKey,
        fileCount: acc.fileCount,
        subfolderCount: sortedSubfolders.length,
        totalBytes: acc.totalBytes,
        descendantIds: acc.descendantIds,
        latestUpdatedAt: acc.latestUpdatedAt,
        backends,
        hasProtected: acc.hasProtected,
        hasSecret: acc.hasSecret,
        previewNames,
        directEntryCount: sortedSubfolders.length + acc.directChildFileNames.length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

  return {
    currentPath: normalizedCurrent,
    folders,
    directFiles,
    descendantIds,
    totalFiles,
    totalBytes,
  };
}

function truncateBaseNamePreservingExt(baseName: string, maxLen: number): string {
  if (baseName.length <= maxLen) return baseName;
  if (maxLen <= 1) return baseName.slice(0, Math.max(0, maxLen));
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const ext = baseName.slice(dotIdx);
    if (ext.length < maxLen) {
      return `${baseName.slice(0, maxLen - ext.length)}${ext}`;
    }
  }
  return baseName.slice(0, maxLen);
}

/**
 * 将当前目录路径 + 可选子目录输入 + 上传文件名编码为云盘 `group` 与 `title`。
 * 保持 `group` 为一级目录名（兼容 `visuhive_file_list(group=...)`），
 * 多级子目录通过 `title` 中的 `/` 前缀表示，并确保超长文件名截断时绝不丢失子路径前缀。
 */
export function encodeUploadTargetPath(
  currentPath: readonly string[],
  extraPathInput: string,
  rawFileName: string,
): EncodedUploadTargetPath {
  const targetSegments = [
    ...currentPath.flatMap((seg) => splitPathSegments(seg)),
    ...splitPathSegments(extraPathInput),
  ];

  const baseCandidate = (splitPathSegments(rawFileName).pop() || rawFileName || '')
    .replace(/[\r\n\0/]/g, '')
    .trim();
  const cleanBaseName =
    !baseCandidate || baseCandidate === '.' || baseCandidate === '..'
      ? 'upload.bin'
      : baseCandidate;

  if (targetSegments.length === 0) {
    return {
      group: undefined,
      title: undefined,
      targetSegments,
    };
  }

  if (targetSegments.length === 1) {
    return {
      group: targetSegments[0]!.slice(0, MAX_GROUP_LEN),
      title: undefined,
      targetSegments,
    };
  }

  const group = targetSegments[0]!.slice(0, MAX_GROUP_LEN);
  const subPrefix = targetSegments
    .slice(1)
    .join('/')
    .slice(0, MAX_SUBPREFIX_LEN)
    .replace(/\/+$/, '');

  const prefixWithSlash = subPrefix ? `${subPrefix}/` : '';
  const maxBaseLen = Math.max(1, MAX_TITLE_LEN - prefixWithSlash.length);
  const fittedBase = truncateBaseNamePreservingExt(cleanBaseName, maxBaseLen);
  const title = `${prefixWithSlash}${fittedBase}`;

  return {
    group,
    title,
    targetSegments,
  };
}
