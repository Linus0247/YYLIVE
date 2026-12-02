import { collectFromJsonPayload, type TaskCandidate } from './taskHints.ts';
import type { VideoAuthModeId, VideoExecutor } from './videoTasks.ts';

export interface TaskProbeLog {
  action: string;
  status: number;
  httpOk: boolean;
  message?: string;
  found: number;
  preview: string;
}

export interface TaskProbeResult {
  tasks: TaskCandidate[];
  logs: TaskProbeLog[];
  attempted: number;
}

const MUTATING_ACTION_RE =
  /^(?:do_|claim|spin|buy|sell|sync|checkin|check_in|start_|finish|complete|watch|use_|open_|upgrade|upgrade_)/i;

const LIST_ACTION_RE = /(list|get|all|tasks?|quest|mission|video|ads?|reward|daily)/i;

const LIST_ACTIONS_HINT_RE =
  /(video|ads|reward|watch|list|get_tasks|task_list|tasks|quest|mission)/i;

const DEFAULT_LIST_ACTIONS = [
  'get_tasks',
  'task_list',
  'tasks',
  'get_task_list',
  'get_daily_tasks',
  'video_tasks',
  'get_video_tasks',
  'ads_tasks',
  'get_ads_tasks',
  'list_tasks',
];

function pickCandidates(actions: readonly string[]): string[] {
  const picked: string[] = [];
  const pushUnique = (action: string) => {
    const name = action.trim();
    if (!name || name.length > 40) return;
    if (MUTATING_ACTION_RE.test(name)) return;
    if (picked.some((a) => a.toLowerCase() === name.toLowerCase())) return;
    picked.push(name);
  };

  for (const action of actions) {
    if (!LIST_ACTIONS_HINT_RE.test(action)) continue;
    if (!LIST_ACTION_RE.test(action)) continue;
    pushUnique(action);
  }
  for (const action of DEFAULT_LIST_ACTIONS) pushUnique(action);

  return picked.slice(0, 12);
}

/**
 * Nhiều game giấu nhiệm vụ video ở API: tab Video chỉ render khi client gọi
 * một action trả JSON danh sách nhiệm vụ. Hàm này gọi thử một loạt action
 * "đọc danh sách" (không đụng tới action nhận thưởng) rồi gom taskId/title về.
 */
export async function probeTaskLists(params: {
  pageOrigin: string;
  initData: string;
  authMode: VideoAuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  syncUrl?: string;
  actions: readonly string[];
  execute: VideoExecutor;
  /** Giới hạn số action gọi thử (mặc định 12) */
  limit?: number;
}): Promise<TaskProbeResult> {
  const endpoint = params.syncUrl || '';
  const logs: TaskProbeLog[] = [];
  if (!endpoint) {
    return {
      tasks: [],
      logs: [
        {
          action: '(không có endpoint)',
          status: 0,
          httpOk: false,
          message: 'Chưa xác định được tệp PHP nhận lệnh — quét lại game ở Bước 3.',
          found: 0,
          preview: '',
        },
      ],
      attempted: 0,
    };
  }

  const sink = new Map<string, TaskCandidate>();
  const candidates = pickCandidates(params.actions).slice(
    0,
    Math.max(1, Math.min(12, params.limit ?? 12)),
  );
  let attempted = 0;

  for (const action of candidates) {
    attempted += 1;
    const body = `initData={{initDataUrl}}&startParam=&action=${encodeURIComponent(
      action,
    )}&sellAmount=0&taskId=0&url=&wallet=`;
    const before = sink.size;
    try {
      const res = await params.execute({
        url: endpoint,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: 'form',
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body,
      });

      if (res.isJson && res.json) {
        collectFromJsonPayload(res.json, params.pageOrigin, sink);
      }

      logs.push({
        action,
        status: res.status,
        httpOk: res.ok,
        message: res.appMessage,
        found: sink.size - before,
        preview: (res.appMessage || res.textPreview || '').slice(0, 160),
      });
    } catch (err) {
      logs.push({
        action,
        status: 0,
        httpOk: false,
        message: err instanceof Error ? err.message : 'Lỗi không xác định',
        found: 0,
        preview: '',
      });
    }
  }

  return { tasks: Array.from(sink.values()), logs, attempted };
}
