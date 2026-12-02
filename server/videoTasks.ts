import { safeFetch } from './ssrf.ts';
import type { TaskCandidate, TracedActionTask } from './taskHints.ts';

export type VideoAuthModeId =
  | 'form-init'
  | 'jwt-bearer'
  | 'cookie'
  | 'tma'
  | 'x-tg-init-data'
  | 'x-init-data'
  | 'init-data-hdr'
  | 'bearer-init'
  | 'raw-auth'
  | 'query-init'
  | 'none';

export interface VideoRequestParams {
  url: string;
  method: string;
  pageOrigin: string;
  initData: string;
  authMode: VideoAuthModeId;
  contentType?: 'json' | 'form';
  jwtToken?: string;
  cookieHeader?: string;
  body?: string;
}

export interface VideoRequestResult {
  ok: boolean;
  appOk: boolean;
  appMessage?: string;
  status: number;
  isJson: boolean;
  json: unknown;
  textPreview: string;
  error?: string;
  durationMs: number;
}

/** Hàm gọi HTTP do server truyền vào (dùng chung executeGameRequest, tránh import vòng) */
export type VideoExecutor = (params: VideoRequestParams) => Promise<VideoRequestResult>;

/**
 * Nhiệm vụ video / quảng cáo (video tasks)
 * ------------------------------------------------------------------
 * Mini App kiểu "xem video / xem ads nhận thưởng" thường:
 *   1. Người dùng bấm nút (Xem Ads 1, Xem Ads 2, Xem Video 1, Xem Video 2…)
 *   2. SDK quảng cáo (Adsgram/Monetag…) phát hoặc mở link quảng cáo
 *   3. Xem xong → client gọi API server game (`syncServer(action, ...)` hoặc `.php`)
 *      để cộng thưởng và tăng bộ đếm / bật cờ đã xong
 *
 * Module này:
 *   - Nhận diện nhiệm vụ từ mã HTML/JS đã lần dấu (`tracedTasks`), bảng task, sync, và các action ads/video
 *   - Bảo đảm luôn có đủ 4 slot cốt lõi (Xem Ads 1, Xem Ads 2, Xem Video 1, Xem Video 2)
 *   - Tự dò đúng `action` & payload mà không dừng nhầm khi PHP trả JSON sync mặc định
 *   - Đối chiếu trước/sau bằng `action=sync` (số dư, số nhiệm vụ hôm nay, bộ đếm ads/video, cờ done)
 */

export type VideoTaskKind = 'video' | 'ads' | 'watch' | 'link';

export interface VideoTaskDef {
  id: string;
  taskId: string | number | null;
  title: string;
  reward?: string;
  kind: VideoTaskKind;
  /** Link cần mở (quảng cáo / kênh / youtube…) nếu có */
  taskUrl?: string;
  /** Endpoint thật sự nhận lệnh hoàn thành nhiệm vụ */
  endpointUrl?: string;
  contentType: 'form' | 'json';
  /** Body mẫu chính xác đọc trực tiếp từ hàm onclick/JS của game (nếu có) */
  bodyTemplate?: string;
  /** Các action nên thử, theo thứ tự ưu tiên */
  actions: string[];
  completed: boolean;
  source: 'php-sync' | 'task-list' | 'manual';
  note?: string;
}

const VIDEO_TITLE_RE =
  /(video|vid[ée]o|qu[ảa]ng\s*c[áa]o|quang\s*cao|\bads?\b|\badvert\w*|watch|xem\s*clip|\bclip\b|rewarded|ki[ếe]m\s*th[êe]m|bonus|th[ưởu][ởo]ng\s*th[êe]m|th[àa]nh\s*t[íi]ch\s*ph[ụu]|ads[345])/i;

const AD_HOST_RE =
  /(adsgram|monetag|onclicka|adsterra|richads|libtl|tads\.me|yelz|adsonar|adcash|propellerads|clickadu|mgid|taboola)/i;

const VIDEO_ACTION_RE = /(video|watch|ads?|advert|reward|bonus)/i;

const EXCLUDED_VIDEO_ACTION_RE =
  /^(?:sync|login|auth|spin_jackpot|do_checkin|withdraw|sell|buy|wallet|claim_achievement|claim_ads3_ach|bxh|leaderboard|check_channel|join_channel|verify_channel|subscribe_channel|unlock_bonus_channel|get_tasks|task_list|bonus_step|bonus_start|bonus_claim|reward)$/i;

const UNLOCK_OR_CHANNEL_ACTION_RE = /(unlock|channel|join|sub|gate|check_)/i;

const GENERIC_VIDEO_ACTIONS = new Set([
  'do_task',
  'watch_ad',
  'do_video_task',
  'watch_video',
  'complete_task',
  'claim_task',
  'claim_ad_reward',
  'reward_ad',
]);

const DEFAULT_VIDEO_ACTIONS = [
  'do_task',
  'watch_ad',
  'do_video_task',
  'watch_video',
  'complete_task',
  'claim_task',
  'claim_ad_reward',
  'reward_ad',
];

interface CoreSlotDef {
  id: string;
  title: string;
  kind: 'ads' | 'video';
  slotNum: number;
  matchRe: RegExp;
  defaultActions: string[];
}

const CORE_ADS_VIDEO_SLOTS: CoreSlotDef[] = [
  {
    id: 'ads_1',
    title: 'Xem Ads 1',
    kind: 'ads',
    slotNum: 1,
    matchRe: /(?:xem\s*)?ads?\s*#?\s*1\b|qu[ảa]ng\s*c[áa]o\s*#?\s*1\b|(?:^|[_-])ads?[_-]?1$/i,
    defaultActions: [
      'watch_ads_1',
      'watch_ad_1',
      'watch_ads1',
      'watch_ad1',
      'ads_1',
      'ads1',
      'claim_ads_1',
      'claim_ads1',
      'do_ads_1',
      'watch_ads',
      'watch_ad',
      'do_ads',
      'do_task',
    ],
  },
  {
    id: 'ads_2',
    title: 'Xem Ads 2',
    kind: 'ads',
    slotNum: 2,
    matchRe: /(?:xem\s*)?ads?\s*#?\s*2\b|qu[ảa]ng\s*c[áa]o\s*#?\s*2\b|(?:^|[_-])ads?[_-]?2$/i,
    defaultActions: [
      'watch_ads_2',
      'watch_ad_2',
      'watch_ads2',
      'watch_ad2',
      'ads_2',
      'ads2',
      'claim_ads_2',
      'claim_ads2',
      'do_ads_2',
      'watch_ads',
      'watch_ad',
      'do_ads',
      'do_task',
    ],
  },
  {
    id: 'video_1',
    title: 'Xem Video 1',
    kind: 'video',
    slotNum: 1,
    matchRe: /(?:xem\s*)?vid[ée]?o\s*#?\s*1\b|(?:^|[_-])vid(?:eo)?[_-]?1$/i,
    defaultActions: [
      'watch_video_1',
      'watch_video1',
      'video_1',
      'video1',
      'do_video_1',
      'do_video1',
      'claim_video_1',
      'claim_video1',
      'watch_video',
      'do_video_task',
      'do_task',
    ],
  },
  {
    id: 'video_2',
    title: 'Xem Video 2',
    kind: 'video',
    slotNum: 2,
    matchRe: /(?:xem\s*)?vid[ée]?o\s*#?\s*2\b|(?:^|[_-])vid(?:eo)?[_-]?2$/i,
    defaultActions: [
      'watch_video_2',
      'watch_video2',
      'video_2',
      'video2',
      'do_video_2',
      'do_video2',
      'claim_video_2',
      'claim_video2',
      'watch_video',
      'do_video_task',
      'do_task',
    ],
  },
  {
    id: 'bonus_3',
    title: 'Xem Ads 3',
    kind: 'ads',
    slotNum: 3,
    matchRe: /(?:bonus|xem)?\s*ads?\s*#?\s*3\b|(?:^|[_-])(?:bonus|ads?)[_-]?3$|^17$/i,
    defaultActions: [
      'reward',
      'bonus_ads_3',
      'watch_ads_3',
      'ads_3',
      'claim_ads_3',
      'do_task',
    ],
  },
  {
    id: 'bonus_4',
    title: 'Xem Ads 4',
    kind: 'ads',
    slotNum: 4,
    matchRe: /(?:bonus|xem)?\s*ads?\s*#?\s*4\b|(?:^|[_-])(?:bonus|ads?)[_-]?4$|^19$/i,
    defaultActions: [
      'reward',
      'bonus_ads_4',
      'watch_ads_4',
      'ads_4',
      'claim_ads_4',
      'do_task',
    ],
  },
  {
    id: 'bonus_5',
    title: 'Xem Ads 5',
    kind: 'ads',
    slotNum: 5,
    matchRe: /(?:bonus|xem)?\s*ads?\s*#?\s*5\b|(?:^|[_-])(?:bonus|ads?)[_-]?5$|^20$/i,
    defaultActions: [
      'reward',
      'bonus_ads_5',
      'watch_ads_5',
      'ads_5',
      'claim_ads_5',
      'do_task',
    ],
  },
];

export function looksLikeVideoTitle(title?: string | null): boolean {
  if (!title) return false;
  return VIDEO_TITLE_RE.test(title);
}

export function isAdProviderUrl(url?: string | null): boolean {
  if (!url) return false;
  return AD_HOST_RE.test(url);
}

function toEntries<T>(src?: Map<number, T> | Array<[number, T]>): Array<[number, T]> {
  if (!src) return [];
  return src instanceof Map ? Array.from(src.entries()) : src;
}

function isTruthyFlag(val: unknown): boolean {
  return val === 1 || val === '1' || val === true || val === 'true';
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function readDoneFlag(data: Record<string, unknown>, taskId: string | number): boolean {
  const idStr = String(taskId).trim();
  if (!idStr) return false;

  const directKeys = [
    `task_${idStr}_done_today`,
    `task_${idStr}_done`,
    `task_${idStr}_is_done`,
    `${idStr}_done_today`,
    `${idStr}_done`,
    `${idStr}_is_done`,
    `${idStr}_completed`,
    `${idStr}_claimed`,
    `${idStr}_watched`,
  ];
  for (const key of directKeys) {
    if (isTruthyFlag(data[key])) return true;
  }

  if (idStr.toLowerCase() === 'claim_ads3_ach') {
    for (const key of ['ads3_ach', 'ads3_ach_done', 'ads3_ach_claimed', 'claim_ads3_ach', 'claim_ads3_ach_done']) {
      if (isTruthyFlag(data[key])) return true;
    }
  }

  // Hỗ trợ giới hạn 2 lượt/giờ cho Ads 3/4/5 (taskId 17, 19, 20): ads_daily_<id> & ads_unlock_<id>
  // và hồi chiêu 30 phút (task_<id> là Unix timestamp) cho Xem Ads 1-2 & Xem Video 1-23
  if (/^\d+$/.test(idStr)) {
    const nowSec = Date.now() / 1000;
    const unlockAt = toFiniteNumber(data[`ads_unlock_${idStr}`]);
    if (unlockAt !== null && unlockAt > 0) {
      return nowSec < unlockAt;
    }
    const dailyCount = toFiniteNumber(data[`ads_daily_${idStr}`]);
    const resetAt = toFiniteNumber(data.ads_daily_reset_at);
    if (dailyCount !== null && dailyCount >= 2) {
      if (resetAt === null || nowSec < resetAt) return true;
    }
    if (!['17', '19', '20', '21'].includes(idStr)) {
      const lastTs = toFiniteNumber(data[`task_${idStr}`]);
      if (lastTs !== null && lastTs > 1_000_000_000 && nowSec - lastTs < 1800) {
        return true;
      }
    }
  }

  // Hỗ trợ slot kiểu ads_1 / ads1 / ad_1 / video_1 / video1 / bonus_3 / bonus3
  const slotMatch = /^(ads?|video|vid|bonus)[_-]?(\d+)$/i.exec(idStr);
  if (slotMatch) {
    const isVideo = /^vid/i.test(slotMatch[1]);
    const isBonus = /^bonus/i.test(slotMatch[1]);
    const num = slotMatch[2];
    const stems = isVideo
      ? [`video_${num}`, `video${num}`, `vid_${num}`, `vid${num}`]
      : isBonus
        ? [`bonus_${num}`, `bonus${num}`, `bonus_ads_${num}`, `bonus_ads${num}`, `ads_${num}`, `ads${num}`, `ad_${num}`]
        : [`ads_${num}`, `ads${num}`, `ad_${num}`, `ad${num}`];

    for (const stem of stems) {
      const flagKeys = [
        `${stem}_done_today`,
        `${stem}_done`,
        `${stem}_is_done`,
        `${stem}_completed`,
        `${stem}_claimed`,
        `watch_${stem}_done`,
        `watch_${stem}_done_today`,
      ];
      for (const k of flagKeys) {
        if (isTruthyFlag(data[k])) return true;
      }

      // Kiểm tra bộ đếm theo giới hạn ngày (vd: ads_1_count >= ads_1_max)
      const countKeys = [`${stem}_count`, `${stem}_watched`, `${stem}_today`, `today_${stem}`];
      const maxKeys = [`${stem}_max`, `${stem}_limit`, `max_${stem}`, `limit_${stem}`];
      let countVal: number | null = null;
      let maxVal: number | null = null;
      for (const ck of countKeys) {
        const n = toFiniteNumber(data[ck]);
        if (n !== null) {
          countVal = n;
          break;
        }
      }
      for (const mk of maxKeys) {
        const n = toFiniteNumber(data[mk]);
        if (n !== null && n > 0) {
          maxVal = n;
          break;
        }
      }
      if (countVal !== null && maxVal !== null && countVal >= maxVal) {
        return true;
      }
    }
  }

  return false;
}

export interface BuildVideoTasksInput {
  pageOrigin: string;
  syncPath?: string | null;
  dailyTaskUrls?: Map<number, string> | Array<[number, string]>;
  dailyTaskTitles?: Map<number, string> | Array<[number, string]>;
  tasksFound?: Array<{
    id: string;
    title: string;
    reward?: string;
    rawId?: string | number;
    taskUrl?: string;
    completed: boolean;
  }>;
  actions?: string[];
  syncData?: Record<string, unknown>;
  /** Mọi taskId bộ quét nhặt được (HTML/JS/trạng thái game) */
  candidates?: TaskCandidate[];
  /** Các nút Xem Ads / Xem Video đã lần dấu trực tiếp từ onclick → hàm JS → syncServer/fetch */
  tracedTasks?: TracedActionTask[];
}

function formatActionTitle(action: string): string {
  if (action.toLowerCase() === 'claim_ads3_ach') return 'Bonus thành tích Ads 3 (claim_ads3_ach)';
  const bonusM = /bonus(?:_?ads?)?[_-]?(\d+)/i.exec(action);
  if (bonusM) return `Bonus Ads ${bonusM[1]} (${action})`;
  const adsM = /(?:ads?)[_-]?(\d+)/i.exec(action);
  if (adsM) return `Xem Ads ${adsM[1]} (${action})`;
  const vidM = /(?:vid(?:eo)?)[_-]?(\d+)/i.exec(action);
  if (vidM) return `Xem Video ${vidM[1]} (${action})`;
  if (/bonus/i.test(action)) return `Bonus (${action})`;
  if (/video/i.test(action)) return `Xem Video (${action})`;
  if (/ads?/i.test(action)) return `Xem Ads (${action})`;
  return `Nhiệm vụ (${action})`;
}

/**
 * Dựng danh sách nhiệm vụ video/ads từ những gì bộ quét đọc được.
 * Ưu tiên:
 *  0) Các nút onclick đã lần dấu được action + body thật (`tracedTasks`)
 *  0B) Các action ads/video độc lập phát hiện trong JS
 *  1-4) Bảng task trong HTML, link mạng quảng cáo, ứng viên mù cấu trúc, task JSON
 *  5) Bảo đảm đủ 4 slot cốt lõi (Xem Ads 1, Xem Ads 2, Xem Video 1, Xem Video 2)
 */
export function buildVideoTasks(input: BuildVideoTasksInput): VideoTaskDef[] {
  const urls = new Map<number, string>(toEntries(input.dailyTaskUrls));
  const titles = new Map<number, string>(toEntries(input.dailyTaskTitles));
  const syncData = input.syncData || {};
  const detectedActions = Array.from(
    new Set(
      (input.actions || [])
        .map((a) => a.trim())
        .filter(
          (a) =>
            a.length >= 2 &&
            VIDEO_ACTION_RE.test(a) &&
            !EXCLUDED_VIDEO_ACTION_RE.test(a) &&
            !UNLOCK_OR_CHANNEL_ACTION_RE.test(a),
        ),
    ),
  );
  const orderedActions = Array.from(
    new Set([...detectedActions, ...DEFAULT_VIDEO_ACTIONS]),
  ).slice(0, 10);

  const endpointUrl = input.syncPath ? `${input.pageOrigin}${input.syncPath}` : undefined;
  const out = new Map<string, VideoTaskDef>();

  const push = (def: VideoTaskDef) => {
    const key = String(def.taskId ?? '').trim();
    if (!key || key === '0' || key.includes('${') || key.includes('}')) return;
    if (def.source !== 'manual' && /^\d+$/.test(key) && Number(key) >= 1000) return;
    if (out.has(key)) {
      const current = out.get(key)!;
      if (!current.taskUrl && def.taskUrl) current.taskUrl = def.taskUrl;
      if (!current.bodyTemplate && def.bodyTemplate) current.bodyTemplate = def.bodyTemplate;
      if (!current.endpointUrl && def.endpointUrl) current.endpointUrl = def.endpointUrl;
      if (current.actions.length < def.actions.length) {
        current.actions = Array.from(new Set([...current.actions, ...def.actions])).slice(0, 12);
      }
      if (current.completed === false && def.completed) current.completed = true;
      return;
    }
    out.set(key, def);
  };

  // 0A) Nhiệm vụ đã lần dấu trực tiếp từ nút HTML onclick → hàm JS → syncServer/fetch
  for (const traced of input.tracedTasks || []) {
    const targetEndpoint = traced.endpointPath
      ? `${input.pageOrigin}${traced.endpointPath.startsWith('/') ? traced.endpointPath : `/${traced.endpointPath}`}`
      : endpointUrl;
    const isRewardEndpoint = /reward\.php/i.test(targetEndpoint || '');
    const taskActions =
      isRewardEndpoint || traced.action === 'bonus_step' || traced.action === 'claim_ads3_ach'
        ? [traced.action]
        : Array.from(
            new Set([traced.action, ...orderedActions].filter(Boolean)),
          ).slice(0, 10);
    const done =
      readDoneFlag(syncData, traced.taskId) || readDoneFlag(syncData, traced.action);
    push({
      id: `video:${traced.taskId}`,
      taskId: traced.taskId,
      title: traced.title,
      kind: traced.kind,
      taskUrl: traced.taskUrl,
      endpointUrl: targetEndpoint,
      contentType: 'form',
      bodyTemplate: traced.bodyTemplate,
      actions: taskActions,
      completed: done,
      source: 'php-sync',
      note: `Lần dấu trực tiếp từ mã game (${traced.evidence}).`,
    });
  }

  // 0B) Các action ads/video cụ thể phát hiện trong JS (vd: watch_ads_1, watch_video_2, claim_ads1…)
  const coveredActions = new Set<string>();
  for (const t of out.values()) {
    for (const a of t.actions) coveredActions.add(a.toLowerCase());
  }
  for (const action of detectedActions) {
    const lower = action.toLowerCase();
    if (GENERIC_VIDEO_ACTIONS.has(lower)) continue;
    if (coveredActions.has(lower)) continue;
    // Chỉ tạo task riêng cho các action thực sự mang nghĩa xem ads / xem video / bonus / nhận thưởng ads
    if (!/(?:watch|ads?|video|vid|reward|bonus|claim_ads)/i.test(lower)) continue;
    const isVideo = /vid/i.test(lower);
    const isBonus = /bonus/i.test(lower);
    const numMatch = /(\d+)$/.exec(lower);
    const slotKey =
      lower === 'claim_ads3_ach'
        ? 'claim_ads3_ach'
        : numMatch
          ? `${isBonus ? 'bonus' : isVideo ? 'video' : 'ads'}_${numMatch[1]}`
          : action;
    if (out.has(slotKey)) {
      const existing = out.get(slotKey)!;
      if (!existing.actions.includes(action)) {
        existing.actions = [action, ...existing.actions].slice(0, 12);
      }
      coveredActions.add(lower);
      continue;
    }
    push({
      id: `video:${slotKey}`,
      taskId: slotKey,
      title: formatActionTitle(action),
      kind: isVideo ? 'video' : 'ads',
      endpointUrl,
      contentType: 'form',
      actions: Array.from(new Set([action, ...orderedActions])).slice(0, 10),
      completed: readDoneFlag(syncData, slotKey) || readDoneFlag(syncData, action),
      source: 'php-sync',
      note: `Phát hiện trực tiếp action "${action}" trong mã nguồn game.`,
    });
    coveredActions.add(lower);
  }

  // 1) Nhiệm vụ lấy từ bảng task trong HTML (task-title + task-prog-<id>)
  for (const [taskId, title] of titles.entries()) {
    const url = urls.get(taskId);
    const isVideo = looksLikeVideoTitle(title) || isAdProviderUrl(url);
    if (!isVideo) continue;
    push({
      id: `video:${taskId}`,
      taskId,
      title: title.trim() || `Nhiệm vụ video #${taskId}`,
      kind: isAdProviderUrl(url) ? 'ads' : 'video',
      taskUrl: url,
      endpointUrl,
      contentType: 'form',
      actions: orderedActions,
      completed: readDoneFlag(syncData, taskId),
      source: 'php-sync',
      note: url
        ? 'Có link quảng cáo — có thể xem thủ công rồi nhận thưởng.'
        : 'Không có link riêng, chỉ cần gọi API nhận thưởng.',
    });
  }

  // 2) Link quảng cáo nhưng chưa đọc được tiêu đề
  for (const [taskId, url] of urls.entries()) {
    if (!isAdProviderUrl(url)) continue;
    push({
      id: `video:${taskId}`,
      taskId,
      title: titles.get(taskId) || `Nhiệm vụ quảng cáo #${taskId}`,
      kind: 'ads',
      taskUrl: url,
      endpointUrl,
      contentType: 'form',
      actions: orderedActions,
      completed: readDoneFlag(syncData, taskId),
      source: 'php-sync',
      note: 'Link quảng cáo tự phát hiện.',
    });
  }

  // 3) Ứng viên nhận diện mù cấu trúc (tab Video render kiểu khác, hoặc chỉ có trong sync)
  for (const candidate of input.candidates || []) {
    const rawId = candidate.taskId;
    if (rawId === null || rawId === undefined || String(rawId).trim() === '') continue;
    if (String(rawId).trim() === '0') continue;

    const numericId = Number(rawId);
    const knownDaily =
      (Number.isFinite(numericId) && (titles.has(numericId) || urls.has(numericId))) ||
      (Number.isFinite(numericId) && out.has(String(numericId)));

    const isVideo =
      candidate.videoHint ||
      looksLikeVideoTitle(candidate.title) ||
      isAdProviderUrl(candidate.url);
    const isUnknownHidden = !candidate.title && !knownDaily;

    if (!isVideo && !isUnknownHidden) continue;
    if (!isVideo && knownDaily) continue;

    push({
      id: `video:${rawId}`,
      taskId: rawId,
      title:
        candidate.title ||
        (isVideo ? `Nhiệm vụ video #${rawId}` : `Nhiệm vụ #${rawId} (nghi video/quảng cáo)`),
      reward: candidate.reward,
      kind: isAdProviderUrl(candidate.url) || /^ads?/i.test(String(rawId)) ? 'ads' : 'video',
      taskUrl: candidate.url,
      endpointUrl,
      contentType: 'form',
      actions: orderedActions,
      completed: candidate.done || readDoneFlag(syncData, rawId),
      source: 'task-list',
      note: candidate.evidence
        ? `Nhận diện tự động (${candidate.evidence})${candidate.videoHint ? ' — nằm trong vùng video/quảng cáo' : ''}.`
        : 'Nhận diện tự động từ mã game.',
    });
  }

  // 4) Nhiệm vụ dạng REST (task list JSON) có tiêu đề video
  for (const task of input.tasksFound || []) {
    if (!looksLikeVideoTitle(task.title) && !isAdProviderUrl(task.taskUrl)) continue;
    const taskId = task.rawId ?? null;
    if (taskId === null || taskId === undefined || taskId === '') continue;
    push({
      id: `video:${taskId}`,
      taskId,
      title: task.title,
      reward: task.reward,
      kind: isAdProviderUrl(task.taskUrl) ? 'ads' : 'video',
      taskUrl: task.taskUrl,
      endpointUrl,
      contentType: 'form',
      actions: orderedActions,
      completed: task.completed,
      source: 'task-list',
      note: 'Lấy từ danh sách nhiệm vụ của game.',
    });
  }

  // 5) Bảo đảm 4 nhiệm vụ cốt lõi (Xem Ads 1, Xem Ads 2, Xem Video 1, Xem Video 2) luôn có mặt
  if (endpointUrl) {
    const existingList = Array.from(out.values());
    for (const slot of CORE_ADS_VIDEO_SLOTS) {
      const alreadyCovered = existingList.some(
        (t) =>
          slot.matchRe.test(t.title) ||
          slot.matchRe.test(String(t.taskId ?? '')) ||
          t.actions.some((a) => slot.matchRe.test(a)),
      );
      if (alreadyCovered) continue;

      // Ưu tiên các action thật phát hiện trong game khớp loại (ads/video/bonus) hoặc khớp số slot
      const isBonusSlot = slot.id.startsWith('bonus_');
      const matchingDetected = detectedActions.filter(
        (a) =>
          slot.matchRe.test(a) ||
          (isBonusSlot ? /bonus|ads[345]|claim_ads3/i.test(a) : slot.kind === 'ads' ? /ads?/i.test(a) : /vid/i.test(a)),
      );
      const slotActions = Array.from(
        new Set([...matchingDetected, ...slot.defaultActions, ...orderedActions]),
      ).slice(0, 12);

      push({
        id: `video:${slot.id}`,
        taskId: slot.id,
        title: slot.title,
        kind: slot.kind,
        endpointUrl,
        contentType: 'form',
        actions: slotActions,
        completed: readDoneFlag(syncData, slot.id),
        source: 'php-sync',
        note: `Tự bổ sung nhiệm vụ ${slot.title} — máy chủ tự dò đúng action khi chạy.`,
      });
    }
  }

  const sortRank = (def: VideoTaskDef): number => {
    const idStr = String(def.taskId ?? '');
    if (idStr === '15' || idStr === 'ads_1') return -90;
    if (idStr === '16' || idStr === 'ads_2') return -80;
    if (idStr === '21') return -75;
    if (idStr === '17' || idStr === 'bonus_3') return -70;
    if (idStr === '19' || idStr === 'bonus_4') return -60;
    if (idStr === '20' || idStr === 'bonus_5') return -50;
    if (idStr === '4' || idStr === 'video_1') return -40;
    if (idStr === '5' || idStr === 'video_2') return -30;
    if (idStr === 'claim_ads3_ach') return -5;
    const num = Number(idStr);
    return Number.isFinite(num) ? num : Number.MAX_SAFE_INTEGER;
  };
  return Array.from(out.values()).sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    const diff = sortRank(a) - sortRank(b);
    if (diff !== 0) return diff;
    return String(a.taskId ?? '').localeCompare(String(b.taskId ?? ''));
  });
}

export interface VideoAttemptLog {
  label: string;
  action: string;
  url: string;
  status: number;
  httpOk: boolean;
  appOk: boolean;
  message?: string;
  preview: string;
  durationMs: number;
}

export interface VideoTaskRunResult {
  taskId: string | number | null;
  title: string;
  success: boolean;
  verified: boolean;
  skipped: boolean;
  message: string;
  attempts: VideoAttemptLog[];
  waitedMs: number;
  profile?: Record<string, string | number>;
  doneFlag?: boolean;
}

export interface RunVideoTaskParams {
  task: VideoTaskDef;
  pageOrigin: string;
  initData: string;
  authMode: VideoAuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  /** Endpoint + body dùng để đồng bộ lại trạng thái sau khi nhận thưởng */
  syncUrl?: string;
  syncBody?: string;
  /** Ads block id (Adsgram) nếu quét được — dùng cho biến thể request nâng cao */
  adBlockId?: string;
  /** Giây chờ mô phỏng xem video trước khi nhận thưởng */
  watchSeconds?: number;
  /** Có mở link quảng cáo trước khi nhận thưởng hay không */
  openAdLink?: boolean;
  maxAttempts?: number;
  /** Hàm gọi HTTP thật (do server truyền vào) */
  execute: VideoExecutor;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const FAIL_MESSAGE_RE =
  /(chưa|kh[ôo]ng\s|khong\s|lỗi|loi\b|thất bại|that bai|error|fail|invalid|sai\s|kh[ôo]ng hợp lệ|hết lượt|đủ điều kiện|not\s+(?:yet|eligible|found)|chờ|cooldown|limit)/i;

const ALREADY_DONE_RE = /(đã (?:làm|nhận|hoàn thành)|already|hôm nay đã)/i;

interface AttemptCandidate {
  label: string;
  action: string;
  url: string;
  contentType: 'form' | 'json';
  body: string;
  isExactTraced?: boolean;
}

function buildFormBody(
  action: string,
  taskId: string,
  taskUrl: string,
  extra = '',
  sellAmount = '0',
): string {
  const encodedAction = encodeURIComponent(action);
  const encodedTaskId = encodeURIComponent(taskId);
  const encodedUrl = encodeURIComponent(taskUrl || '');
  const encodedSell = encodeURIComponent(sellAmount);
  return `initData={{initDataUrl}}&startParam=&action=${encodedAction}&sellAmount=${encodedSell}&taskId=${encodedTaskId}&url=${encodedUrl}&wallet=${extra}`;
}

function buildAttempts(params: RunVideoTaskParams): AttemptCandidate[] {
  const { task } = params;
  const taskId = String(task.taskId ?? '').trim();
  const taskUrl = task.taskUrl || '';
  const endpoint = task.endpointUrl || params.syncUrl || '';
  const contentType = task.contentType || 'form';
  const adBlockId = (params.adBlockId || '').trim();

  const slotMatch = /^(ads?|video|vid|bonus)[_-]?(\d+)$/i.exec(taskId);
  const isNumeric = /^\d+$/.test(taskId);
  const slotKind = slotMatch
    ? /^vid/i.test(slotMatch[1])
      ? 'video'
      : /^bonus/i.test(slotMatch[1])
        ? 'bonus'
        : 'ads'
    : null;
  const slotNum = slotMatch ? slotMatch[2] : null;

  const actions = Array.from(
    new Set([...(task.actions || []), ...DEFAULT_VIDEO_ACTIONS].filter(Boolean)),
  ).slice(0, 14);

  const candidates: AttemptCandidate[] = [];
  const seen = new Set<string>();
  const addCandidate = (c: AttemptCandidate) => {
    const key = `${c.url}|${c.body}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  // 1) Nếu đã lần dấu được đúng bodyTemplate từ nút onclick/JS → thử ĐẦU TIÊN
  if (task.bodyTemplate && task.bodyTemplate.trim()) {
    const actionMatch = /(?:^|&)action=([^&]+)/i.exec(task.bodyTemplate);
    const tracedAction = actionMatch
      ? decodeURIComponent(actionMatch[1])
      : /reward\.php/i.test(endpoint)
        ? 'reward'
        : actions[0] || 'traced';
    addCandidate({
      label: `POST theo mã game · ${tracedAction}`,
      action: tracedAction,
      url: endpoint,
      contentType,
      body: task.bodyTemplate.trim(),
      isExactTraced: true,
    });
  }

  // 1B) Nếu endpoint là reward.php (Ads 1-5: 15, 16, 17, 19, 20), ưu tiên đúng payload chuẩn reward.php
  if (/reward\.php/i.test(endpoint) && isNumeric) {
    addCandidate({
      label: `POST reward.php · taskId=${taskId}`,
      action: 'reward',
      url: endpoint,
      contentType: 'form',
      body: `initData={{initDataUrl}}&taskId=${encodeURIComponent(taskId)}`,
      isExactTraced: true,
    });
    return candidates;
  }

  // 2) Thử lần lượt các action ưu tiên
  for (const action of actions) {
    if (contentType === 'json') {
      addCandidate({
        label: `POST JSON · action=${action}`,
        action,
        url: endpoint,
        contentType: 'json',
        body: JSON.stringify({
          initData: '{{initData}}',
          action,
          taskId: slotNum ? Number(slotNum) : task.taskId,
          slot: slotNum ? Number(slotNum) : undefined,
          type: slotKind || undefined,
          url: taskUrl,
          watchTime: params.watchSeconds || 0,
        }),
      });
      continue;
    }

    if (slotMatch && slotNum && slotKind) {
      const actionHasDigit = /\d/.test(action);
      if (action === 'do_task') {
        // Thử cả taskId dạng số slot và dạng chuỗi (ads_1 / ads1 / video_1 / bonus_3 / ads_3)
        const compactId = `${slotKind}${slotNum}`;
        addCandidate({
          label: `POST form · action=do_task (taskId=${taskId})`,
          action,
          url: endpoint,
          contentType: 'form',
          body: buildFormBody(action, taskId, taskUrl),
        });
        addCandidate({
          label: `POST form · action=do_task (taskId=${compactId})`,
          action,
          url: endpoint,
          contentType: 'form',
          body: buildFormBody(action, compactId, taskUrl),
        });
        if (slotKind === 'bonus') {
          addCandidate({
            label: `POST form · action=do_task (taskId=ads_${slotNum})`,
            action,
            url: endpoint,
            contentType: 'form',
            body: buildFormBody(action, `ads_${slotNum}`, taskUrl),
          });
        }
        addCandidate({
          label: `POST form · action=do_task (taskId=${slotNum}, type=${slotKind})`,
          action,
          url: endpoint,
          contentType: 'form',
          body: buildFormBody(action, slotNum, taskUrl, `&type=${slotKind}&slot=${slotNum}`),
        });
      } else if (action.toLowerCase() === 'claim_ads3_ach') {
        addCandidate({
          label: `POST form · action=claim_ads3_ach`,
          action,
          url: endpoint,
          contentType: 'form',
          body: buildFormBody(action, '0', taskUrl, '', '0'),
        });
      } else if (actionHasDigit) {
        // Action đã chứa sẵn số slot (vd: watch_ads_1, watch_video_2, bonus_ads_3)
        addCandidate({
          label: `POST form · action=${action}`,
          action,
          url: endpoint,
          contentType: 'form',
          body: buildFormBody(action, slotNum, taskUrl, '', slotNum),
        });
      } else {
        // Action chung (vd: watch_ad, watch_ads, watch_video, do_bonus, claim_bonus) → truyền kèm slot
        const extra = `&type=${slotKind}&slot=${slotNum}&ad_id=${slotNum}&video_id=${slotNum}&bonus_id=${slotNum}${
          adBlockId ? `&adBlockId=${encodeURIComponent(adBlockId)}` : ''
        }`;
        addCandidate({
          label: `POST form · action=${action} (slot=${slotNum})`,
          action,
          url: endpoint,
          contentType: 'form',
          body: buildFormBody(action, slotNum, taskUrl, extra, slotNum),
        });
      }
    } else if (!isNumeric) {
      // taskId là tên action độc lập (vd: claim_ads3_ach)
      addCandidate({
        label: `POST form · action=${action}`,
        action,
        url: endpoint,
        contentType: 'form',
        body: buildFormBody(action, '0', taskUrl),
      });
    } else {
      addCandidate({
        label: `POST form · action=${action}`,
        action,
        url: endpoint,
        contentType: 'form',
        body: buildFormBody(action, taskId, taskUrl),
      });
    }
  }

  // 3) Biến thể có thêm chứng cứ "đã xem" — một số game kiểm tra các trường này
  if (contentType === 'form') {
    const primaryAction = actions[0] || 'do_task';
    const effectiveTaskId = slotNum || (isNumeric ? taskId : '0');
    const extraFields = [
      `&adBlockId=${encodeURIComponent(adBlockId || '')}&watchTime=${params.watchSeconds || 15}&watch=1`,
      `&duration=${params.watchSeconds || 15}&verified=1`,
    ];
    for (const extra of extraFields) {
      addCandidate({
        label: `POST form · ${primaryAction} + chứng cứ xem (${extra.slice(1, 22)}…)`,
        action: primaryAction,
        url: endpoint,
        contentType: 'form',
        body: buildFormBody(primaryAction, effectiveTaskId, taskUrl, extra),
      });
    }
  }

  return candidates;
}

function unwrapJson(root: unknown): Record<string, unknown> {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return {};
  const rec = root as Record<string, unknown>;
  for (const key of ['data', 'result', 'payload']) {
    const inner = rec[key];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>;
    }
  }
  return rec;
}

interface ProgressMetrics {
  balance: number | null;
  todayTasks: number | null;
  spins: number | null;
  counters: Record<string, number>;
}

function readProgressMetrics(root: unknown): ProgressMetrics | null {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  const data = unwrapJson(root);
  if (Object.keys(data).length === 0) return null;

  let balance: number | null = null;
  for (const k of ['balance', 'venom', 'total_venom', 'coins', 'points', 'score']) {
    const n = toFiniteNumber(data[k]);
    if (n !== null) {
      balance = n;
      break;
    }
  }

  let todayTasks: number | null = null;
  for (const k of ['today_tasks_count', 'completed_tasks_count']) {
    const n = toFiniteNumber(data[k]);
    if (n !== null) {
      todayTasks = n;
      break;
    }
  }

  const spins = toFiniteNumber(data.available_spins);

  const counters: Record<string, number> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!/(ads?|video|vid|watch|task|reward|count|done|claim|bonus|points|daily)/i.test(k)) continue;
    const n = toFiniteNumber(v);
    if (n !== null) {
      counters[k] = n;
    } else if (v === true) {
      counters[k] = 1;
    }
  }

  return { balance, todayTasks, spins, counters };
}

function hasMetricIncrease(
  before: ProgressMetrics | null,
  after: ProgressMetrics | null,
): boolean {
  if (!before || !after) return false;
  if (before.balance !== null && after.balance !== null && after.balance > before.balance) {
    return true;
  }
  if (
    before.todayTasks !== null &&
    after.todayTasks !== null &&
    after.todayTasks > before.todayTasks
  ) {
    return true;
  }
  if (before.spins !== null && after.spins !== null && after.spins > before.spins) {
    return true;
  }
  for (const [k, afterVal] of Object.entries(after.counters)) {
    const beforeVal = before.counters[k] ?? 0;
    if (afterVal > beforeVal) return true;
  }
  return false;
}

function readProfile(root: unknown): Record<string, string | number> {
  const data = unwrapJson(root);
  const profile: Record<string, string | number> = {};
  const mappings: [string[], string][] = [
    [['balance', 'venom', 'total_venom', 'coins', 'points', 'score'], 'Số dư Mật Rắn'],
    [['today_tasks_count', 'completed_tasks_count'], 'Nhiệm vụ hôm nay'],
    [['available_spins'], 'Lượt quay Jackpot'],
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

async function peekAdLink(url: string, pageOrigin: string): Promise<void> {
  try {
    await safeFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        Referer: `${pageOrigin}/`,
      },
      timeoutMs: 8000,
      maxBytes: 64 * 1024,
    });
  } catch {
    // Không chặn luồng chính nếu link quảng cáo không mở được
  }
}

/**
 * Chạy một nhiệm vụ video/ads:
 *  - Chụp trạng thái trước (`beforeSync`) để đối chiếu số dư / bộ đếm / cờ done
 *  - Mở link (tuỳ chọn) → chờ → thử lần lượt các biến thể request
 *  - KHÔNG dừng nhầm khi PHP trả JSON sync mặc định không có thông điệp & không tăng số dư
 *  - Xác minh lại bằng `action=sync` sau khi chạy
 */
export async function runVideoTask(params: RunVideoTaskParams): Promise<VideoTaskRunResult> {
  const attemptsLog: VideoAttemptLog[] = [];
  let waitedMs = 0;

  if (!params.task.endpointUrl && !params.syncUrl) {
    return {
      taskId: params.task.taskId,
      title: params.task.title,
      success: false,
      verified: false,
      skipped: true,
      message:
        'Chưa xác định được endpoint nhận thưởng — hãy quét lại game ở Bước 3 rồi chạy lại.',
      attempts: [],
      waitedMs: 0,
    };
  }

  if (
    params.task.taskId === null ||
    params.task.taskId === undefined ||
    String(params.task.taskId).trim() === ''
  ) {
    return {
      taskId: null,
      title: params.task.title,
      success: false,
      verified: false,
      skipped: true,
      message: 'Thiếu taskId — không thể chạy nhiệm vụ này.',
      attempts: [],
      waitedMs: 0,
    };
  }

  // Chụp trạng thái trước để phát hiện thưởng tăng thật sự & tránh dừng nhầm khi PHP bỏ qua action lạ
  let beforeMetrics: ProgressMetrics | null = null;
  let profile: Record<string, string | number> | undefined;
  const hasSyncConfig = Boolean(params.syncUrl && params.syncBody);

  if (hasSyncConfig) {
    try {
      const preSync = await params.execute({
        url: params.syncUrl!,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: 'form',
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body: params.syncBody!,
      });
      if (preSync.isJson && preSync.json) {
        profile = readProfile(preSync.json);
        beforeMetrics = readProgressMetrics(preSync.json);
        const alreadyDoneSync = readDoneFlag(unwrapJson(preSync.json), params.task.taskId);
        if (alreadyDoneSync) {
          return {
            taskId: params.task.taskId,
            title: params.task.title,
            success: true,
            verified: true,
            skipped: false,
            message: 'Nhiệm vụ này đã hoàn thành hôm nay (xác nhận từ đồng bộ game).',
            attempts: [],
            waitedMs: 0,
            profile,
            doneFlag: true,
          };
        }
      }
    } catch {
      // Không có baseline vẫn tiếp tục chạy bình thường
    }
  }

  if (params.openAdLink && params.task.taskUrl) {
    await peekAdLink(params.task.taskUrl, params.pageOrigin);
    attemptsLog.push({
      label: 'Mở link quảng cáo',
      action: 'open_link',
      url: params.task.taskUrl,
      status: 0,
      httpOk: true,
      appOk: true,
      message: 'Đã gửi yêu cầu mở link quảng cáo.',
      preview: params.task.taskUrl.slice(0, 160),
      durationMs: 0,
    });
  }

  const watchMs = Math.max(0, Math.floor((params.watchSeconds || 0) * 1000));
  if (watchMs > 0) {
    await sleep(watchMs);
    waitedMs += watchMs;
  }

  // Xử lý đặc biệt: Bonus Ads 3-4-5 hai bước trên reward.php (step=start -> đợi 1.4s -> step=claim)
  // Chỉ kích hoạt đúng cho nhiệm vụ Bonus 2 bước thật trên reward.php (tuyệt đối không bắn nhầm sang các task Video trên save_score.php)
  const taskIdStr = String(params.task.taskId).trim();
  const taskIsRewardEndpoint = /reward\.php/i.test(params.task.endpointUrl || '');
  const isTwoStepBonus =
    Boolean(params.task.bodyTemplate && /step=start/i.test(params.task.bodyTemplate)) ||
    (taskIsRewardEndpoint && params.task.actions?.[0] === 'bonus_step') ||
    (taskIsRewardEndpoint && taskIdStr === '21');

  if (isTwoStepBonus) {
    const rewardEndpoint =
      params.task.endpointUrl && /reward\.php/i.test(params.task.endpointUrl)
        ? params.task.endpointUrl
        : `${params.pageOrigin}/reward.php`;
    const r1 = await params.execute({
      url: rewardEndpoint,
      method: 'POST',
      pageOrigin: params.pageOrigin,
      initData: params.initData,
      authMode: params.authMode,
      contentType: 'form',
      jwtToken: params.jwtToken,
      cookieHeader: params.cookieHeader,
      body: `initData={{initDataUrl}}&taskId=${encodeURIComponent(taskIdStr)}&step=start`,
    });
    attemptsLog.push({
      label: `POST reward.php · taskId=${taskIdStr} (step=start)`,
      action: 'bonus_start',
      url: rewardEndpoint,
      status: r1.status,
      httpOk: r1.ok,
      appOk: r1.appOk,
      message: r1.appMessage,
      preview: r1.appMessage || r1.textPreview.slice(0, 180),
      durationMs: r1.durationMs,
    });
    if (!r1.ok || !r1.appOk) {
      return {
        taskId: params.task.taskId,
        title: params.task.title,
        success: false,
        verified: false,
        skipped: false,
        message: r1.appMessage || r1.error || `Bước start Bonus thất bại (HTTP ${r1.status || 'ERR'}).`,
        attempts: attemptsLog,
        waitedMs,
        profile,
      };
    }

    // Game yêu cầu đợi >= 1.15 giây giữa step=start và step=claim
    await sleep(1450);
    waitedMs += 1450;

    const r2 = await params.execute({
      url: rewardEndpoint,
      method: 'POST',
      pageOrigin: params.pageOrigin,
      initData: params.initData,
      authMode: params.authMode,
      contentType: 'form',
      jwtToken: params.jwtToken,
      cookieHeader: params.cookieHeader,
      body: `initData={{initDataUrl}}&taskId=${encodeURIComponent(taskIdStr)}&step=claim`,
    });
    attemptsLog.push({
      label: `POST reward.php · taskId=${taskIdStr} (step=claim)`,
      action: 'bonus_claim',
      url: rewardEndpoint,
      status: r2.status,
      httpOk: r2.ok,
      appOk: r2.appOk,
      message: r2.appMessage,
      preview: r2.appMessage || r2.textPreview.slice(0, 180),
      durationMs: r2.durationMs,
    });
    if (r2.isJson && r2.json) {
      profile = readProfile(r2.json);
    }
    const ok2 = r2.ok && r2.appOk;
    return {
      taskId: params.task.taskId,
      title: params.task.title,
      success: ok2,
      verified: ok2,
      skipped: false,
      message:
        r2.appMessage ||
        (ok2
          ? 'Đã hoàn thành Bonus Ads 3-4-5 (start → claim) và mở khóa cụm Ads 3/4/5.'
          : r2.error || `Bước claim Bonus thất bại (HTTP ${r2.status || 'ERR'}).`),
      attempts: attemptsLog,
      waitedMs,
      profile,
      doneFlag: ok2,
    };
  }

  const maxAttempts = Math.min(14, Math.max(1, params.maxAttempts || 10));
  const candidates = buildAttempts(params).slice(0, maxAttempts);
  let best: VideoAttemptLog | null = null;
  let softBest: VideoAttemptLog | null = null;
  let confirmedByDelta = false;

  for (const candidate of candidates) {
    try {
      const res = await params.execute({
        url: candidate.url,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: candidate.contentType,
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body: candidate.body,
      });

      const preview =
        res.appMessage ||
        res.error ||
        (res.isJson
          ? JSON.stringify(res.json).slice(0, 200)
          : res.textPreview.slice(0, 200) || 'Server không trả nội dung.');

      const log: VideoAttemptLog = {
        label: candidate.label,
        action: candidate.action,
        url: candidate.url,
        status: res.status,
        httpOk: res.ok,
        appOk: res.appOk,
        message: res.appMessage,
        preview,
        durationMs: res.durationMs,
      };
      attemptsLog.push(log);

      const message = (res.appMessage || '').trim();
      const alreadyDone = ALREADY_DONE_RE.test(message);
      const failedByMessage = message ? FAIL_MESSAGE_RE.test(message) : false;
      const textLooksOk = /(success|th[àa]nh c[ôo]ng|\bok\b)/i.test(res.textPreview || '');
      const bareOk =
        res.ok && res.appOk && (res.isJson || textLooksOk) && (!failedByMessage || alreadyDone);

      const respData = res.isJson ? unwrapJson(res.json) : {};
      const respDone = res.isJson ? readDoneFlag(respData, params.task.taskId) : false;
      const respMetrics = res.isJson ? readProgressMetrics(res.json) : null;
      const metricIncreased = hasMetricIncrease(beforeMetrics, respMetrics);
      const hasExplicitPositiveMsg = Boolean(message) && !failedByMessage;

      // Chỉ coi là "trúng thật" khi có thông điệp xác nhận, cờ done bật, hoặc số dư/bộ đếm tăng
      // Tránh dừng sớm ở lần thử #1 khi PHP trả về JSON sync mặc định cho mọi action lạ!
      const confirmedHit =
        bareOk &&
        (alreadyDone ||
          respDone ||
          metricIncreased ||
          hasExplicitPositiveMsg ||
          (Boolean(candidate.isExactTraced) && !beforeMetrics));

      if (confirmedHit) {
        best = log;
        if (respDone || metricIncreased) confirmedByDelta = true;
        break;
      }

      if (bareOk) {
        if (!softBest) softBest = log;
        // Giữ lại softBest nhưng tiếp tục thử các action còn lại để tìm action thật sự cộng thưởng
        continue;
      }

      // Nếu là Ads 3/4/5 (taskId 17, 19, 20) trên reward.php và server báo cần làm Bonus Ads 3-4-5 (task 21) → tự chạy Bonus 2 bước rồi gọi lại 1 lần!
      if (
        /reward\.php/i.test(candidate.url) &&
        (taskIdStr === '17' || taskIdStr === '19' || taskIdStr === '20') &&
        /bonus|task\s*21|m[ởo]\s*kh[oó]a/i.test(message || preview)
      ) {
        const b1 = await params.execute({
          url: candidate.url,
          method: 'POST',
          pageOrigin: params.pageOrigin,
          initData: params.initData,
          authMode: params.authMode,
          contentType: 'form',
          jwtToken: params.jwtToken,
          cookieHeader: params.cookieHeader,
          body: 'initData={{initDataUrl}}&taskId=21&step=start',
        });
        attemptsLog.push({
          label: 'Tự mở khóa Bonus Ads 3-4-5 · taskId=21 (start)',
          action: 'bonus_start',
          url: candidate.url,
          status: b1.status,
          httpOk: b1.ok,
          appOk: b1.appOk,
          message: b1.appMessage,
          preview: b1.appMessage || b1.textPreview.slice(0, 160),
          durationMs: b1.durationMs,
        });
        if (b1.ok && b1.appOk) {
          await sleep(1450);
          waitedMs += 1450;
          const b2 = await params.execute({
            url: candidate.url,
            method: 'POST',
            pageOrigin: params.pageOrigin,
            initData: params.initData,
            authMode: params.authMode,
            contentType: 'form',
            jwtToken: params.jwtToken,
            cookieHeader: params.cookieHeader,
            body: 'initData={{initDataUrl}}&taskId=21&step=claim',
          });
          attemptsLog.push({
            label: 'Tự nhận Bonus Ads 3-4-5 · taskId=21 (claim)',
            action: 'bonus_claim',
            url: candidate.url,
            status: b2.status,
            httpOk: b2.ok,
            appOk: b2.appOk,
            message: b2.appMessage,
            preview: b2.appMessage || b2.textPreview.slice(0, 160),
            durationMs: b2.durationMs,
          });
          if (b2.ok && b2.appOk) {
            const retryRes = await params.execute({
              url: candidate.url,
              method: 'POST',
              pageOrigin: params.pageOrigin,
              initData: params.initData,
              authMode: params.authMode,
              contentType: candidate.contentType,
              jwtToken: params.jwtToken,
              cookieHeader: params.cookieHeader,
              body: candidate.body,
            });
            const retryLog: VideoAttemptLog = {
              label: `${candidate.label} (sau khi mở Bonus)`,
              action: candidate.action,
              url: candidate.url,
              status: retryRes.status,
              httpOk: retryRes.ok,
              appOk: retryRes.appOk,
              message: retryRes.appMessage,
              preview: retryRes.appMessage || retryRes.textPreview.slice(0, 180),
              durationMs: retryRes.durationMs,
            };
            attemptsLog.push(retryLog);
            if (retryRes.ok && retryRes.appOk) {
              if (retryRes.isJson && retryRes.json) profile = readProfile(retryRes.json);
              best = retryLog;
              confirmedByDelta = true;
              break;
            }
          }
        }
      }

      // Nếu đã gọi đúng payload lần dấu từ mã game và server trả thông báo nghiệp vụ rõ ràng
      // (đang hồi chiêu / đủ lượt / chưa đủ mốc...) thì dừng sớm thay vì spam thêm các action đoán
      if (
        candidate.isExactTraced &&
        res.ok &&
        res.isJson &&
        message &&
        /(?:ch[ờo]|đ[ợo]i|h[ồo]i\s*chi[êe]u|ph[úu]t|gi[âa]y|ti[ếe]ng|h[ếe]t\s*l[ưu][ợo]t|ch[ưu]a\s*đ[ủu]|2\/2|cooldown|limit|kh[ôo]ng\s*h[ợo]p\s*l[ệe])/i.test(
          message,
        )
      ) {
        break;
      }

      if (res.status === 404 || res.status === 405) {
        continue;
      }
    } catch (err) {
      attemptsLog.push({
        label: candidate.label,
        action: candidate.action,
        url: candidate.url,
        status: 0,
        httpOk: false,
        appOk: false,
        message: err instanceof Error ? err.message : 'Lỗi không xác định',
        preview: '',
        durationMs: 0,
      });
    }
  }

  // Xác minh bằng action=sync sau khi chạy
  let verified = confirmedByDelta;
  let doneFlag: boolean | undefined;

  if (hasSyncConfig) {
    try {
      const sync = await params.execute({
        url: params.syncUrl!,
        method: 'POST',
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        contentType: 'form',
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        body: params.syncBody!,
      });
      if (sync.isJson && sync.json) {
        profile = readProfile(sync.json);
        doneFlag = readDoneFlag(unwrapJson(sync.json), params.task.taskId);
        const afterMetrics = readProgressMetrics(sync.json);
        if (doneFlag || hasMetricIncrease(beforeMetrics, afterMetrics)) {
          verified = true;
        }
      }
    } catch {
      // Bỏ qua — không có sync vẫn trả kết quả lần gọi chính
    }
  }

  // Nếu không có sync baseline để đối chiếu, cho phép fallback về softBest;
  // nếu đã có sync baseline mà số dư & cờ không hề đổi, KHÔNG báo thành công giả!
  const acceptedSoft = !best && !verified && Boolean(softBest) && !beforeMetrics;
  const success = Boolean(best) || verified || acceptedSoft;
  const triedCount = attemptsLog.filter((a) => a.action !== 'open_link').length;

  let message: string;
  if (verified) {
    message = best?.message
      ? `${best.message} (đã xác minh cộng thưởng qua đồng bộ).`
      : 'Đã cộng thưởng — xác minh số dư/trạng thái tăng qua đồng bộ game.';
  } else if (best) {
    message =
      best.message ||
      'Server game trả về thành công. Nên bấm "Đồng bộ" để kiểm tra lại số dư.';
  } else if (acceptedSoft) {
    message =
      softBest?.message ||
      'Server game trả HTTP 200. Nên bấm "Đồng bộ" để kiểm tra lại số dư.';
  } else if (softBest && beforeMetrics) {
    message = `Đã thử ${triedCount} action nhưng server chỉ trả trạng thái sync mặc định (số dư và bộ đếm không đổi) — chưa khớp action thật của nhiệm vụ này.`;
  } else {
    const lastAttempt = attemptsLog.filter((a) => a.action !== 'open_link').slice(-1)[0];
    message =
      lastAttempt?.message ||
      lastAttempt?.preview ||
      'Chưa nhận được thưởng. Xem chi tiết từng lần thử bên dưới.';
  }

  return {
    taskId: params.task.taskId,
    title: params.task.title,
    success,
    verified,
    skipped: false,
    message,
    attempts: attemptsLog,
    waitedMs,
    profile,
    doneFlag,
  };
}

