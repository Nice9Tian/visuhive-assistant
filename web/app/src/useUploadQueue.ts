import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, NotLoggedInError, uploadFileInChunks } from './api.ts';
import type { BlobUsageInfo, FileManifestItem } from './types.ts';

export type UploadTaskStatus = 'uploading' | 'done' | 'error';

export interface UploadTask {
  key: string;
  name: string;
  size: number;
  mimeType: string;
  group: string | undefined;
  title?: string | undefined;
  targetPathLabel?: string | undefined;
  status: UploadTaskStatus;
  percent: number;
  error: string | null;
  /** 上传成功后的云盘文件记录。 */
  file: FileManifestItem | null;
}

export interface AddUploadFilesOptions {
  group?: string;
  title?: string;
  targetPathLabel?: string;
  resolveTitle?: (file: File) => string | undefined;
  resolveTarget?: (file: File) => {
    group?: string;
    title?: string;
    targetPathLabel?: string;
  };
}

interface UseUploadQueueOptions {
  csrfToken: string;
  /** 每个文件上传成功后立刻回调，用于同步主列表的文件清单与配额。 */
  onUploaded?: (file: FileManifestItem, usage: BlobUsageInfo) => void;
  /** 同时进行的上传数（默认 2）。 */
  concurrency?: number;
}

let taskSeq = 0;

/**
 * 分块上传队列：同一时刻最多 `concurrency` 个文件在传，其余排队；
 * 组件卸载时取消全部进行中的上传（服务端回收 `.part`）。
 */
export function useUploadQueue({ csrfToken, onUploaded, concurrency = 2 }: UseUploadQueueOptions) {
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const filesRef = useRef(new Map<string, File>());
  const controllersRef = useRef(new Map<string, AbortController>());
  const pendingRef = useRef<string[]>([]);
  const runningRef = useRef(0);
  const csrfRef = useRef(csrfToken);
  csrfRef.current = csrfToken;
  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;
  const tasksRef = useRef<UploadTask[]>([]);
  const unmountedRef = useRef(false);

  // 任务列表以 ref 为准（同步可读），再同步到 state 触发渲染，避免 pump 读到尚未提交的旧列表。
  const commit = useCallback((next: UploadTask[]) => {
    tasksRef.current = next;
    setTasks(next);
  }, []);

  const patchTask = useCallback((key: string, patch: Partial<UploadTask>) => {
    commit(tasksRef.current.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  }, [commit]);

  const pump = useCallback(() => {
    while (runningRef.current < concurrency && pendingRef.current.length > 0) {
      const key = pendingRef.current.shift() as string;
      const file = filesRef.current.get(key);
      const task = tasksRef.current.find((t) => t.key === key);
      if (!file || !task) continue;
      const controller = new AbortController();
      controllersRef.current.set(key, controller);
      runningRef.current += 1;
      void (async () => {
        try {
          const res = await uploadFileInChunks({
            file,
            csrfToken: csrfRef.current,
            ...(task.group ? { group: task.group } : {}),
            ...(task.title ? { title: task.title } : {}),
            signal: controller.signal,
            onProgress: (info) => patchTask(key, { percent: info.percent }),
          });
          if (!unmountedRef.current) {
            patchTask(key, { status: 'done', percent: 100, file: res.file, error: null });
            onUploadedRef.current?.(res.file, res.usage);
          }
        } catch (err) {
          if (!unmountedRef.current && !controller.signal.aborted) {
            if (!(err instanceof NotLoggedInError)) {
              patchTask(key, {
                status: 'error',
                error: err instanceof ApiError ? err.message : '上传失败，请重试。',
              });
            }
          }
        } finally {
          controllersRef.current.delete(key);
          filesRef.current.delete(key);
          runningRef.current -= 1;
          if (!unmountedRef.current) pump();
        }
      })();
    }
  }, [concurrency, patchTask]);

  const addFiles = useCallback((files: File[], opts: AddUploadFilesOptions = {}): UploadTask[] => {
    const created: UploadTask[] = [];
    for (const file of files) {
      taskSeq += 1;
      const key = `upload-${taskSeq}`;
      const resolved = opts.resolveTarget?.(file);
      const group = resolved ? resolved.group : opts.group;
      const title = resolved
        ? resolved.title
        : (opts.resolveTitle ? opts.resolveTitle(file) : opts.title);
      const targetPathLabel = resolved ? resolved.targetPathLabel : opts.targetPathLabel;
      const task: UploadTask = {
        key,
        name: file.name || 'upload.bin',
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        group,
        title,
        targetPathLabel,
        status: 'uploading',
        percent: 0,
        error: null,
        file: null,
      };
      filesRef.current.set(key, file);
      pendingRef.current.push(key);
      created.push(task);
    }
    if (created.length > 0) {
      commit([...tasksRef.current, ...created]);
      pump();
    }
    return created;
  }, [commit, pump]);

  /** 取消（若仍在上传/排队）并从列表移除。 */
  const remove = useCallback((key: string) => {
    pendingRef.current = pendingRef.current.filter((k) => k !== key);
    controllersRef.current.get(key)?.abort();
    filesRef.current.delete(key);
    commit(tasksRef.current.filter((t) => t.key !== key));
  }, [commit]);

  /** 移除全部已结束（成功/失败）的任务，仅保留仍在上传的。 */
  const clearFinished = useCallback(() => {
    commit(tasksRef.current.filter((t) => t.status === 'uploading'));
  }, [commit]);

  useEffect(() => {
    unmountedRef.current = false;
    const controllers = controllersRef.current;
    return () => {
      unmountedRef.current = true;
      pendingRef.current = [];
      for (const c of controllers.values()) c.abort();
    };
  }, []);

  const uploading = tasks.some((t) => t.status === 'uploading');
  return { tasks, addFiles, remove, clearFinished, uploading };
}
