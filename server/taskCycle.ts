import {
  runVideoTask,
  type VideoAuthModeId,
  type VideoExecutor,
  type VideoTaskDef,
  type VideoTaskRunResult,
} from './videoTasks.ts';
import { collectFromJsonPayload, type TaskCandidate } from './taskHints.ts';

/**
 * Bộ chạy vòng "Nhiệm vụ Ads + Bonus 3-4-5"
 * ------------------------------------------------------------------
 * Game dạng này thường khoá các nhiệm vụ quảng cáo phía sau một cổng:
 *   bấm "Bonus ads 3-4-5" → mở kênh thông báo của bot → quay lại → 3 nhiệm vụ hiện ra
 *   → làm xong nhiệm vụ 3 thì cụm lại đóng → bấm lại cổng → nhiệm vụ kế tiếp hiện ra.
 *
 * Module này mô phỏng đúng vòng đó ở phía server:
 *   1. ĐỒNG BỘ  : gọi action=sync, đọc toàn bộ cờ task_<id>_done_today + danh sách nhiệm vụ mới
 *   2. MỞ KHOÁ  : vào kênh (bằng chính tài khoản Telegram đã đăng nhập) rồi thử lần lượt
 *                 các action thật từ mã game + các biến thể mở khoá cho cổng bonus
 *   3. CHẠY     : chạy nhiệm vụ đang hiện (tự thử lại với thời gian xem dài hơn nếu bị từ chối)
 *   4. LẶP      : hết nhiệm vụ → mở khoá lại → chạy tiếp, cho tới khi sạch hoặc hết số vòng
 */

export type CyclePhase = 'sync' | 'join' | 'unlock' | 'run' | 'info' | 'done';

export interface CycleStep {
  phase: CyclePhase;
  label: string;
  ok: boolean;
  detail?: string;
  taskId?: string | number | null;
  at: number;
}

export interface CycleTaskResult {
  taskId: string | number | null;
  title: string;
  success: boolean;
  verified: boolean;
  message: string;
  attempts: number;
}

export interface AdsCycleGate {
  taskId?: string | number | null;
  link?: string;
  detected?: boolean;
}

export interface AdsCycleParams {
  pageOrigin: string;
  initData: string;
  authMode: VideoAuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  syncUrl: string;
  syncBody: string;
  tasks: VideoTaskDef[];
  /** Toàn bộ ứng viên taskId bộ quét nhặt được để tự bổ sung khi danh sách video thiếu */
  candidates?: TaskCandidate[];
  /** Các tên action thật sự trích từ HTML/JS của game */
  discoveredActions?: string[];
  /** Ads block ID (Adsgram/Monetag...) nếu quét được */
  adBlockId?: string;
  gate?: AdsCycleGate;
  /** Số vòng tối đa (mỗi vòng = mở khoá nếu cần + chạy 1 nhiệm vụ) */
  cycles?: number;
  watchSeconds?: number;
  openAdLink?: boolean;
  /** Vào kênh Telegram giúp người dùng (được server truyền vào, dùng MTProto) */
  joinChannel?: (link: string) => Promise<{ ok: boolean; message: string }>;
  /** Kiểm tra yêu cầu dừng sớm từ người dùng */
  shouldStop?: () => boolean;
  /** Gọi lại mỗi khi có bước mới để cập nhật tiến độ trực tiếp */
  onProgress?: (snapshot: AdsCycleResult) => void;
  execute: VideoExecutor;
}

export interface AdsCycleResult {
  steps: CycleStep[];
  results: CycleTaskResult[];
  successCount: number;
  runCount: number;
  remaining: Array<{ taskId: string | number | null; title: string }>;
  unlockedTaskIds: Array<string | number>;
  gate: AdsCycleGate | null;
  profile?: Record<string, string | number>;
  doneFlags: Record<string, boolean>;
  lastSyncPreview: string;
  stoppedReason: string;
  finishedAt: number;
}

const DONE_KEY_RE =
  /^(task|bonus_?ads?|bonus|ads?|vid(?:eo)?)[_-]?(\d+)[_-](?:done(?:_today)?|is_done|completed|claimed|watched)$/i;

function normalizeDoneFlagKey(prefix: string, num: string): string {
  const p = prefix.toLowerCase();
  if (p.startsWith('bonus')) return `bonus_${num}`;
  if (p.startsWith('ad')) return `ads_${num}`;
  if (p.startsWith('vid')) return `video_${num}`;
  return num;
}

const FAIL_MESSAGE_RE =
  /(chưa|kh[ôo]ng\s|khong\s|lỗi|loi\b|thất bại|that bai|error|fail|invalid|sai\s|kh[ôo]ng hợp lệ|hết lượt|kh[ôo]ng đủ điều kiện|not\s+(?:yet|eligible|found|joined|member)|vui lòng|bắt buộc|chờ|cooldown|limit)/i;

const FAIL_SOFT_RE = /(đã (?:làm|nhận|hoàn thành)|already|hôm nay đã)/i;

const WATCH_AGAIN_RE =
  /(chưa xem|chưa đủ|chưa hoàn thành|watch|video chưa|xem hết|time|thời gian|quảng cáo)/i;

const GATE_TITLE_RE =
  /(k[êe]nh|channel|tham\s*gia|join|m[ởo]\s*kho[áa]|unlock|c[ổo]ng\s*bonus|bonus\s*ads?\s*3[\s\-_.]*4[\s\-_.]*5)/i;

const BONUS_TASK_RE = /(bonus|ads[345]|claim_ads3|3[\s\-_.]*4[\s\-_.]*5)/i;

const POSITIVE_UNLOCK_RE =
  /(thành công|đã mở|mở khoá|đã tham gia|hợp lệ|success|unlocked|verified|joined|ok\b|nhận thưởng)/i;

const STANDALONE_ADS_ACTION_RE =
  /^(?:claim_ads\w*|watch_ads?\w*|do_ads\w*|bonus_ads\w*|do_bonus\w*|claim_bonus\w*|ads_?reward\w*|reward_?ads?\w*|do_video\w*|watch_video\w*)$/i;

const EXCLUDED_ACTION_RE =
  /^(?:sync|login|auth|spin_jackpot|do_checkin|withdraw|sell|buy|wallet|claim_achievement|bxh|leaderboard)$/i;

const DEFAULT_UNLOCK_ACTIONS = [
  'unlock_bonus_channel',
  'unlock_bonus',
  'open_bonus',
  'check_bonus',
  'verify_bonus',
  'check_channel',
  'check_subscribe',
  'verify_channel',
  'join_channel',
  'check_join',
  'check_membership',
  'subscribe_channel',
  'unlock_task',
  'open_task',
  'check_task',
  'verify_task',
  'start_task',
  'claim_task',
  'do_task',
];

const DEFAULT_VIDEO_ACTIONS = [
  'do_task',
  'watch_ad',
  'do_video_task',
  'watch_video',
  'complete_task',
  'claim_task',
];

async function sleep(ms: number, shouldStop?: () => boolean): Promise<void> {
  if (ms <= 0) return;
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (shouldStop?.()) return;
    const chunk = Math.min(250, endAt - Date.now());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, chunk);
    });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Duyệt toàn bộ JSON của game, gom mọi cờ task_<id>_done_today = 1 */
export function collectDoneFlags(
  root: unknown,
  out: Record<string, boolean> = {},
  depth = 0,
): Record<string, boolean> {
  if (depth > 8 || !root) return out;

  if (Array.isArray(root)) {
    for (const item of root.slice(0, 300)) collectDoneFlags(item, out, depth + 1);
    return out;
  }

  if (!isPlainObject(root)) return out;

  if (
    (typeof root.id === 'number' || typeof root.id === 'string' || typeof root.taskId === 'number' || typeof root.taskId === 'string' || typeof root.task_id === 'number' || typeof root.task_id === 'string') &&
    ('done' in root || 'completed' in root || 'is_done' in root || 'claimed' in root)
  ) {
    const rawId = String(root.taskId ?? root.task_id ?? root.id ?? '').trim();
    if (/^\d+$/.test(rawId) && rawId !== '0') {
      const flagVal = root.done ?? root.completed ?? root.is_done ?? root.claimed;
      const truthy = flagVal === 1 || flagVal === '1' || flagVal === true || flagVal === 'true';
      if (truthy) out[rawId] = true;
      else if (out[rawId] === undefined) out[rawId] = false;
    }
  }

  for (const [key, value] of Object.entries(root)) {
    const match = DONE_KEY_RE.exec(key);
    if (match) {
      const flagKey = normalizeDoneFlagKey(match[1], match[2]);
      const truthy = value === 1 || value === '1' || value === true || value === 'true';
      if (truthy) out[flagKey] = true;
      else if (out[flagKey] === undefined) out[flagKey] = false;
    }
    if (/^(?:claim_)?ads3_ach(?:_(?:done|claimed|today))?$/i.test(key)) {
      const truthy = value === 1 || value === '1' || value === true || value === 'true';
      if (truthy) out.claim_ads3_ach = true;
      else if (out.claim_ads3_ach === undefined) out.claim_ads3_ach = false;
    }
    if (
      /^(?:tasks?_done|completed_tasks?|done_tasks?|claimed_tasks?)$/i.test(key) &&
      Array.isArray(value)
    ) {
      for (const entry of value.slice(0, 300)) {
        if (typeof entry === 'number' || typeof entry === 'string') {
          const id = String(entry).trim();
          if (/^\d+$/.test(id) && id !== '0') out[id] = true;
        }
      }
    }
    if (isPlainObject(value) || Array.isArray(value)) {
      collectDoneFlags(value, out, depth + 1);
    }
  }
  return out;
}

/** Gom taskId mà phản hồi sync nhắc tới (kể cả nhiệm vụ ẩn chưa render) */
export function collectSyncTaskIds(root: unknown): string[] {
  const ids = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 8 || !node) return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 300)) walk(item, depth + 1);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const match = DONE_KEY_RE.exec(key);
      if (match) ids.add(normalizeDoneFlagKey(match[1], match[2]));
      if (
        (key === 'id' || key === 'taskId' || key === 'task_id') &&
        (typeof value === 'number' || typeof value === 'string')
      ) {
        const raw = String(value).trim();
        if (/^\d+$/.test(raw) && raw !== '0') ids.add(raw);
      }
      if (isPlainObject(value) || Array.isArray(value)) walk(value, depth + 1);
    }
  };
  walk(root, 0);
  return Array.from(ids);
}

export function detectGate(tasks: VideoTaskDef[]): AdsCycleGate | null {
  const candidates = tasks.filter((task) => task.taskId !== null && task.taskId !== undefined);
  const isChannelLink = (url?: string): boolean =>
    Boolean(url && /^https?:\/\/(?:www\.)?t(?:elegram)?\.me\//i.test(url) && !/bot\?/i.test(url));

  // 1) Nhiệm vụ có link kênh + tiêu đề na ná "bonus / kênh / mở khoá"
  for (const task of candidates) {
    if (isChannelLink(task.taskUrl) && GATE_TITLE_RE.test(task.title)) {
      return { taskId: task.taskId, link: task.taskUrl, detected: true };
    }
  }
  // 2) Nhiệm vụ có tiêu đề bonus/kênh (link có thể game tự mở)
  for (const task of candidates) {
    if (GATE_TITLE_RE.test(task.title)) {
      return { taskId: task.taskId, link: task.taskUrl, detected: true };
    }
  }
  // 3) Bất kỳ nhiệm vụ nào trỏ tới kênh Telegram
  for (const task of candidates) {
    if (isChannelLink(task.taskUrl)) {
      return { taskId: task.taskId, link: task.taskUrl, detected: true };
    }
  }
  return null;
}

function buildFormBody(action: string, taskId: string, taskUrl: string, extra = ''): string {
  const encodedAction = encodeURIComponent(action);
  const encodedTaskId = encodeURIComponent(taskId || '0');
  const encodedUrl = encodeURIComponent(taskUrl || '');
  const tail = extra ? `&${extra}` : '';
  return `initData={{initDataUrl}}&startParam=&action=${encodedAction}&sellAmount=0&taskId=${encodedTaskId}&url=${encodedUrl}&wallet=${tail}`;
}

function readProfile(root: unknown): Record<string, string | number> {
  const profile: Record<string, string | number> = {};
  const data = isPlainObject(root) && isPlainObject(root.data) ? root.data : root;
  if (!isPlainObject(data)) return profile;
  const mappings: [string[], string][] = [
    [['balance', 'venom', 'total_venom', 'coins', 'points', 'score'], 'Số dư Mật Rắn'],
    [['today_tasks_count', 'completed_tasks_count'], 'Nhiệm vụ hôm nay'],
    [['available_spins'], 'Lượt quay Jackpot'],
    [['ads3_points'], 'Điểm Bonus Ads 3-4-5'],
  ];
  for (const [keys, label] of mappings) {
    for (const key of keys) {
      const val = data[key];
      if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
        profile[label] = val as string | number;
        break;
      }
    }
  }
  return profile;
}

function pickMessage(res: { appMessage?: string; textPreview?: string; json?: unknown }): string {
  if (res.appMessage && res.appMessage.trim()) return res.appMessage.trim();
  const preview = (res.textPreview || '').trim();
  if (preview) return preview.slice(0, 180);
  try {
    return JSON.stringify(res.json ?? '').slice(0, 180);
  } catch {
    return '';
  }
}

export async function runAdsCycle(params: AdsCycleParams): Promise<AdsCycleResult> {
  const discoveredActions = Array.from(
    new Set(
      (params.discoveredActions || [])
        .map((a) => a.trim())
        .filter((a) => a.length >= 2 && a.length <= 48 && !EXCLUDED_ACTION_RE.test(a)),
    ),
  ).slice(0, 40);

  const SLOT_SPECIFIC_ACTION_RE =
    /(?:(?:watch|do|claim|bonus|get|open|start|reward)[_-]?)?(?:bonus[_-]?ads?|bonus|ads?|vid(?:eo)?)[_-]?[1-9]\b|claim_ads3/i;

  const discoveredVideoActions = discoveredActions.filter(
    (a) =>
      /(ads|ad_|video|watch|reward|task)/i.test(a) &&
      !/(unlock|channel|join|sub|gate|check_)/i.test(a) &&
      !SLOT_SPECIFIC_ACTION_RE.test(a),
  );
  const discoveredUnlockActions = discoveredActions.filter(
    (a) =>
      /(channel|join|sub|unlock|verify|check|gate|open_task|open_bonus|do_task)/i.test(a) &&
      !SLOT_SPECIFIC_ACTION_RE.test(a),
  );

  const preferredVideoActions = Array.from(
    new Set(['do_task', ...discoveredVideoActions, ...DEFAULT_VIDEO_ACTIONS]),
  ).slice(0, 8);

  const unlockActionList = Array.from(
    new Set([...discoveredUnlockActions, ...DEFAULT_UNLOCK_ACTIONS]),
  );

  // Kho nhiệm vụ động: khởi tạo từ danh sách người dùng + ứng viên quét được + nhiệm vụ mới từ sync
  const taskMap = new Map<string, VideoTaskDef>();
  const addOrMergeTask = (task: VideoTaskDef, prependActions = false): void => {
    if (task.taskId === null || task.taskId === undefined || String(task.taskId).trim() === '') {
      return;
    }
    if (taskMap.size >= 80 && !taskMap.has(String(task.taskId))) return;
    const key = String(task.taskId);
    const existing = taskMap.get(key);
    if (!existing) {
      taskMap.set(key, {
        ...task,
        endpointUrl: task.endpointUrl || params.syncUrl,
        actions: Array.from(new Set([...(task.actions || []), ...preferredVideoActions])).slice(0, 14),
      });
      return;
    }
    if (!existing.taskUrl && task.taskUrl) existing.taskUrl = task.taskUrl;
    if (!existing.bodyTemplate && task.bodyTemplate) existing.bodyTemplate = task.bodyTemplate;
    if (existing.title.startsWith('Nhiệm vụ #') && task.title && !task.title.startsWith('Nhiệm vụ #')) {
      existing.title = task.title;
    }
    if (task.actions && task.actions.length > 0) {
      existing.actions = Array.from(
        new Set(
          prependActions
            ? [...task.actions, ...existing.actions]
            : [...existing.actions, ...task.actions],
        ),
      ).slice(0, 14);
    }
    if (task.completed) existing.completed = true;
  };

  for (const task of params.tasks.slice(0, 60)) {
    addOrMergeTask(task);
  }

  // Bổ sung ứng viên video/ads/bonus mà bộ quét tìm thấy nhưng chưa đưa vào danh sách
  for (const cand of (params.candidates || []).slice(0, 80)) {
    const key = String(cand.taskId ?? '').trim();
    if (!key || key === '0' || taskMap.has(key)) continue;
    const looksRelevant =
      cand.videoHint ||
      Boolean(cand.title && /(video|ads|quảng cáo|bonus|xem|watch|reward)/i.test(cand.title)) ||
      !cand.title;
    if (!looksRelevant && taskMap.size >= 5) continue;
    addOrMergeTask({
      id: `video:${key}`,
      taskId: cand.taskId,
      title: cand.title || `Nhiệm vụ #${key}`,
      reward: cand.reward,
      kind: cand.videoHint ? 'ads' : 'video',
      taskUrl: cand.url,
      endpointUrl: params.syncUrl,
      contentType: 'form',
      actions: preferredVideoActions,
      completed: cand.done,
      source: 'task-list',
    });
  }

  const steps: CycleStep[] = [];
  const results: CycleTaskResult[] = [];
  const unlockedTaskIds: string[] = [];
  const maxCycles = Math.min(20, Math.max(1, params.cycles ?? 12));
  const maxRuns = Math.min(24, Math.max(1, maxCycles + 6));
  const watchSeconds = Math.min(90, Math.max(0, params.watchSeconds ?? 0));

  let doneFlags: Record<string, boolean> = {};
  let latestSyncData: Record<string, unknown> = {};
  let lastSyncIds: string[] = [];
  let lastSyncPreview = '';
  let profile: Record<string, string | number> | undefined;
  let stoppedReason = '';
  let runCount = 0;
  let joinedOnce = false;
  let workingAction = '';
  let fullBatteryTried = false;
  let unlockFailures = 0;
  let hasRewardPhpCluster = false;

  const userProvidedGate = Boolean(
    params.gate &&
      ((params.gate.taskId !== null && params.gate.taskId !== undefined && String(params.gate.taskId).trim() !== '') ||
        (params.gate.link && params.gate.link.trim() !== '')),
  );

  let gate: AdsCycleGate | null = userProvidedGate
    ? {
        taskId: params.gate?.taskId,
        link: params.gate?.link?.trim() || undefined,
        detected: false,
      }
    : detectGate(Array.from(taskMap.values()));

  // Nếu chưa có link kênh nhưng candidates có link t.me kênh thì lấy bổ sung
  if (!gate?.link && (params.candidates || []).length > 0) {
    const channelCand = (params.candidates || []).find(
      (c) =>
        Boolean(c.url) &&
        /^https?:\/\/(?:www\.)?t(?:elegram)?\.me\//i.test(c.url as string) &&
        !/bot\b/i.test(c.url as string),
    );
    if (channelCand?.url) {
      gate = {
        taskId: gate?.taskId ?? channelCand.taskId,
        link: channelCand.url,
        detected: true,
      };
    }
  }

  const attempted = new Map<string, number>();
  const blocked = new Set<string>();
  const exhausted = new Set<string>();
  const succeeded = new Set<string>();
  let unlockedOnce = false;
  let needReunlockForBonus = false;

  const isBonusTask = (task: VideoTaskDef): boolean =>
    BONUS_TASK_RE.test(`${String(task.taskId ?? '')} ${task.title}`);

  const pendingTasks = (): VideoTaskDef[] => {
    const allTasks = Array.from(taskMap.values());
    return allTasks
      .filter((task) => task.taskId !== null && task.taskId !== undefined && String(task.taskId) !== '')
      .filter((task) => {
        const key = String(task.taskId ?? task.id);
        if (doneFlags[String(task.taskId)] === true || task.completed) return false;
        if (succeeded.has(key) || blocked.has(key) || exhausted.has(key)) return false;
        if (hasRewardPhpCluster && /^\d+$/.test(key)) {
          const tsVal = Number(latestSyncData[`task_${key}`] ?? 0);
          if (Number.isFinite(tsVal) && tsVal > 1_000_000_000) {
            const nowSec = Math.floor(Date.now() / 1000);
            if (nowSec - tsVal < 1800) return false;
          }
        }
        if (!gate) return true;
        // Chỉ bỏ qua nhiệm vụ thuần là cổng mở kênh (không bỏ qua các slot bonus_3 / bonus_4 / bonus_5)
        if (/^bonus_[345]$/i.test(key) || key === 'claim_ads3_ach') return true;
        const sameId =
          gate.taskId !== null &&
          gate.taskId !== undefined &&
          String(gate.taskId) !== '' &&
          String(task.taskId) === String(gate.taskId);
        const sameLink = Boolean(gate.link && task.taskUrl && task.taskUrl === gate.link);
        if (sameId && (GATE_TITLE_RE.test(task.title) || (!userProvidedGate ? false : allTasks.length > 1))) {
          return false;
        }
        if (sameLink && GATE_TITLE_RE.test(task.title)) return false;
        return true;
      })
      .sort((a, b) => {
        const slotRank = (id: string | number | null): number => {
          const s = String(id ?? '');
          if (s === 'ads_1') return -70;
          if (s === 'ads_2') return -60;
          if (s === 'video_1') return -50;
          if (s === 'video_2') return -40;
          if (s === 'bonus_3') return -30;
          if (s === 'bonus_4') return -20;
          if (s === 'bonus_5') return -10;
          if (s === 'claim_ads3_ach') return -5;
          const n = Number(s);
          return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
        };
        const diff = slotRank(a.taskId) - slotRank(b.taskId);
        if (diff !== 0) return diff;
        return String(a.taskId).localeCompare(String(b.taskId));
      });
  };

  const buildSnapshot = (reason = ''): AdsCycleResult => ({
    steps: steps.slice(),
    results: results.slice(),
    successCount: results.filter((item) => item.success).length,
    runCount,
    remaining: pendingTasks().map((task) => ({ taskId: task.taskId, title: task.title })),
    unlockedTaskIds: unlockedTaskIds.slice(),
    gate,
    profile: profile ? { ...profile } : undefined,
    doneFlags: { ...doneFlags },
    lastSyncPreview,
    stoppedReason: reason,
    finishedAt: reason ? Date.now() : 0,
  });

  const addStep = (step: Omit<CycleStep, 'at'>): void => {
    steps.push({ ...step, at: Date.now() });
    params.onProgress?.(buildSnapshot(''));
  };

  const absorbTasksFromSyncPayload = (json: unknown, syncIds: string[]): number => {
    let added = 0;
    const discovered = new Map<string, TaskCandidate>();
    collectFromJsonPayload(json, params.pageOrigin, discovered);

    for (const cand of discovered.values()) {
      const key = String(cand.taskId);
      if (!key || key === '0') continue;
      const existed = taskMap.has(key);
      addOrMergeTask({
        id: `video:${key}`,
        taskId: cand.taskId,
        title: cand.title || `Nhiệm vụ #${key}`,
        reward: cand.reward,
        kind: cand.videoHint ? 'ads' : 'video',
        taskUrl: cand.url,
        endpointUrl: params.syncUrl,
        contentType: 'form',
        actions: preferredVideoActions,
        completed: cand.done || doneFlags[key] === true,
        source: 'php-sync',
      });
      if (!existed) {
        added += 1;
        if (!unlockedTaskIds.includes(key)) unlockedTaskIds.push(key);
      }
    }

    // Các cờ task_<id>_done_today = 0 xuất hiện mới trong sync mà chưa nằm trong taskMap
    for (const id of syncIds) {
      if (!id || id === '0') continue;
      if (gate?.taskId !== undefined && String(gate.taskId) === id) continue;
      if (doneFlags[id] === false && !taskMap.has(id)) {
        addOrMergeTask({
          id: `video:${id}`,
          taskId: Number.isFinite(Number(id)) ? Number(id) : id,
          title: `Nhiệm vụ #${id} (từ đồng bộ)`,
          kind: 'ads',
          endpointUrl: params.syncUrl,
          contentType: 'form',
          actions: preferredVideoActions,
          completed: false,
          source: 'php-sync',
        });
        added += 1;
        if (!unlockedTaskIds.includes(id)) unlockedTaskIds.push(id);
      }
    }

    return added;
  };

  const mergeServerData = (json: unknown): void => {
    if (!json) return;
    const dataObj =
      isPlainObject(json) && isPlainObject(json.data)
        ? json.data
        : isPlainObject(json)
          ? json
          : null;
    if (dataObj) {
      latestSyncData = { ...latestSyncData, ...dataObj };
    }
    const flags = collectDoneFlags(json);
    if (Object.keys(flags).length > 0) {
      doneFlags = { ...doneFlags, ...flags };
    }
    const nextProfile = readProfile(json);
    if (Object.keys(nextProfile).length > 0) {
      profile = { ...(profile || {}), ...nextProfile };
    }
  };

  const syncOnce = async (note?: string): Promise<{ ok: boolean; ids: number; added: number }> => {
    try {
      const res = await params.execute({
        url: params.syncUrl,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: 'form',
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body: params.syncBody,
      });

      const flags = collectDoneFlags(res.json);
      const ids = collectSyncTaskIds(res.json);
      mergeServerData(res.json);
      lastSyncIds = ids;

      const added = res.isJson ? absorbTasksFromSyncPayload(res.json, ids) : 0;

      lastSyncPreview = pickMessage(res).slice(0, 240);

      const ok = res.ok && res.appOk;
      const doneCount = Object.keys(flags).filter((key) => flags[key]).length;
      const rawPreview = (res.textPreview || lastSyncPreview || '').replace(/\s+/g, ' ').slice(0, 220);
      addStep({
        phase: 'sync',
        label: note ? `Đồng bộ trạng thái (${note})` : 'Đồng bộ trạng thái game',
        ok,
        detail: ok
          ? `HTTP ${res.status} · ${doneCount} xong · ${ids.length} taskId${added > 0 ? ` · +${added} mới` : ''}${rawPreview ? ` | ${rawPreview}` : ''}`
          : `HTTP ${res.status || 'ERR'} · ${lastSyncPreview || res.error || 'Không đọc được trạng thái game'}`,
      });
      return { ok, ids: ids.length, added };
    } catch (err) {
      addStep({
        phase: 'sync',
        label: 'Đồng bộ trạng thái game',
        ok: false,
        detail: err instanceof Error ? err.message : 'Lỗi không xác định',
      });
      return { ok: false, ids: 0, added: 0 };
    }
  };

  const runOne = async (
    task: VideoTaskDef,
    overrideWatch: number,
    openLink: boolean,
  ): Promise<VideoTaskRunResult> =>
    runVideoTask({
      task,
      pageOrigin: params.pageOrigin,
      initData: params.initData,
      authMode: params.authMode,
      jwtToken: params.jwtToken,
      cookieHeader: params.cookieHeader,
      syncUrl: params.syncUrl,
      syncBody: params.syncBody,
      adBlockId: params.adBlockId,
      watchSeconds: overrideWatch,
      openAdLink: openLink,
      maxAttempts: 10,
      execute: params.execute,
    });

  const tryUnlockAction = async (
    action: string,
    gateId: string,
    gateLink: string,
  ): Promise<boolean> => {
    const variants: Array<{ tid: string; extra: string }> = [
      { tid: gateId, extra: '' },
      { tid: gateId, extra: 'channel=1&join=1&verify=1' },
    ];
    if (gateId !== '0') {
      variants.push({ tid: '0', extra: 'channel=1&join=1&verify=1' });
    }
    const beforeFlagsSig = JSON.stringify(doneFlags);
    const beforeIdsCount = lastSyncIds.length;
    const isDiscoveredUnlock =
      discoveredActions.includes(action) && action !== 'do_task' && action !== 'claim_task';

    for (const variant of variants) {
      if (params.shouldStop?.()) return false;
      try {
        const res = await params.execute({
          url: params.syncUrl,
          method: 'POST',
          pageOrigin: params.pageOrigin,
          initData: params.initData,
          authMode: params.authMode,
          contentType: 'form',
          jwtToken: params.jwtToken,
          cookieHeader: params.cookieHeader,
          body: buildFormBody(action, variant.tid, gateLink, variant.extra),
        });

        const explicitMsg = (res.appMessage || '').trim();
        const message = pickMessage(res);
        const alreadyDone = FAIL_SOFT_RE.test(message);
        const failed = message ? FAIL_MESSAGE_RE.test(message) && !alreadyDone : false;

        // Kiểm tra phản hồi có mang lại thay đổi thực sự hay thông điệp xác nhận không
        // (KHÔNG coi bare HTTP 200 của do_task là mở khoá thành công nếu không có thông điệp / thay đổi!)
        const respFlags = res.isJson ? collectDoneFlags(res.json) : {};
        const respIds = res.isJson ? collectSyncTaskIds(res.json) : [];
        const changedState =
          JSON.stringify({ ...doneFlags, ...respFlags }) !== beforeFlagsSig ||
          respIds.length > beforeIdsCount;
        const hasPositiveMsg =
          Boolean(explicitMsg) && !failed && (POSITIVE_UNLOCK_RE.test(explicitMsg) || explicitMsg.length >= 2);
        const bareOk = res.ok && res.appOk && !failed;
        const genuineOk = bareOk && (hasPositiveMsg || changedState || isDiscoveredUnlock);

        if (genuineOk || alreadyDone) {
          if (res.isJson) {
            doneFlags = { ...doneFlags, ...respFlags };
            absorbTasksFromSyncPayload(res.json, respIds);
          }
          workingAction = action;
          addStep({
            phase: 'unlock',
            label: `Mở khoá bằng action=${action}${variant.extra ? ' (kèm cờ xác minh)' : ''}`,
            ok: true,
            detail: message || `HTTP ${res.status}`,
            taskId: gate?.taskId ?? null,
          });
          return true;
        }

        if (!workingAction && !fullBatteryTried && !variant.extra) {
          addStep({
            phase: 'unlock',
            label: `Thử mở khoá action=${action}`,
            ok: false,
            detail: bareOk
              ? `HTTP ${res.status} · Server trả trạng thái mặc định (chưa xác nhận mở khoá)`
              : `HTTP ${res.status} · ${message || 'không có thông điệp'}`,
            taskId: gate?.taskId ?? null,
          });
        }
      } catch (err) {
        if (!workingAction && !fullBatteryTried && !variant.extra) {
          addStep({
            phase: 'unlock',
            label: `Thử mở khoá action=${action}`,
            ok: false,
            detail: err instanceof Error ? err.message : 'Lỗi không xác định',
          });
        }
      }
    }
    return false;
  };

  const unlockGate = async (): Promise<boolean> => {
    if (!gate) return false;

    const gateId = String(gate.taskId ?? '0');
    const gateLink = gate.link || '';

    // 1) Vào kênh thật bằng tài khoản Telegram của người dùng (chỉ 1 lần mỗi lượt chạy)
    if (
      !joinedOnce &&
      gateLink &&
      params.joinChannel &&
      /^https?:\/\/(?:www\.)?t(?:elegram)?\.me\//i.test(gateLink)
    ) {
      joinedOnce = true;
      try {
        const joined = await params.joinChannel(gateLink);
        addStep({
          phase: 'join',
          label: 'Vào kênh thông báo của bot',
          ok: joined.ok,
          detail: joined.message,
        });
      } catch (err) {
        addStep({
          phase: 'join',
          label: 'Vào kênh thông báo của bot',
          ok: false,
          detail: err instanceof Error ? err.message : 'Không vào được kênh',
        });
      }
      await sleep(1200, params.shouldStop);
      if (params.shouldStop?.()) return false;
    }

    // 2) Báo game "đã vào kênh" — nhớ action hiệu quả để các lần sau chỉ gọi 1 phát
    let unlocked = false;
    if (workingAction) {
      unlocked = await tryUnlockAction(workingAction, gateId, gateLink);
    }

    if (!unlocked) {
      const actions = fullBatteryTried
        ? Array.from(new Set([...discoveredUnlockActions, 'check_channel', 'do_task', 'claim_task']))
        : unlockActionList;
      for (const action of actions) {
        if (params.shouldStop?.()) return false;
        if (action === workingAction) continue;
        unlocked = await tryUnlockAction(action, gateId, gateLink);
        if (unlocked) break;
      }
      fullBatteryTried = true;
    }

    if (!unlocked) {
      unlockFailures += 1;
      addStep({
        phase: 'unlock',
        label: 'Mở khoá cụm Bonus 3-4-5',
        ok: false,
        detail:
          unlockFailures >= 2
            ? 'Game không chấp nhận lệnh mở khoá — kiểm tra lại link kênh / taskId cổng bonus.'
            : 'Chưa mở được — sẽ thử lại ở vòng sau.',
      });
    } else {
      unlockFailures = 0;
      blocked.clear();
    }

    await sleep(900, params.shouldStop);
    if (params.shouldStop?.()) return unlocked;
    await syncOnce('sau khi mở khoá');

    const visible = pendingTasks().length;
    addStep({
      phase: 'info',
      label: 'Kiểm tra nhiệm vụ sau khi mở khoá',
      ok: visible > 0,
      detail:
        visible > 0
          ? `${visible} nhiệm vụ đang mở và chưa làm`
          : 'Chưa thấy nhiệm vụ mới — cụm bonus có thể vẫn đóng',
    });

    if (visible > 0) {
      for (const task of pendingTasks()) {
        const id = String(task.taskId ?? '');
        if (id && !unlockedTaskIds.includes(id) && !succeeded.has(id)) unlockedTaskIds.push(id);
      }
    }
    return unlocked;
  };

  // ---- Vòng chính ----
  addStep({
    phase: 'info',
    label: 'Cấu hình vòng Ads + Bonus',
    ok: true,
    detail: `Nhiệm vụ đầu vào: ${taskMap.size} · Cổng bonus: ${
      gate ? `taskId=${gate.taskId ?? '0'}, link=${gate.link || '(trống)'}` : 'chưa có'
    } · Action từ game: ${discoveredActions.slice(0, 10).join(', ') || '(mặc định)'}`,
  });

  await syncOnce('bắt đầu');

  // Phát hiện giao thức reward.php thật (Ads 1-2 = 15/16, Bonus 3-4-5 hai bước = 21, Ads 3-4-5 = 17/19/20)
  hasRewardPhpCluster =
    'ads_bonus_need' in latestSyncData ||
    'ads_daily_17' in latestSyncData ||
    'ads_daily_19' in latestSyncData ||
    'ads_daily_20' in latestSyncData ||
    'ads3_points' in latestSyncData ||
    Array.from(taskMap.values()).some(
      (t) =>
        /reward\.php/i.test(t.endpointUrl || '') ||
        ['17', '19', '20', '21'].includes(String(t.taskId ?? '')),
    );

  if (hasRewardPhpCluster && !params.shouldStop?.()) {
    const rewardTask = Array.from(taskMap.values()).find((t) =>
      /reward\.php/i.test(t.endpointUrl || ''),
    );
    const rewardUrl =
      rewardTask?.endpointUrl || `${params.pageOrigin.replace(/\/+$/, '')}/reward.php`;

    const getNum = (key: string): number => {
      const v = Number(latestSyncData[key] ?? 0);
      return Number.isFinite(v) ? v : 0;
    };

    const callReward = (body: string) =>
      params.execute({
        url: rewardUrl,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: 'form',
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body,
      });

    const slotCount = (id: number): number => {
      const nowSec = Math.floor(Date.now() / 1000);
      const unlockAt = getNum(`ads_unlock_${id}`);
      if (unlockAt > 0 && nowSec >= unlockAt) return 0;
      if (unlockAt > nowSec) return 2;
      return Math.min(2, Math.max(0, Math.floor(getNum(`ads_daily_${id}`))));
    };

    const runBonus21 = async (): Promise<boolean> => {
      const bonusLink = gate?.link || 'https://t.me/kiemtienmienphi2001';
      if (
        !joinedOnce &&
        params.joinChannel &&
        /^https?:\/\/(?:www\.)?t(?:elegram)?\.me\//i.test(bonusLink)
      ) {
        joinedOnce = true;
        try {
          const joined = await params.joinChannel(bonusLink);
          addStep({
            phase: 'join',
            label: 'Tham gia kênh Bonus Ads 3-4-5',
            ok: joined.ok,
            detail: joined.message,
            taskId: 21,
          });
        } catch (err) {
          addStep({
            phase: 'join',
            label: 'Tham gia kênh Bonus Ads 3-4-5',
            ok: false,
            detail: err instanceof Error ? err.message : 'Không vào được kênh',
            taskId: 21,
          });
        }
        if (params.shouldStop?.()) return false;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const last21 = getNum('task_21');
      const left21 = last21 > 0 ? Math.ceil(15 - (nowSec - last21)) : 0;
      if (left21 > 0 && left21 <= 20) {
        addStep({
          phase: 'info',
          label: `Đợi hồi chiêu Bonus Ads 3-4-5 (${left21}s)`,
          ok: true,
          detail: 'Đợi đủ 15 giây giữa các lần mở khoá Bonus.',
          taskId: 21,
        });
        await sleep((left21 + 1) * 1000, params.shouldStop);
        if (params.shouldStop?.()) return false;
      }

      let r1 = await callReward('initData={{initDataUrl}}&taskId=21&step=start');
      mergeServerData(r1.json);
      let msg1 = pickMessage(r1);
      if (!r1.ok || !r1.appOk) {
        const cdM = /(\d+)\s*(?:s\b|gi[âa]y)/i.exec(msg1);
        if (cdM) {
          const waitSec = Math.min(20, Math.max(2, Number(cdM[1]) + 1));
          addStep({
            phase: 'info',
            label: `Bonus Ads 3-4-5 cần đợi thêm ${waitSec}s`,
            ok: true,
            detail: msg1,
            taskId: 21,
          });
          await sleep(waitSec * 1000, params.shouldStop);
          if (params.shouldStop?.()) return false;
          r1 = await callReward('initData={{initDataUrl}}&taskId=21&step=start');
          mergeServerData(r1.json);
          msg1 = pickMessage(r1);
        }
      }

      if (!r1.ok || !r1.appOk) {
        addStep({
          phase: 'unlock',
          label: 'Mở khoá Bonus Ads 3-4-5 (bước 1: start)',
          ok: false,
          detail: `HTTP ${r1.status || 'ERR'} · ${msg1 || r1.error || 'Thất bại'}`,
          taskId: 21,
        });
        return false;
      }

      await sleep(1450, params.shouldStop);
      if (params.shouldStop?.()) return false;

      const r2 = await callReward('initData={{initDataUrl}}&taskId=21&step=claim');
      const hadExplicitTask21 =
        isPlainObject(r2.json) &&
        isPlainObject(r2.json.data) &&
        'task_21' in r2.json.data;
      mergeServerData(r2.json);
      const msg2 = pickMessage(r2);
      if (r2.ok && r2.appOk) {
        latestSyncData.ads_bonus_need = 0;
        if (!hadExplicitTask21) {
          latestSyncData.task_21 = Math.floor(Date.now() / 1000);
        }
        runCount += 1;
        results.push({
          taskId: 21,
          title: 'Bonus Ads 3-4-5',
          success: true,
          verified: true,
          message: msg2 || 'Đã mở khoá Bonus Ads 3-4-5',
          attempts: 2,
        });
        addStep({
          phase: 'unlock',
          label: 'Mở khoá Bonus Ads 3-4-5 thành công',
          ok: true,
          detail: msg2 || 'Đã hoàn thành 2 bước mở khoá Ads 3-4-5.',
          taskId: 21,
        });
        return true;
      }

      addStep({
        phase: 'unlock',
        label: 'Mở khoá Bonus Ads 3-4-5 (bước 2: claim)',
        ok: false,
        detail: `HTTP ${r2.status || 'ERR'} · ${msg2 || r2.error || 'Thất bại'}`,
        taskId: 21,
      });
      return false;
    };

    addStep({
      phase: 'info',
      label: 'Nhận diện cụm Ads & Bonus chuẩn (reward.php)',
      ok: true,
      detail: `Cần Bonus: ${getNum('ads_bonus_need') === 1 ? 'CÓ' : 'không'} · Ads 3: ${slotCount(17)}/2 · Ads 4: ${slotCount(19)}/2 · Ads 5: ${slotCount(20)}/2 · Điểm mốc: ${getNum('ads3_points')}/10`,
    });

    // Giai đoạn 1: Xem Ads 1 (15) & Xem Ads 2 (16)
    const ads12Slots = [
      { id: 15, name: 'Xem Ads 1' },
      { id: 16, name: 'Xem Ads 2' },
    ];
    for (const slot of ads12Slots) {
      if (params.shouldStop?.()) break;
      const nowSec = Math.floor(Date.now() / 1000);
      const lastTs = getNum(`task_${slot.id}`);
      const leftSec = lastTs > 0 ? Math.ceil(1800 - (nowSec - lastTs)) : 0;
      if (leftSec > 0) {
        addStep({
          phase: 'info',
          label: `${slot.name} (#${slot.id}) đang hồi chiêu`,
          ok: true,
          detail: `Còn khoảng ${Math.ceil(leftSec / 60)} phút (${leftSec}s) — bỏ qua.`,
          taskId: slot.id,
        });
        continue;
      }
      addStep({
        phase: 'run',
        label: `Chạy ${slot.name} (#${slot.id})`,
        ok: true,
        detail: `POST reward.php · taskId=${slot.id}`,
        taskId: slot.id,
      });
      const res = await callReward(`initData={{initDataUrl}}&taskId=${slot.id}`);
      mergeServerData(res.json);
      const msg = pickMessage(res);
      const ok = res.ok && res.appOk;
      runCount += 1;
      results.push({
        taskId: slot.id,
        title: slot.name,
        success: ok,
        verified: ok,
        message: msg || (ok ? 'Hoàn thành' : `HTTP ${res.status || 'ERR'}`),
        attempts: 1,
      });
      if (ok) {
        latestSyncData[`task_${slot.id}`] = Math.floor(Date.now() / 1000);
        doneFlags[String(slot.id)] = true;
        addStep({
          phase: 'run',
          label: `Xong ${slot.name} (#${slot.id})`,
          ok: true,
          detail: msg || 'Nhận thưởng thành công',
          taskId: slot.id,
        });
      } else {
        addStep({
          phase: 'run',
          label: `${slot.name} (#${slot.id}) chưa nhận được`,
          ok: false,
          detail: `HTTP ${res.status || 'ERR'} · ${msg || res.error || 'Thất bại'}`,
          taskId: slot.id,
        });
      }
      await sleep(500, params.shouldStop);
    }

    // Giai đoạn 2: Chạy xen kẽ Ads 5 (20) / Ads 4 (19) / Ads 3 (17) + tự bấm Bonus Ads 3-4-5 (21) sau mỗi lượt
    const ads345Slots = [
      { id: 20, name: 'Xem Ads 5', cdSec: 13 },
      { id: 19, name: 'Xem Ads 4', cdSec: 24 },
      { id: 17, name: 'Xem Ads 3', cdSec: 33 },
    ];
    const fullSlots = new Set<number>();
    const failedSlots = new Set<number>();
    const slotCdRetries = new Map<number, number>();
    let bonusFails = 0;
    const maxAds345Rounds = Math.max(14, maxCycles + 4);

    for (let round = 1; round <= maxAds345Rounds; round += 1) {
      if (params.shouldStop?.()) break;

      const eligible = ads345Slots.filter(
        (s) => !fullSlots.has(s.id) && !failedSlots.has(s.id) && slotCount(s.id) < 2,
      );
      if (eligible.length === 0) {
        const nowSec = Math.floor(Date.now() / 1000);
        const unlockTimes = [17, 19, 20]
          .map((id) => getNum(`ads_unlock_${id}`))
          .filter((t) => t > nowSec);
        const nextUnlock = unlockTimes.length > 0 ? Math.min(...unlockTimes) : 0;
        const minsLeft = nextUnlock > nowSec ? Math.ceil((nextUnlock - nowSec) / 60) : 0;
        addStep({
          phase: 'info',
          label: 'Hoàn tất cụm Ads 3-4-5 trong giờ này',
          ok: true,
          detail:
            minsLeft > 0
              ? `Ads 3 (${slotCount(17)}/2) · Ads 4 (${slotCount(19)}/2) · Ads 5 (${slotCount(20)}/2) — mở lại sau khoảng ${minsLeft} phút.`
              : `Ads 3 (${slotCount(17)}/2) · Ads 4 (${slotCount(19)}/2) · Ads 5 (${slotCount(20)}/2).`,
        });
        break;
      }

      if (getNum('ads_bonus_need') === 1) {
        const bonusOk = await runBonus21();
        if (params.shouldStop?.()) break;
        if (!bonusOk) {
          bonusFails += 1;
          if (bonusFails >= 2) {
            addStep({
              phase: 'unlock',
              label: 'Dừng cụm Ads 3-4-5 do Bonus 3-4-5 lỗi liên tiếp',
              ok: false,
              detail: 'Không mở khoá được Bonus Ads 3-4-5 sau 2 lần thử.',
              taskId: 21,
            });
            break;
          }
          continue;
        }
        bonusFails = 0;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const ranked = eligible
        .map((s) => {
          const lastTs = getNum(`task_${s.id}`);
          const left = lastTs > 0 ? Math.max(0, Math.ceil(s.cdSec - (nowSec - lastTs))) : 0;
          return { slot: s, left };
        })
        .sort((a, b) => a.left - b.left || a.slot.cdSec - b.slot.cdSec);

      const pick = ranked[0];
      if (pick.left > 0 && pick.left <= 40) {
        addStep({
          phase: 'info',
          label: `Đợi hồi chiêu ${pick.slot.name} (${pick.left}s)`,
          ok: true,
          detail: `Hồi chiêu chuẩn ${pick.slot.cdSec}s cho slot #${pick.slot.id}.`,
          taskId: pick.slot.id,
        });
        await sleep((pick.left + 1) * 1000, params.shouldStop);
        if (params.shouldStop?.()) break;
      }

      addStep({
        phase: 'run',
        label: `Chạy ${pick.slot.name} (#${pick.slot.id}) — lượt ${slotCount(pick.slot.id) + 1}/2`,
        ok: true,
        detail: `POST reward.php · taskId=${pick.slot.id}`,
        taskId: pick.slot.id,
      });

      const res = await callReward(`initData={{initDataUrl}}&taskId=${pick.slot.id}`);
      const hadExplicitBonusNeed =
        isPlainObject(res.json) &&
        isPlainObject(res.json.data) &&
        'ads_bonus_need' in res.json.data;
      const hadExplicitDaily =
        isPlainObject(res.json) &&
        isPlainObject(res.json.data) &&
        `ads_daily_${pick.slot.id}` in res.json.data;
      const hadExplicitTaskTs =
        isPlainObject(res.json) &&
        isPlainObject(res.json.data) &&
        `task_${pick.slot.id}` in res.json.data;
      mergeServerData(res.json);
      const msg = pickMessage(res);
      const ok = res.ok && res.appOk;

      if (ok) {
        runCount += 1;
        if (!hadExplicitTaskTs) {
          latestSyncData[`task_${pick.slot.id}`] = Math.floor(Date.now() / 1000);
        }
        if (!hadExplicitDaily) {
          latestSyncData[`ads_daily_${pick.slot.id}`] = Math.min(2, slotCount(pick.slot.id) + 1);
        }
        if (!hadExplicitBonusNeed) {
          latestSyncData.ads_bonus_need = 1;
        }
        if (slotCount(pick.slot.id) >= 2) {
          doneFlags[String(pick.slot.id)] = true;
        }
        results.push({
          taskId: pick.slot.id,
          title: pick.slot.name,
          success: true,
          verified: true,
          message: msg || 'Nhận thưởng thành công',
          attempts: 1,
        });
        addStep({
          phase: 'run',
          label: `Xong ${pick.slot.name} (#${pick.slot.id}) · ${slotCount(pick.slot.id)}/2`,
          ok: true,
          detail: `${msg || 'Thành công'} · Điểm mốc Ads 3-4-5: ${getNum('ads3_points')}/10`,
          taskId: pick.slot.id,
        });
        await sleep(500, params.shouldStop);
      } else if (/bonus|task\s*21|m[ởo]\s*kh[oó]a|nh[ấa]n\s*v[àa]o\s*bonus/i.test(msg)) {
        latestSyncData.ads_bonus_need = 1;
        addStep({
          phase: 'info',
          label: `${pick.slot.name} (#${pick.slot.id}) yêu cầu bấm Bonus Ads 3-4-5 trước`,
          ok: true,
          detail: msg,
          taskId: pick.slot.id,
        });
      } else if (/2\/2|đủ|hết\s*lượt|giới\s*hạn|1\s*tiếng|phút|giờ|limit/i.test(msg)) {
        fullSlots.add(pick.slot.id);
        doneFlags[String(pick.slot.id)] = true;
        addStep({
          phase: 'info',
          label: `${pick.slot.name} (#${pick.slot.id}) đã đủ lượt giờ này`,
          ok: true,
          detail: msg,
          taskId: pick.slot.id,
        });
      } else {
        const cdM = /(\d+)\s*(?:s\b|gi[âa]y)/i.exec(msg);
        const cdTry = slotCdRetries.get(pick.slot.id) || 0;
        if (cdM && Number(cdM[1]) > 0 && Number(cdM[1]) <= 45 && cdTry < 2) {
          slotCdRetries.set(pick.slot.id, cdTry + 1);
          const waitSec = Number(cdM[1]);
          latestSyncData[`task_${pick.slot.id}`] =
            Math.floor(Date.now() / 1000) - pick.slot.cdSec + waitSec;
          addStep({
            phase: 'info',
            label: `${pick.slot.name} (#${pick.slot.id}) còn hồi chiêu ${waitSec}s`,
            ok: true,
            detail: msg,
            taskId: pick.slot.id,
          });
        } else {
          failedSlots.add(pick.slot.id);
          runCount += 1;
          results.push({
            taskId: pick.slot.id,
            title: pick.slot.name,
            success: false,
            verified: false,
            message: msg || `HTTP ${res.status || 'ERR'}`,
            attempts: 1,
          });
          addStep({
            phase: 'run',
            label: `${pick.slot.name} (#${pick.slot.id}) chưa nhận được`,
            ok: false,
            detail: `HTTP ${res.status || 'ERR'} · ${msg || res.error || 'Thất bại'}`,
            taskId: pick.slot.id,
          });
        }
      }
    }

    // Giai đoạn 3: Tự nhận thưởng mốc 10 lượt Ads 3-4-5 (claim_ads3_ach) nếu đủ điểm
    let achClaims = 0;
    while (!params.shouldStop?.() && getNum('ads3_points') >= 10 && achClaims < 5) {
      achClaims += 1;
      addStep({
        phase: 'run',
        label: `Nhận thưởng mốc 10 lượt Ads 3-4-5 (${getNum('ads3_points')}/10)`,
        ok: true,
        detail: 'POST save_score.php · action=claim_ads3_ach',
        taskId: 'claim_ads3_ach',
      });
      const achRes = await params.execute({
        url: params.syncUrl,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: 'form',
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body: buildFormBody('claim_ads3_ach', '0', ''),
      });
      const hadExplicitPoints =
        isPlainObject(achRes.json) &&
        isPlainObject(achRes.json.data) &&
        'ads3_points' in achRes.json.data;
      mergeServerData(achRes.json);
      const achMsg = pickMessage(achRes);
      const achOk = achRes.ok && achRes.appOk;
      runCount += 1;
      results.push({
        taskId: 'claim_ads3_ach',
        title: 'Bonus thành tích Ads 3-4-5 (10/10)',
        success: achOk,
        verified: achOk,
        message: achMsg || (achOk ? 'Đã nhận thưởng mốc 10 lượt Ads 3-4-5' : `HTTP ${achRes.status || 'ERR'}`),
        attempts: 1,
      });
      addStep({
        phase: 'run',
        label: achOk ? 'Đã nhận thưởng mốc Ads 3-4-5' : 'Chưa nhận được mốc Ads 3-4-5',
        ok: achOk,
        detail: achMsg || `HTTP ${achRes.status || 'ERR'}`,
        taskId: 'claim_ads3_ach',
      });
      if (!achOk) break;
      if (!hadExplicitPoints) {
        latestSyncData.ads3_points = Math.max(0, getNum('ads3_points') - 10);
      }
      await sleep(500, params.shouldStop);
    }

    // Đánh dấu toàn bộ cụm reward.php đã xử lý xong để vòng chung bên dưới chỉ chạy nốt các nhiệm vụ Video còn lại
    for (const id of ['15', '16', '17', '19', '20', '21', 'ads_1', 'ads_2', 'bonus_3', 'bonus_4', 'bonus_5', 'claim_ads3_ach']) {
      succeeded.add(id);
    }
    for (const t of taskMap.values()) {
      if (/reward\.php/i.test(t.endpointUrl || '')) {
        succeeded.add(String(t.taskId ?? t.id));
      }
    }
    // Bổ sung Video 1 (#4) & Video 2 (#5) nếu sync có dữ liệu mà người dùng chưa quét lại
    for (const [vidId, vidTitle] of [
      [4, 'Xem Video 1'],
      [5, 'Xem Video 2'],
    ] as const) {
      if (`task_${vidId}` in latestSyncData && !taskMap.has(String(vidId))) {
        addOrMergeTask({
          id: `video:${vidId}`,
          taskId: vidId,
          title: vidTitle,
          kind: 'video',
          endpointUrl: params.syncUrl,
          contentType: 'form',
          actions: ['do_task'],
          completed: false,
          source: 'php-sync',
        });
      }
    }
    // Không gọi lại bộ mở khoá save_score.php kiểu cũ khi đã dùng giao thức reward.php chuẩn
    unlockedOnce = true;
    unlockFailures = 2;
  }

  // Ánh xạ các action ads/video/bonus độc lập đọc được từ JS của game về đúng slot chuẩn (hoặc tạo task riêng nếu là action đặc biệt như claim_ads3_ach)
  const mapActionToCanonicalSlot = (actionName: string): { id: string; title: string; kind: 'ads' | 'video' } | null => {
    const low = actionName.toLowerCase();
    const bonusM = /(?:bonus(?:_?ads?)?|ads?)_?([345])$/i.exec(low);
    if (bonusM) {
      return { id: `bonus_${bonusM[1]}`, title: `Bonus Ads ${bonusM[1]}`, kind: 'ads' };
    }
    const adsM = /(?:watch_|do_|claim_|reward_)?ads?_?([12])$/i.exec(low);
    if (adsM) {
      return { id: `ads_${adsM[1]}`, title: `Xem Ads ${adsM[1]}`, kind: 'ads' };
    }
    const vidM = /(?:watch_|do_|claim_|reward_)?vid(?:eo)?_?([12])$/i.exec(low);
    if (vidM) {
      return { id: `video_${vidM[1]}`, title: `Xem Video ${vidM[1]}`, kind: 'video' };
    }
    return null;
  };

  // Bảo đảm luôn có 3 nhiệm vụ Bonus 3, Bonus 4, Bonus 5 (và merge action chuẩn cho các slot đã có từ sync)
  const guaranteedBonusSlots: Array<{ id: string; title: string; kind: 'ads' | 'video'; actions: string[] }> = [
    {
      id: 'ads_1',
      title: 'Xem Ads 1',
      kind: 'ads',
      actions: ['watch_ads_1', 'watch_ad_1', 'do_ads_1', 'ads_1', 'claim_ads_1', 'watch_ads', 'watch_ad', 'do_task'],
    },
    {
      id: 'ads_2',
      title: 'Xem Ads 2',
      kind: 'ads',
      actions: ['watch_ads_2', 'watch_ad_2', 'do_ads_2', 'ads_2', 'claim_ads_2', 'watch_ads', 'watch_ad', 'do_task'],
    },
    {
      id: 'video_1',
      title: 'Xem Video 1',
      kind: 'video',
      actions: ['watch_video_1', 'do_video_1', 'video_1', 'claim_video_1', 'watch_video', 'do_video_task', 'do_task'],
    },
    {
      id: 'video_2',
      title: 'Xem Video 2',
      kind: 'video',
      actions: ['watch_video_2', 'do_video_2', 'video_2', 'claim_video_2', 'watch_video', 'do_video_task', 'do_task'],
    },
    {
      id: 'bonus_3',
      title: 'Bonus Ads 3',
      kind: 'ads',
      actions: [
        'bonus_ads_3',
        'watch_ads_3',
        'watch_ad_3',
        'claim_bonus_3',
        'do_bonus_3',
        'bonus_3',
        'ads_3',
        'claim_ads_3',
        'claim_ads3_ach',
        'do_bonus',
        'claim_bonus',
        'watch_ads',
        'do_task',
      ],
    },
    {
      id: 'bonus_4',
      title: 'Bonus Ads 4',
      kind: 'ads',
      actions: [
        'bonus_ads_4',
        'watch_ads_4',
        'watch_ad_4',
        'claim_bonus_4',
        'do_bonus_4',
        'bonus_4',
        'ads_4',
        'claim_ads_4',
        'do_bonus',
        'claim_bonus',
        'watch_ads',
        'do_task',
      ],
    },
    {
      id: 'bonus_5',
      title: 'Bonus Ads 5',
      kind: 'ads',
      actions: [
        'bonus_ads_5',
        'watch_ads_5',
        'watch_ad_5',
        'claim_bonus_5',
        'do_bonus_5',
        'bonus_5',
        'ads_5',
        'claim_ads_5',
        'do_bonus',
        'claim_bonus',
        'watch_ads',
        'do_task',
      ],
    },
  ];

  // 1) Gộp mọi standalone action quét được vào đúng slot chuẩn trước (để action thật từ game đứng đầu tiên)
  const coveredActionNames = new Set<string>();
  for (const t of taskMap.values()) {
    coveredActionNames.add(String(t.taskId).toLowerCase());
    for (const a of t.actions || []) coveredActionNames.add(a.toLowerCase());
  }
  const standaloneAds = hasRewardPhpCluster
    ? []
    : discoveredActions.filter((a) => STANDALONE_ADS_ACTION_RE.test(a));
  for (const actionName of standaloneAds) {
    const slot = mapActionToCanonicalSlot(actionName);
    if (slot) {
      addOrMergeTask(
        {
          id: `video:${slot.id}`,
          taskId: slot.id,
          title: slot.title,
          kind: slot.kind,
          endpointUrl: params.syncUrl,
          contentType: 'form',
          actions: [actionName],
          completed: doneFlags[slot.id] === true || doneFlags[actionName] === true,
          source: 'php-sync',
        },
        true,
      );
      coveredActionNames.add(actionName.toLowerCase());
      continue;
    }
    if (coveredActionNames.has(actionName.toLowerCase())) continue;
    addOrMergeTask({
      id: `action:${actionName}`,
      taskId: actionName,
      title: actionName === 'claim_ads3_ach' ? 'Bonus thành tích Ads 3 (claim_ads3_ach)' : `Hành động quảng cáo/bonus (${actionName})`,
      kind: /vid/i.test(actionName) ? 'video' : 'ads',
      endpointUrl: params.syncUrl,
      contentType: 'form',
      actions: [actionName],
      completed: doneFlags[actionName] === true,
      source: 'php-sync',
    });
    coveredActionNames.add(actionName.toLowerCase());
  }

  // 2) Bảo đảm các slot cốt lõi (đặc biệt Bonus 3-4-5) luôn có mặt với các game không dùng reward.php
  const slotsToEnsure = hasRewardPhpCluster ? [] : guaranteedBonusSlots;
  for (const bSlot of slotsToEnsure) {
    const existing = taskMap.get(bSlot.id);
    if (existing) {
      addOrMergeTask(
        {
          ...existing,
          title: existing.title.startsWith('Nhiệm vụ #') ? bSlot.title : existing.title,
          actions: bSlot.actions,
          completed: existing.completed || doneFlags[bSlot.id] === true,
        },
        false,
      );
      continue;
    }
    // Với ads_1..video_2: chỉ tạo thêm nếu chưa có task cùng slot; với bonus_3..5: luôn đảm bảo có mặt
    const isBonusSlot = bSlot.id.startsWith('bonus_');
    const slotNum = bSlot.id.split('_')[1];
    const matchSlotRe = isBonusSlot
      ? new RegExp(`bonus(?:\\s*ads?)?\\s*#?\\s*${slotNum}\\b|(?:^|[_-])(?:bonus|ads?)[_-]?${slotNum}$`, 'i')
      : new RegExp(`(?:${bSlot.kind === 'video' ? 'video' : 'ads?'})\\s*#?\\s*${slotNum}\\b`, 'i');
    const alreadyExists = Array.from(taskMap.values()).some(
      (t) =>
        matchSlotRe.test(t.title) ||
        matchSlotRe.test(String(t.taskId ?? '')) ||
        t.actions.some((a) => matchSlotRe.test(a)),
    );
    if (!alreadyExists) {
      addOrMergeTask({
        id: `video:${bSlot.id}`,
        taskId: bSlot.id,
        title: bSlot.title,
        kind: bSlot.kind,
        endpointUrl: params.syncUrl,
        contentType: 'form',
        actions: bSlot.actions,
        completed: doneFlags[bSlot.id] === true,
        source: 'php-sync',
      });
    }
  }

  const effectiveMaxRuns = hasRewardPhpCluster
    ? Math.min(40, Math.max(18, maxCycles + 16))
    : maxRuns;

  for (let cycle = 1; cycle <= maxCycles; cycle += 1) {
    if (params.shouldStop?.()) {
      stoppedReason = 'Đã dừng theo yêu cầu người dùng.';
      break;
    }

    if (runCount >= effectiveMaxRuns) {
      stoppedReason = `Đã chạy tối đa ${effectiveMaxRuns} nhiệm vụ trong một lượt.`;
      break;
    }

    // Nếu có nhiệm vụ bonus vừa bị khoá lại và vẫn mở khoá được → mở khoá lại trước khi thử tiếp
    if (blocked.size > 0 && gate && unlockFailures < 2) {
      addStep({
        phase: 'info',
        label: `Vòng ${cycle}: mở khoá lại cụm bonus`,
        ok: true,
        detail: 'Nhiệm vụ bonus vừa bị khoá — mở khoá để thử lại 1 lần.',
      });
      await unlockGate();
      unlockedOnce = true;
      needReunlockForBonus = false;
      if (params.shouldStop?.()) {
        stoppedReason = 'Đã dừng theo yêu cầu người dùng.';
        break;
      }
      // Nếu mở khoá thất bại, không lặp vô hạn các task đã bị blocked nữa → chuyển sang exhausted để chạy tiếp các task khác!
      if (unlockFailures >= 2) {
        for (const k of blocked) exhausted.add(k);
        blocked.clear();
      }
    }

    let pending = pendingTasks();

    if (pending.length === 0) {
      if (!gate || unlockFailures >= 2) {
        stoppedReason =
          results.length > 0
            ? 'Đã chạy hết tất cả nhiệm vụ Ads, Video và Bonus trong danh sách.'
            : 'Không còn nhiệm vụ nào để làm.';
        break;
      }
      addStep({
        phase: 'info',
        label: `Vòng ${cycle}: hết nhiệm vụ đang mở`,
        ok: true,
        detail: 'Thử mở khoá cụm Bonus 3-4-5 để lấy thêm nhiệm vụ.',
      });
      await unlockGate();
      unlockedOnce = true;
      needReunlockForBonus = false;
      if (params.shouldStop?.()) {
        stoppedReason = 'Đã dừng theo yêu cầu người dùng.';
        break;
      }
      pending = pendingTasks();
      if (pending.length === 0) {
        stoppedReason = 'Đã mở khoá nhưng game không trả thêm nhiệm vụ mới.';
        break;
      }
    }

    const task = pending[0];
    const key = String(task.taskId ?? task.id);
    const tries = attempted.get(key) || 0;
    const taskIsBonus = isBonusTask(task);

    // Trước khi chạy nhiệm vụ Bonus đầu tiên (hoặc sau khi làm xong 1 nhiệm vụ Bonus trước đó làm cụm đóng lại)
    // → chủ động mở khoá cổng Bonus trước!
    if (taskIsBonus && gate && unlockFailures < 2 && (!unlockedOnce || needReunlockForBonus)) {
      addStep({
        phase: 'info',
        label: `Vòng ${cycle}: mở khoá cổng Bonus trước khi chạy ${task.title}`,
        ok: true,
        detail: unlockedOnce
          ? 'Mở lại cổng Bonus cho nhiệm vụ tiếp theo (3 → 4 → 5).'
          : 'Vào kênh thông báo và gửi lệnh mở khoá cụm Bonus 3-4-5.',
        taskId: task.taskId,
      });
      await unlockGate();
      unlockedOnce = true;
      needReunlockForBonus = false;
      if (params.shouldStop?.()) {
        stoppedReason = 'Đã dừng theo yêu cầu người dùng.';
        break;
      }
      if (doneFlags[String(task.taskId)] === true) {
        succeeded.add(key);
        continue;
      }
    }

    addStep({
      phase: 'run',
      label: `Vòng ${cycle}: chạy nhiệm vụ #${String(task.taskId)} — ${task.title}`,
      ok: true,
      detail: `Loại: ${taskIsBonus ? 'bonus' : task.kind}${task.reward ? ` · thưởng ${task.reward}` : ''}`,
      taskId: task.taskId,
    });

    let res = await runOne(task, watchSeconds, Boolean(params.openAdLink));
    let usedAttempts = res.attempts.filter((attempt) => attempt.action !== 'open_link').length;

    const retryable =
      !params.shouldStop?.() &&
      !res.success &&
      (WATCH_AGAIN_RE.test(res.message || '') || usedAttempts <= 1) &&
      tries < 1;

    if (retryable) {
      addStep({
        phase: 'info',
        label: `Nhiệm vụ #${String(task.taskId)} bị từ chối — thử lại với 15s xem + mở link`,
        ok: false,
        detail: res.message,
        taskId: task.taskId,
      });
      await sleep(700, params.shouldStop);
      if (!params.shouldStop?.()) {
        res = await runOne(task, Math.max(15, watchSeconds), true);
        usedAttempts += res.attempts.filter((attempt) => attempt.action !== 'open_link').length;
      }
    }

    attempted.set(key, tries + 1);
    runCount += 1;

    results.push({
      taskId: task.taskId,
      title: task.title,
      success: res.success,
      verified: res.verified,
      message: res.message,
      attempts: usedAttempts,
    });

    const attemptsBrief = res.attempts
      .filter((a) => a.action !== 'open_link')
      .slice(0, 6)
      .map((a) => `${a.action}[${a.status || 'ERR'}]: ${(a.message || a.preview || '—').replace(/\s+/g, ' ').slice(0, 90)}`)
      .join(' | ');

    if (res.success) {
      succeeded.add(key);
      doneFlags[String(task.taskId)] = true;
      // Sau khi xong 1 nhiệm vụ Bonus, đánh dấu cần mở khoá lại cổng cho nhiệm vụ Bonus kế tiếp
      if (taskIsBonus) {
        needReunlockForBonus = true;
      }
      addStep({
        phase: 'run',
        label: `Xong nhiệm vụ #${String(task.taskId)} — ${task.title}`,
        ok: true,
        detail: attemptsBrief ? `${res.message} · ${attemptsBrief}` : res.message,
        taskId: task.taskId,
      });
    } else {
      // Tránh kẹt vòng lặp vô hạn: chỉ cho phép thử lại sau mở khoá tối đa 1 lần đối với task bonus;
      // các task đã thử >= 2 lần hoặc task không phải bonus thì chuyển sang task tiếp theo!
      if (taskIsBonus && tries < 1 && gate && unlockFailures < 2) {
        blocked.add(key);
      } else {
        exhausted.add(key);
      }
      addStep({
        phase: 'run',
        label: `Chưa nhận được nhiệm vụ #${String(task.taskId)} — ${task.title}`,
        ok: false,
        detail: attemptsBrief ? `${res.message} · Thử: ${attemptsBrief}` : res.message,
        taskId: task.taskId,
      });
    }

    if (res.profile && Object.keys(res.profile).length > 0) {
      profile = { ...(profile || {}), ...res.profile };
    }

    if (params.shouldStop?.()) {
      stoppedReason = 'Đã dừng theo yêu cầu người dùng.';
      break;
    }

    await syncOnce(`sau nhiệm vụ #${String(task.taskId)}`);
  }

  if (!stoppedReason) {
    stoppedReason =
      pendingTasks().length === 0
        ? 'Đã chạy hết tất cả nhiệm vụ đang mở.'
        : `Dừng sau ${maxCycles} vòng — còn ${pendingTasks().length} nhiệm vụ, bấm chạy tiếp.`;
  }

  addStep({ phase: 'done', label: 'Kết thúc lượt chạy', ok: true, detail: stoppedReason });

  const finalResult = buildSnapshot(stoppedReason);
  params.onProgress?.(finalResult);
  return finalResult;
}
