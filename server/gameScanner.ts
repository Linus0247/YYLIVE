import { assertSafeUrl, safeFetch } from './ssrf.ts';
import {
  buildVideoTasks,
  looksLikeVideoTitle,
  readDoneFlag,
  type VideoTaskDef,
} from './videoTasks.ts';
import { probeTaskLists } from './taskProbe.ts';
import {
  collectFromJsonPayload,
  collectTaskCandidates,
  collectTaskIdsFromSync,
  extractTracedAdsVideoTasks,
  type TaskCandidate,
  type TracedActionTask,
} from './taskHints.ts';

export type AuthModeId =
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

export interface AuthStrategyInfo {
  id: AuthModeId;
  label: string;
  jwtToken?: string;
  cookieHeader?: string;
  jwtExchangeUrl?: string;
}

export interface DiscoveredEndpoint {
  id: string;
  label?: string;
  url: string;
  origin: string;
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  contentType?: 'json' | 'form';
  source: 'html-js' | 'common' | 'auth-exchange' | 'manual';
  category: 'task' | 'claim' | 'daily' | 'farm' | 'profile' | 'auth' | 'other';
  status: number | null;
  ok: boolean;
  isJson: boolean;
  durationMs: number | null;
  preview: string;
  sampleKeys: string[];
  itemCount: number | null;
  isTemplate: boolean;
  suggestedEnabled: boolean;
  bodyTemplate?: string;
}

export interface DiscoveredTaskItem {
  id: string;
  title: string;
  reward: string;
  status: string;
  completed: boolean;
  sourcePath: string;
  rawId?: string | number;
  taskUrl?: string;
  claimAction?: {
    url: string;
    method: 'POST';
    contentType: 'json' | 'form';
    bodyTemplate: string;
  };
}

export interface GameScanResult {
  pageUrl: string;
  pageOrigin: string;
  pageReadable: boolean;
  pageStatus: number;
  scriptsFound: number;
  scriptsFetched: number;
  discoveredOrigins: string[];
  activeOrigin: string;
  authMode: AuthStrategyInfo;
  gameProfile: Record<string, string | number>;
  endpoints: DiscoveredEndpoint[];
  tasksFound: DiscoveredTaskItem[];
  /** Nhiệm vụ video / quảng cáo tách riêng để chạy riêng */
  videoTasks: VideoTaskDef[];
  /** Mọi taskId nhặt được từ HTML/JS/trạng thái game (kể cả chưa rõ loại) */
  candidates: TaskCandidate[];
  /** Tên action đọc được trong mã game (dùng để dò danh sách nhiệm vụ) */
  actions: string[];
  adBlockIds: string[];
  scanLogs: string[];
  scannedAt: number;
}

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36';

// Exclude Telegram core, analytics, CDNs, and Ad SDK networks (Adsgram, Monetag, Libtl, etc.)
const IGNORED_DOMAINS = [
  'telegram.org',
  't.me',
  'adsgram.ai',
  'libtl.com',
  'monetag.com',
  'alwingulla.com',
  'richads.com',
  'onclicka.com',
  'tads.me',
  'adsterra.com',
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'googleapis.com',
  'gstatic.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'fontawesome.com',
  'w3.org',
  'schema.org',
  'cloudflareinsights.com',
  'sentry.io',
  'amplitude.com',
  'mixpanel.com',
  'posthog.com',
  'clarity.ms',
  'yandex.ru',
  'mc.yandex.ru',
  'facebook.com',
  'fbcdn.net',
  'twitter.com',
  'x.com',
  'github.com',
  'npmjs.org',
  'unpkg.com',
  'jsdelivr.net',
  'cdnjs.cloudflare.com',
  'reactjs.org',
  'vuejs.org',
  'mozilla.org',
  'apple.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
];

const COMMON_GET_PATHS = [
  '/api/me',
  '/api/user',
  '/api/user/me',
  '/api/user/profile',
  '/api/users/me',
  '/api/profile',
  '/api/tasks',
  '/api/task',
  '/api/quests',
  '/api/missions',
  '/api/daily',
  '/api/checkin',
  '/api/rewards',
  '/api/farm',
  '/api/game',
  '/api/game/state',
  '/api/state',
  '/api/config',
  '/api/v1/me',
  '/api/v1/user',
  '/api/v1/profile',
  '/api/v1/tasks',
  '/api/v1/quests',
  '/api/v1/daily',
  '/api/v1/state',
];

const COMMON_AUTH_PATHS = [
  '/api/auth/telegram',
  '/api/auth/login',
  '/api/auth',
  '/api/login',
  '/api/user/auth',
  '/api/users/auth',
  '/api/v1/auth/telegram',
  '/api/v1/auth/login',
  '/api/v1/auth',
  '/auth/telegram',
  '/auth/login',
];

const AUTH_LABELS: Record<AuthModeId, string> = {
  'form-init': 'POST Form (initData trong body x-www-form-urlencoded)',
  'jwt-bearer': 'JWT Bearer (tự đổi token từ initData)',
  cookie: 'Session Cookie (tự đăng nhập từ initData)',
  tma: 'Authorization: tma <initData>',
  'x-tg-init-data': 'X-Telegram-Init-Data',
  'x-init-data': 'X-Init-Data',
  'init-data-hdr': 'init-data / X-Tg-Data',
  'bearer-init': 'Authorization: Bearer <initData>',
  'raw-auth': 'Authorization: <initData>',
  'query-init': '?initData=<initData>',
  none: 'Không cần header xác thực',
};

function isIgnoredHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return IGNORED_DOMAINS.some((d) => lower === d || lower.endsWith(`.${d}`));
}

function isProbablyJsonResponse(contentType: string, text: string): { isJson: boolean; parsed: unknown } {
  const trimmed = text.trim();
  if (!trimmed) return { isJson: false, parsed: null };
  if (
    contentType.toLowerCase().includes('text/html') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html')
  ) {
    return { isJson: false, parsed: null };
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { isJson: true, parsed: JSON.parse(trimmed) };
    } catch {
      return { isJson: false, parsed: null };
    }
  }
  return { isJson: false, parsed: null };
}

function classifyPath(pathStr: string): DiscoveredEndpoint['category'] {
  const p = pathStr.toLowerCase();
  if (/auth|login|token|session|signin|verify-init/.test(p)) return 'auth';
  if (/claim|collect|harvest|redeem|complete|finish|verify-task|check-task|reward/.test(p)) return 'claim';
  if (/daily|checkin|check-in|streak|spin|wheel|bonus/.test(p)) return 'daily';
  if (/task|quest|mission|bounty|social|sub|join/.test(p)) return 'task';
  if (/farm|snake|tap|click|play|mine|energy|boost|upgrade|game|save_score/.test(p)) return 'farm';
  if (/me$|user|profile|balance|wallet|account|state|status|sync|bxh/.test(p)) return 'profile';
  return 'other';
}

function buildCookieHeaderFromSetCookies(setCookies: string[]): string {
  const pairs: string[] = [];
  for (const raw of setCookies) {
    const firstPart = raw.split(';')[0]?.trim();
    if (firstPart && firstPart.includes('=')) {
      pairs.push(firstPart);
    }
  }
  return pairs.join('; ');
}

function buildAuthHeaders(
  mode: AuthModeId,
  initData: string,
  pageOrigin: string,
  jwtToken?: string,
  cookieHeader?: string,
): { headers: Record<string, string>; appendQuery?: string } {
  const headers: Record<string, string> = {
    'User-Agent': MOBILE_UA,
    Accept: 'application/json, text/plain, */*',
    Origin: pageOrigin,
    Referer: `${pageOrigin}/`,
  };

  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }

  if (mode === 'form-init') {
    // initData is transmitted inside application/x-www-form-urlencoded body
    return { headers };
  } else if (mode === 'jwt-bearer' && jwtToken) {
    headers.Authorization = `Bearer ${jwtToken}`;
  } else if (mode === 'cookie' && cookieHeader) {
    headers.Cookie = cookieHeader;
    if (initData) {
      headers['X-Telegram-Init-Data'] = initData;
    }
  } else if (mode === 'tma' && initData) {
    headers.Authorization = `tma ${initData}`;
  } else if (mode === 'x-tg-init-data' && initData) {
    headers['X-Telegram-Init-Data'] = initData;
  } else if (mode === 'x-init-data' && initData) {
    headers['X-Init-Data'] = initData;
  } else if (mode === 'init-data-hdr' && initData) {
    headers['init-data'] = initData;
    headers['X-Tg-Data'] = initData;
  } else if (mode === 'bearer-init' && initData) {
    headers.Authorization = `Bearer ${initData}`;
  } else if (mode === 'raw-auth' && initData) {
    headers.Authorization = initData;
  } else if (mode === 'query-init' && initData) {
    return { headers, appendQuery: `initData=${encodeURIComponent(initData)}` };
  }

  return { headers };
}

function attachQueryParam(urlStr: string, queryPart?: string): string {
  if (!queryPart) return urlStr;
  return urlStr.includes('?') ? `${urlStr}&${queryPart}` : `${urlStr}?${queryPart}`;
}

function extractJwtFromObject(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const record = obj as Record<string, unknown>;
  const tokenKeys = ['access_token', 'accessToken', 'token', 'jwt', 'authToken', 'bearer', 'sessionToken'];
  for (const key of tokenKeys) {
    const val = record[key];
    if (typeof val === 'string' && val.length >= 16 && val.length <= 4096) {
      return val;
    }
  }
  for (const nestedKey of ['data', 'result', 'payload', 'auth', 'session']) {
    if (record[nestedKey] && typeof record[nestedKey] === 'object') {
      const nested = extractJwtFromObject(record[nestedKey]);
      if (nested) return nested;
    }
  }
  return null;
}

function extractScriptUrls(html: string, pageUrl: string): string[] {
  const urls = new Set<string>();
  const scriptTagRegex = /<script[^>]+src=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptTagRegex.exec(html)) !== null) {
    const raw = match[1];
    try {
      const resolved = new URL(raw, pageUrl);
      if (resolved.protocol === 'https:' && !isIgnoredHost(resolved.hostname)) {
        urls.add(resolved.toString());
      }
    } catch {
      // Ignore invalid URL
    }
  }

  const preloadRegex = /<link[^>]+href=["']([^"']+\.(?:m?js)(?:\?[^"']*)?)["']/gi;
  while ((match = preloadRegex.exec(html)) !== null) {
    const raw = match[1];
    try {
      const resolved = new URL(raw, pageUrl);
      if (resolved.protocol === 'https:' && !isIgnoredHost(resolved.hostname)) {
        urls.add(resolved.toString());
      }
    } catch {
      // Ignore invalid URL
    }
  }
  return Array.from(urls);
}

interface PhpEndpointHint {
  path: string;
  method: 'GET' | 'POST';
  isFormEncoded: boolean;
}

interface ExtractedCodeHints {
  origins: Set<string>;
  explicitApiOrigins: Set<string>;
  basePrefixes: Set<string>;
  paths: Map<string, { methods: Set<'GET' | 'POST'>; isTemplate: boolean }>;
  phpEndpoints: Map<string, PhpEndpointHint>;
  syncPhpPath: string | null;
  syncActions: Set<string>;
  hasSpinJackpot: boolean;
  dailyTaskUrls: Map<number, string>;
  dailyTaskTitles: Map<number, string>;
  extraChunkUrls: Set<string>;
  /** Tất cả tên action gọi kiểu syncServer('...') / action=... trong mã game */
  allActions: Set<string>;
  /** Mọi taskId nhặt được từ HTML/JS (nhận diện mù cấu trúc) */
  taskCandidates: Map<string, TaskCandidate>;
  /** Các nút Xem Ads / Xem Video đã lần dấu trực tiếp từ onclick → hàm JS → syncServer/fetch */
  tracedTasks: Map<string, TracedActionTask>;
  /** Block ID của SDK quảng cáo (Adsgram…) nếu tìm thấy */
  adBlockIds: Set<string>;
  hasRewardedAds: boolean;
}

function addPathHint(
  hints: ExtractedCodeHints,
  path: string,
  method: 'GET' | 'POST',
  isTemplate: boolean,
): void {
  const normalized = path.replace(/\/+$/, '') || '/';
  if (normalized === '/' || normalized.length > 120) return;
  const existing = hints.paths.get(normalized);
  if (existing) {
    existing.methods.add(method);
    if (isTemplate) existing.isTemplate = true;
  } else {
    hints.paths.set(normalized, {
      methods: new Set([method]),
      isTemplate,
    });
  }
}

function parseSourceForEndpoints(
  code: string,
  baseUrl: string,
  pageOrigin: string,
  hints: ExtractedCodeHints,
): void {
  // 0. Nhận diện nhiệm vụ mù cấu trúc (HTML của game hoặc bundle JS)
  collectTaskCandidates(code, baseUrl, hints.taskCandidates);

  // 0. Explicit baseURL / API_URL / VITE_API_URL assignments
  const baseAssignRegex =
    /(?:baseURL|API_URL|API_BASE|API_BASE_URL|BACKEND_URL|VITE_API_URL|NEXT_PUBLIC_API_URL)\s*[:=]\s*["'`]([^"'`\s]+)["'`]/gi;
  let m: RegExpExecArray | null;
  while ((m = baseAssignRegex.exec(code)) !== null) {
    const val = m[1].trim();
    if (val.startsWith('https://')) {
      try {
        const parsed = new URL(val);
        if (!isIgnoredHost(parsed.hostname)) {
          hints.origins.add(parsed.origin);
          hints.explicitApiOrigins.add(parsed.origin);
          const prefix = parsed.pathname.replace(/\/+$/, '');
          if (prefix && prefix !== '/' && prefix.length <= 40) {
            hints.basePrefixes.add(prefix);
          }
        }
      } catch {
        // Ignore
      }
    } else if (val.startsWith('/') && val.length <= 40 && !val.includes('.')) {
      hints.basePrefixes.add(val.replace(/\/+$/, ''));
    }
  }

  // 1. PHP endpoints (e.g., fetch('save_score.php', ...), 'api_bxh.php', '/api/tasks.php')
  const phpRegex = /["'`](\.?\/?[a-zA-Z0-9_\-/]+\.php(?:\?[a-zA-Z0-9_=&-]*)?)["'`]/g;
  while ((m = phpRegex.exec(code)) !== null) {
    const rawPhp = m[1];
    try {
      const resolved = new URL(rawPhp, baseUrl);
      if (resolved.origin !== pageOrigin) continue;
      const phpPath = resolved.pathname + resolved.search;
      const after = code.slice(m.index, Math.min(code.length, m.index + 320));
      const isPost = /method\s*:\s*["'`]POST["'`]/i.test(after);
      const isForm = /application\/x-www-form-urlencoded/i.test(after);
      const existing = hints.phpEndpoints.get(phpPath);
      hints.phpEndpoints.set(phpPath, {
        path: phpPath,
        method: isPost || existing?.method === 'POST' ? 'POST' : 'GET',
        isFormEncoded: isForm || Boolean(existing?.isFormEncoded),
      });
    } catch {
      // Ignore
    }
  }

  // 1B. Extract syncServer('action') patterns, its exact target .php file, & dailyTaskUrls map
  const syncFnMatch = code.match(/function\s+syncServer[\s\S]{0,900}?fetch\s*\(\s*["']([^"']+\.php)["']/i);
  if (syncFnMatch) {
    try {
      const resolved = new URL(syncFnMatch[1], baseUrl);
      if (resolved.origin === pageOrigin) {
        hints.syncPhpPath = resolved.pathname;
      }
    } catch {
      // Ignore
    }
  }

  const syncActionRegex = /syncServer\s*\(\s*["']([a-zA-Z0-9_-]+)["']/g;
  while ((m = syncActionRegex.exec(code)) !== null) {
    hints.syncActions.add(m[1]);
    hints.allActions.add(m[1].toLowerCase());
  }

  // 1C. Mọi tên action khác trong mã (fetch('...action=do_video_task'), FormData, JSON object…)
  const actionParamRegex = /action=([a-zA-Z0-9_-]{2,48})/g;
  while ((m = actionParamRegex.exec(code)) !== null) {
    hints.allActions.add(m[1].toLowerCase());
  }
  const actionObjOrFormRegex =
    /(?:["']action["']\s*[:=,]\s*|\baction\s*:\s*|append\s*\(\s*["']action["']\s*,\s*)["']([a-zA-Z0-9_-]{2,48})["']/gi;
  while ((m = actionObjOrFormRegex.exec(code)) !== null) {
    hints.allActions.add(m[1].toLowerCase());
  }

  // 1C-bis. Lần dấu nút HTML onclick (Xem Ads 1/2, Xem Video 1/2…) vào hàm JS để lấy đúng action & payload
  const traced = extractTracedAdsVideoTasks(code, hints.syncPhpPath);
  for (const t of traced) {
    const existing = hints.tracedTasks.get(t.key);
    if (!existing || (!existing.bodyTemplate && t.bodyTemplate)) {
      hints.tracedTasks.set(t.key, t);
    }
    if (t.action) hints.allActions.add(t.action.toLowerCase());
  }

  // 1D. SDK quảng cáo có thưởng: Adsgram blockId, Monetag zone, cờ video
  const adsgramInitRegex = /Adsgram\s*\.\s*init\s*\(\s*\{([\s\S]{0,300}?)\}/gi;
  while ((m = adsgramInitRegex.exec(code)) !== null) {
    const blockMatch = m[1].match(/block_?[Ii]d\s*:\s*["']?([A-Za-z0-9_-]{3,48})["']?/);
    if (blockMatch) hints.adBlockIds.add(blockMatch[1]);
    hints.hasRewardedAds = true;
  }
  const genericBlockIdRegex = /block_?[Ii]d\s*:\s*["'](\d{3,12})["']/g;
  while ((m = genericBlockIdRegex.exec(code)) !== null) {
    hints.adBlockIds.add(m[1]);
  }
  if (/adsgram|showRewarded|rewardedAd|rewarded_ad|watchAd|showAd\s*\(/i.test(code)) {
    hints.hasRewardedAds = true;
  }

  if (/action=spin_jackpot/.test(code)) {
    hints.hasSpinJackpot = true;
  }

  const dailyMapMatch = code.match(/dailyTaskUrls\s*=\s*\{([\s\S]{0,2000}?)\}/);
  if (dailyMapMatch) {
    const pairRegex = /(\d+)\s*:\s*["'](https?:\/\/[^"']+)["']/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRegex.exec(dailyMapMatch[1])) !== null) {
      const id = Number.parseInt(pm[1], 10);
      if (Number.isFinite(id)) {
        hints.dailyTaskUrls.set(id, pm[2]);
      }
    }
  }

  // Extract human-readable task titles linked to task-prog-<id>
  const taskTitleRegex = /<div\s+class=["']task-title["'][^>]*>([^<]+)<span\s+id=["']task-prog-(\d+)["']/gi;
  while ((m = taskTitleRegex.exec(code)) !== null) {
    const rawTitle = m[1].replace(/\(\s*$/, '').trim();
    const id = Number.parseInt(m[2], 10);
    if (rawTitle && Number.isFinite(id)) {
      hints.dailyTaskTitles.set(id, rawTitle);
    }
  }

  // 1E. Nhiệm vụ khai báo trực tiếp trong JS: { id: 8, title: 'Xem video…' }
  const inlineTitleFirst =
    /\{[^{}]{0,220}?(?:title|name|label)\s*:\s*["']([^"']{3,120})["'][^{}]{0,160}?(?:id|taskId|task_id)\s*:\s*(\d+)/g;
  while ((m = inlineTitleFirst.exec(code)) !== null) {
    const inlineTitle = m[1].trim();
    const inlineId = Number.parseInt(m[2], 10);
    if (Number.isFinite(inlineId) && looksLikeVideoTitle(inlineTitle) && !hints.dailyTaskTitles.has(inlineId)) {
      hints.dailyTaskTitles.set(inlineId, inlineTitle);
    }
  }

  const inlineIdFirst =
    /\{[^{}]{0,220}?(?:id|taskId|task_id)\s*:\s*(\d+)[^{}]{0,160}?(?:title|name|label)\s*:\s*["']([^"']{3,120})["']/g;
  while ((m = inlineIdFirst.exec(code)) !== null) {
    const inlineId = Number.parseInt(m[1], 10);
    const inlineTitle = m[2].trim();
    if (Number.isFinite(inlineId) && looksLikeVideoTitle(inlineTitle) && !hints.dailyTaskTitles.has(inlineId)) {
      hints.dailyTaskTitles.set(inlineId, inlineTitle);
    }
  }

  // 2. Absolute API URLs
  const absUrlRegex =
    /["'`](https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d+)?(?:\/[a-zA-Z0-9_\-./:?=&${}]*)?)["'`]/g;
  while ((m = absUrlRegex.exec(code)) !== null) {
    const candidate = m[1];
    if (
      /\.(png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf|css|mp3|wav|mp4|webm|lottie|json)(\?|$)/i.test(
        candidate,
      )
    ) {
      continue;
    }
    try {
      const cleanCandidate = candidate.replace(/\$\{[^}]+\}/g, '1');
      const parsed = new URL(cleanCandidate);
      if (isIgnoredHost(parsed.hostname)) continue;

      const contextStart = Math.max(0, m.index - 60);
      const context = code.slice(contextStart, m.index + candidate.length + 30);
      const looksLikeApi =
        /api|backend|server|gateway|service|graphql|baseURL|API_URL|ENDPOINT|fetch\(|axios/i.test(
          `${parsed.hostname}${parsed.pathname} ${context}`,
        );

      if (looksLikeApi) {
        hints.origins.add(parsed.origin);
        const cleanPathname = parsed.pathname.replace(/\/+$/, '');
        if (/^\/(?:api|v[1-3]|api\/v[1-3])$/i.test(cleanPathname)) {
          hints.basePrefixes.add(cleanPathname);
        } else if (cleanPathname && cleanPathname !== '/' && cleanPathname.length <= 120) {
          const explicitPost = /(?:\.post\s*\(|method\s*:\s*["'`]POST["'`])/i.test(context);
          const isTemplate = candidate.includes('${') || /\/:[a-zA-Z]/.test(cleanPathname);
          addPathHint(hints, cleanPathname, explicitPost ? 'POST' : 'GET', isTemplate);
        }
      }
    } catch {
      // Skip
    }
  }

  // 3. Relative REST API paths
  const relPathRegex =
    /["'`](\/(?:api|v[1-3]|graphql|auth|login|user|users|me|profile|task|tasks|quest|quests|mission|missions|daily|checkin|check-in|reward|rewards|claim|collect|spin|wheel|farm|snake|game|play|tap|click|shop|upgrade|boost|ref|referral|invite|leaderboard|wallet|balance|config|state|status|sync)(?:\/[a-zA-Z0-9_\-:.${}]*)*)["'`]/g;

  while ((m = relPathRegex.exec(code)) !== null) {
    const rawPath = m[1];
    if (rawPath.length > 110) continue;
    if (/\.(js|css|png|jpg|svg|webp|woff2?|ico|html|map)$/i.test(rawPath)) continue;

    const before = code.slice(Math.max(0, m.index - 35), m.index);
    const after = code.slice(m.index + rawPath.length, Math.min(code.length, m.index + rawPath.length + 45));
    const localContext = `${before} ${after}`;

    const explicitPost =
      /(?:\.post\s*\($|method\s*:\s*["'`]POST["'`])/i.test(before) ||
      /method\s*:\s*["'`]POST["'`]/i.test(localContext);
    const explicitGet =
      /(?:\.get\s*\($|method\s*:\s*["'`]GET["'`])/i.test(before) ||
      /method\s*:\s*["'`]GET["'`]/i.test(localContext);
    const pathLooksMutating =
      /(?:\/claim|\/collect|\/complete|\/submit|\/verify|\/checkin|\/check-in|\/spin|\/tap|\/buy|\/upgrade|\/auth|\/login)(?:\/|$)/i.test(
        rawPath,
      );

    const isTemplate = rawPath.includes('${') || /\/:[a-zA-Z]/.test(rawPath);
    if (explicitPost) {
      addPathHint(hints, rawPath, 'POST', isTemplate);
    } else if (explicitGet) {
      addPathHint(hints, rawPath, 'GET', isTemplate);
    } else if (pathLooksMutating) {
      addPathHint(hints, rawPath, 'POST', isTemplate);
    } else {
      addPathHint(hints, rawPath, 'GET', isTemplate);
    }
  }

  // 4. Dynamic Vite/Webpack/Next JS chunks referenced inside entry bundle
  const chunkRegex =
    /["'](\.?\/?(?:assets|chunks|static\/js|_next\/static\/chunks)\/[a-zA-Z0-9_.-]+\.m?js)["']/g;
  while ((m = chunkRegex.exec(code)) !== null) {
    try {
      const resolved = new URL(m[1], baseUrl);
      if (resolved.protocol === 'https:' && !isIgnoredHost(resolved.hostname)) {
        hints.extraChunkUrls.add(resolved.toString());
      }
    } catch {
      // Ignore
    }
  }
}

function summarizeJson(parsed: unknown): {
  preview: string;
  sampleKeys: string[];
  itemCount: number | null;
} {
  let sampleKeys: string[] = [];
  let itemCount: number | null = null;

  if (Array.isArray(parsed)) {
    itemCount = parsed.length;
    if (parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object') {
      sampleKeys = Object.keys(parsed[0] as Record<string, unknown>).slice(0, 8);
    }
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    sampleKeys = Object.keys(obj).slice(0, 8);
    for (const key of ['tasks', 'quests', 'missions', 'items', 'list', 'data', 'rewards']) {
      const val = obj[key];
      if (Array.isArray(val)) {
        itemCount = val.length;
        break;
      }
    }
  }

  const compact = JSON.stringify(parsed);
  const preview = compact.length > 260 ? `${compact.slice(0, 260)}…` : compact;
  return { preview, sampleKeys, itemCount };
}

function extractGameProfileFromJson(parsed: unknown): Record<string, string | number> {
  const profile: Record<string, string | number> = {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return profile;
  const root = parsed as Record<string, unknown>;
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  const mappings: [string[], string][] = [
    [['balance', 'venom', 'total_venom', 'coins', 'points', 'score'], 'Số dư Mật Rắn'],
    [['today_tasks_count', 'completed_tasks_count'], 'Nhiệm vụ hôm nay'],
    [['available_spins'], 'Lượt quay Jackpot'],
    [['checkin_streak', 'streak', 'checkin_day'], 'Chuỗi điểm danh'],
  ];

  for (const [keys, label] of mappings) {
    for (const k of keys) {
      const val = data[k];
      if (typeof val === 'number' || (typeof val === 'string' && val.trim() !== '')) {
        profile[label] = val;
        break;
      }
    }
  }
  return profile;
}

function extractTasksFromPhpSync(
  parsed: unknown,
  syncPath: string,
  origin: string,
  dailyTaskUrls: Map<number, string>,
  dailyTaskTitles: Map<number, string>,
): DiscoveredTaskItem[] {
  const tasks: DiscoveredTaskItem[] = [];
  const root =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  // 1. Daily channel/link tasks from dailyTaskUrls + task_<id>_done_today
  for (const [taskId, url] of dailyTaskUrls.entries()) {
    const doneVal = data[`task_${taskId}_done_today`];
    const completed = doneVal === 1 || doneVal === '1' || doneVal === true;
    const shortTarget = url.replace(/^https?:\/\/t\.me\//, '@');
    const customTitle = dailyTaskTitles.get(taskId);
    tasks.push({
      id: `php-daily:${taskId}`,
      title: customTitle ? `${customTitle} (${shortTarget})` : `Nhiệm vụ kênh #${taskId} (${shortTarget})`,
      reward: '+4,900~5,900 + 1 spin',
      status: completed ? 'Đã xong hôm nay' : 'Chưa làm hôm nay',
      completed,
      sourcePath: syncPath,
      rawId: taskId,
      taskUrl: url,
      claimAction: {
        url: `${origin}${syncPath}`,
        method: 'POST',
        contentType: 'form',
        bodyTemplate: `initData={{initDataUrl}}&startParam=&action=do_task&sellAmount=0&taskId=${taskId}&url=${encodeURIComponent(url)}&wallet=`,
      },
    });
  }

  // 2. Achievement milestones (30 / 100 / 300) if present in response
  const todayCount = Number(data.today_tasks_count ?? 0);
  for (const milestone of [30, 100, 300]) {
    const key = `achieve_${milestone}`;
    if (key in data) {
      const claimed = data[key] === 1 || data[key] === '1' || data[key] === true;
      const reached = todayCount >= milestone;
      tasks.push({
        id: `php-achieve:${milestone}`,
        title: `Mốc thành tích ${milestone} nhiệm vụ (${todayCount}/${milestone})`,
        reward: `Mốc ${milestone}`,
        status: claimed ? 'Đã nhận' : reached ? 'Đủ điều kiện nhận' : 'Chưa đạt mốc',
        completed: claimed,
        sourcePath: syncPath,
        rawId: milestone,
        claimAction: {
          url: `${origin}${syncPath}`,
          method: 'POST',
          contentType: 'form',
          bodyTemplate: `initData={{initDataUrl}}&startParam=&action=claim_achievement&sellAmount=${milestone}&taskId=0&url=&wallet=`,
        },
      });
    }
  }

  return tasks;
}

function extractTasksFromPayload(parsed: unknown, sourcePath: string): DiscoveredTaskItem[] {
  const candidates: unknown[] = [];

  if (Array.isArray(parsed)) {
    candidates.push(...parsed);
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['tasks', 'quests', 'missions', 'items', 'data', 'list', 'dailyTasks']) {
      const val = obj[key];
      if (Array.isArray(val)) {
        candidates.push(...val);
      } else if (val && typeof val === 'object') {
        const inner = val as Record<string, unknown>;
        for (const innerKey of ['tasks', 'quests', 'missions', 'items', 'list']) {
          if (Array.isArray(inner[innerKey])) {
            candidates.push(...(inner[innerKey] as unknown[]));
          }
        }
      }
    }
  }

  const out: DiscoveredTaskItem[] = [];
  for (let i = 0; i < candidates.length && out.length < 60; i++) {
    const item = candidates[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;

    const titleRaw =
      rec.title || rec.name || rec.label || rec.description || rec.task_name || rec.taskName;
    if (typeof titleRaw !== 'string' || !titleRaw.trim()) continue;

    const rawId =
      typeof rec.id === 'string' || typeof rec.id === 'number'
        ? rec.id
        : typeof rec._id === 'string'
          ? rec._id
          : typeof rec.task_id === 'string' || typeof rec.task_id === 'number'
            ? rec.task_id
            : undefined;

    const rewardRaw =
      rec.reward ?? rec.points ?? rec.coins ?? rec.amount ?? rec.bonus ?? rec.prize ?? '';
    const reward =
      typeof rewardRaw === 'number' || typeof rewardRaw === 'string' ? String(rewardRaw) : '';

    const completed = Boolean(
      rec.completed === true ||
        rec.is_completed === true ||
        rec.isCompleted === true ||
        rec.claimed === true ||
        rec.is_claimed === true ||
        rec.done === true ||
        String(rec.status || '').toLowerCase() === 'completed' ||
        String(rec.status || '').toLowerCase() === 'claimed' ||
        String(rec.status || '').toLowerCase() === 'done',
    );

    const status =
      typeof rec.status === 'string'
        ? rec.status
        : completed
          ? 'Đã xong'
          : 'Chưa hoàn thành';

    out.push({
      id: `${sourcePath}:${rawId ?? i}`,
      title: titleRaw.trim().slice(0, 140),
      reward,
      status,
      completed,
      sourcePath,
      rawId,
    });
  }

  return out;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;

  async function next(): Promise<void> {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current]);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

export interface UnlockedHtmlResult {
  html: string;
  finalUrl: string;
  status: number;
  ok: boolean;
  durationMs: number;
  cookieHeader: string;
  gateUnlocked: boolean;
  gatePostUrl?: string;
  gateFieldName?: string;
  csrfToken?: string;
  error?: string;
}

function mergeCookieStrings(a: string, b: string): string {
  const map = new Map<string, string>();
  for (const src of [a, b]) {
    if (!src) continue;
    for (const part of src.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractCsrfFromHtml(html: string): string | undefined {
  const metaM =
    /<meta[^>]+name=["'](?:csrf[-_]?token|xsrf[-_]?token)["'][^>]+content=["']([^"']{8,256})["']/i.exec(
      html,
    ) ||
    /<meta[^>]+content=["']([^"']{8,256})["'][^>]+name=["'](?:csrf[-_]?token|xsrf[-_]?token)["']/i.exec(
      html,
    );
  if (metaM?.[1]) return metaM[1].trim();
  const jsM =
    /(?:csrf[_-]?token|xsrf[_-]?token|api[_-]?token|session[_-]?token)\s*[:=]\s*["']([a-zA-Z0-9._-]{12,256})["']/i.exec(
      html,
    );
  return jsM?.[1]?.trim();
}

/**
 * Fetch Mini App HTML and automatically pass Telegram WebApp POST `init_data` gates
 * (e.g., pages that auto-submit a hidden `<form method="POST"><input name="init_data">` on load).
 */
export async function fetchUnlockedMiniAppHtml(
  pageUrl: string,
  initData: string,
  scanLogs?: string[],
): Promise<UnlockedHtmlResult> {
  const parsedPage = await assertSafeUrl(pageUrl);
  const pageOrigin = parsedPage.origin;

  const getRes = await safeFetch(parsedPage.toString(), {
    method: 'GET',
    headers: {
      'User-Agent': MOBILE_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    timeoutMs: 12000,
    maxBytes: 1.5 * 1024 * 1024,
  });

  let html = getRes.text || '';
  let finalUrl = getRes.finalUrl || parsedPage.toString();
  let status = getRes.status;
  let ok = getRes.ok;
  let durationMs = getRes.durationMs;
  let cookieHeader = buildCookieHeaderFromSetCookies(getRes.setCookies);
  let gateUnlocked = false;
  let gatePostUrl: string | undefined;
  let gateFieldName: string | undefined;

  const looksLikeInitDataPostGate =
    ok &&
    html.length > 0 &&
    html.length < 25_000 &&
    /Telegram\.WebApp/i.test(html) &&
    /initData/i.test(html) &&
    (/(?:createElement\s*\(\s*["']form["']\s*\)|<form\b)/i.test(html) ||
      /\.submit\s*\(\s*\)/i.test(html) ||
      /Please open this app from Telegram/i.test(html));

  if (looksLikeInitDataPostGate && initData) {
    // Detect exact hidden input field name (e.g. i.name="init_data" or name="initData")
    const fieldNameMatch =
      /\.name\s*=\s*["'](init_data|initData|tgWebAppData|telegram_init_data|auth_data|data)["']/i.exec(
        html,
      ) ||
      /<input[^>]+name=["'](init_data|initData|tgWebAppData|telegram_init_data|auth_data|data)["']/i.exec(
        html,
      );
    const fieldName = fieldNameMatch?.[1] || 'init_data';

    // Detect custom form action if it's a literal path/URL (otherwise location.href === finalUrl)
    let postTarget = finalUrl;
    const actionMatch =
      /\.action\s*=\s*["']([^"']+)["']/i.exec(html) ||
      /<form[^>]+action=["']([^"']+)["']/i.exec(html);
    if (actionMatch?.[1] && !/location\.href/i.test(actionMatch[1])) {
      try {
        postTarget = new URL(actionMatch[1], finalUrl).toString();
      } catch {
        postTarget = finalUrl;
      }
    }

    scanLogs?.push(
      `Phát hiện cổng xác thực Telegram POST (${fieldName}) — đang tự gửi initData để mở mã game thật…`,
    );

    const postHeaders: Record<string, string> = {
      'User-Agent': MOBILE_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Origin: pageOrigin,
      Referer: finalUrl,
    };
    if (cookieHeader) postHeaders.Cookie = cookieHeader;

    const postRes = await safeFetch(postTarget, {
      method: 'POST',
      headers: postHeaders,
      body: `${encodeURIComponent(fieldName)}=${encodeURIComponent(initData)}`,
      timeoutMs: 12000,
      maxBytes: 1.5 * 1024 * 1024,
      maxRedirects: 5,
    });

    const postCookies = buildCookieHeaderFromSetCookies(postRes.setCookies);
    cookieHeader = mergeCookieStrings(cookieHeader, postCookies);

    if (postRes.ok && postRes.text) {
      const verifyFailed = /Verification failed|Invalid init|Xác thực thất bại|Truy cập bị từ chối/i.test(
        postRes.text.slice(0, 3500),
      );
      if (!verifyFailed) {
        html = postRes.text;
        finalUrl = postRes.finalUrl || postTarget;
        status = postRes.status;
        ok = postRes.ok;
        durationMs += postRes.durationMs;
        gateUnlocked = true;
        gatePostUrl = postTarget;
        gateFieldName = fieldName;
        scanLogs?.push(
          `✓ Đã vượt cổng POST ${fieldName} thành công (${(html.length / 1024).toFixed(1)} KB HTML${cookieHeader ? ' + phiên Cookie' : ''}).`,
        );
      } else {
        scanLogs?.push(
          `× Cổng POST ${fieldName} báo xác thực thất bại (initData có thể đã cũ — hãy lấy phiên mới).`,
        );
      }
    }
  } else if (looksLikeInitDataPostGate && !initData) {
    scanLogs?.push(
      'Phát hiện cổng xác thực POST init_data nhưng thiếu chuỗi initData — cần lấy phiên qua Telegram hoặc dán initData.',
    );
  }

  return {
    html,
    finalUrl,
    status,
    ok,
    durationMs,
    cookieHeader,
    gateUnlocked,
    gatePostUrl,
    gateFieldName,
    csrfToken: extractCsrfFromHtml(html),
    error: getRes.error,
  };
}

export async function refreshGameAuth(params: {
  exchangeUrl: string;
  pageOrigin: string;
  initData: string;
}): Promise<{ jwtToken?: string; cookieHeader?: string }> {
  const { exchangeUrl, pageOrigin, initData } = params;
  await assertSafeUrl(exchangeUrl);

  const payloads = [
    JSON.stringify({ initData }),
    JSON.stringify({ init_data: initData }),
    JSON.stringify({ tgWebAppData: initData }),
  ];

  for (const payload of payloads) {
    const res = await safeFetch(exchangeUrl, {
      method: 'POST',
      headers: {
        'User-Agent': MOBILE_UA,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        Origin: pageOrigin,
        Referer: `${pageOrigin}/`,
        Authorization: `tma ${initData}`,
        'X-Telegram-Init-Data': initData,
      },
      body: payload,
      timeoutMs: 8000,
      maxBytes: 128 * 1024,
    });

    if (res.ok) {
      const { isJson, parsed } = isProbablyJsonResponse(res.contentType, res.text);
      const token = isJson ? extractJwtFromObject(parsed) : null;
      const cookieHeader = buildCookieHeaderFromSetCookies(res.setCookies);
      if (token || cookieHeader) {
        return {
          jwtToken: token || undefined,
          cookieHeader: cookieHeader || undefined,
        };
      }
    }
  }

  // Fallback: Form POST gate (e.g. init_data=<initData>) for cookie-based Mini Apps
  for (const fieldName of ['init_data', 'initData']) {
    const res = await safeFetch(exchangeUrl, {
      method: 'POST',
      headers: {
        'User-Agent': MOBILE_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/json,*/*',
        Origin: pageOrigin,
        Referer: `${pageOrigin}/`,
      },
      body: `${fieldName}=${encodeURIComponent(initData)}`,
      timeoutMs: 8000,
      maxBytes: 128 * 1024,
      maxRedirects: 5,
    });
    if (res.ok) {
      const cookieHeader = buildCookieHeaderFromSetCookies(res.setCookies);
      if (cookieHeader) {
        return { cookieHeader };
      }
    }
  }

  throw new Error('Không đổi được token/cookie mới từ đường dẫn đăng nhập của game.');
}

export interface UnlockedScanSources {
  html: string;
  finalUrl: string;
  scripts: Array<{ url: string; text: string }>;
  cookieHeader: string;
  gateUnlocked: boolean;
  csrfToken?: string;
}

export async function scanGameServerSide(params: {
  pageUrl: string;
  initData: string;
  extraApiOrigin?: string;
  onUnlockedSources?: (sources: UnlockedScanSources) => void;
}): Promise<GameScanResult> {
  const scanLogs: string[] = [];
  const parsedPage = await assertSafeUrl(params.pageUrl);
  const pageOrigin = parsedPage.origin;
  const initData = params.initData.trim();

  const hints: ExtractedCodeHints = {
    origins: new Set<string>([pageOrigin]),
    explicitApiOrigins: new Set<string>(),
    basePrefixes: new Set<string>(),
    paths: new Map(),
    phpEndpoints: new Map(),
    syncPhpPath: null,
    syncActions: new Set<string>(),
    hasSpinJackpot: false,
    dailyTaskUrls: new Map<number, string>(),
    dailyTaskTitles: new Map<number, string>(),
    extraChunkUrls: new Set<string>(),
    allActions: new Set<string>(),
    taskCandidates: new Map<string, TaskCandidate>(),
    tracedTasks: new Map<string, TracedActionTask>(),
    adBlockIds: new Set<string>(),
    hasRewardedAds: false,
  };

  if (params.extraApiOrigin?.trim()) {
    try {
      const extra = await assertSafeUrl(params.extraApiOrigin.trim());
      hints.origins.add(extra.origin);
      hints.explicitApiOrigins.add(extra.origin);
      const extraPrefix = extra.pathname.replace(/\/+$/, '');
      if (extraPrefix && extraPrefix !== '/') {
        hints.basePrefixes.add(extraPrefix);
      }
      scanLogs.push(`Thêm máy chủ API tùy chỉnh: ${extra.origin}${extraPrefix}`);
    } catch {
      scanLogs.push('Bỏ qua địa chỉ API tùy chỉnh vì không hợp lệ hoặc không dùng HTTPS công khai.');
    }
  }

  // Step 1: Fetch HTML page (and auto-unlock Telegram POST init_data gates if present)
  scanLogs.push(`Đang tải trang game qua máy chủ proxy: ${parsedPage.toString()}`);
  const unlockedHtml = await fetchUnlockedMiniAppHtml(parsedPage.toString(), initData, scanLogs);
  const gateCookieHeader = unlockedHtml.cookieHeader;
  const htmlRes = {
    ok: unlockedHtml.ok,
    status: unlockedHtml.status,
    text: unlockedHtml.html,
    finalUrl: unlockedHtml.finalUrl,
    durationMs: unlockedHtml.durationMs,
    error: unlockedHtml.error,
  };

  let scriptsFound = 0;
  let scriptsFetched = 0;
  const pageReadable = htmlRes.ok && htmlRes.text.length > 0;

  if (pageReadable) {
    scanLogs.push(
      `Đã đọc mã HTML (${htmlRes.status}, ${(htmlRes.text.length / 1024).toFixed(1)} KB, ${htmlRes.durationMs}ms).`,
    );
    parseSourceForEndpoints(
      htmlRes.text,
      htmlRes.finalUrl || parsedPage.toString(),
      pageOrigin,
      hints,
    );

    const scriptUrls = extractScriptUrls(htmlRes.text, htmlRes.finalUrl || parsedPage.toString());
    scriptsFound = scriptUrls.length;
    scanLogs.push(`Tìm thấy ${scriptsFound} tệp JavaScript chính từ trang game (đã lọc bỏ SDK quảng cáo).`);

    const scriptHeaders: Record<string, string> = {
      'User-Agent': MOBILE_UA,
      Referer: `${pageOrigin}/`,
    };
    if (gateCookieHeader) scriptHeaders.Cookie = gateCookieHeader;

    const fetchedScripts: Array<{ url: string; text: string }> = [];

    const primaryBatch = scriptUrls.slice(0, 10);
    await runWithConcurrency(primaryBatch, 4, async (scriptUrl) => {
      const res = await safeFetch(scriptUrl, {
        method: 'GET',
        headers: scriptHeaders,
        timeoutMs: 10000,
        maxBytes: 2.5 * 1024 * 1024,
      });
      if (res.ok && res.text) {
        scriptsFetched += 1;
        fetchedScripts.push({ url: scriptUrl, text: res.text });
        parseSourceForEndpoints(res.text, scriptUrl, pageOrigin, hints);
      }
    });

    const extraChunks = Array.from(hints.extraChunkUrls)
      .filter((u) => !primaryBatch.includes(u))
      .slice(0, 6);

    if (extraChunks.length > 0) {
      scriptsFound += extraChunks.length;
      await runWithConcurrency(extraChunks, 4, async (chunkUrl) => {
        const res = await safeFetch(chunkUrl, {
          method: 'GET',
          headers: scriptHeaders,
          timeoutMs: 10000,
          maxBytes: 2 * 1024 * 1024,
        });
        if (res.ok && res.text) {
          scriptsFetched += 1;
          fetchedScripts.push({ url: chunkUrl, text: res.text });
          parseSourceForEndpoints(res.text, chunkUrl, pageOrigin, hints);
        }
      });
    }

    params.onUnlockedSources?.({
      html: htmlRes.text,
      finalUrl: htmlRes.finalUrl || parsedPage.toString(),
      scripts: fetchedScripts,
      cookieHeader: gateCookieHeader,
      gateUnlocked: unlockedHtml.gateUnlocked,
      csrfToken: unlockedHtml.csrfToken,
    });

    if (hints.basePrefixes.size > 0) {
      const prefixes = Array.from(hints.basePrefixes).slice(0, 3);
      const originalPaths = Array.from(hints.paths.entries());
      for (const prefix of prefixes) {
        for (const [p, meta] of originalPaths) {
          if (!p.startsWith(prefix) && !p.startsWith('/api')) {
            const combined = `${prefix}${p.startsWith('/') ? p : `/${p}`}`;
            for (const method of meta.methods) {
              addPathHint(hints, combined, method, meta.isTemplate);
            }
          }
        }
      }
    }

    scanLogs.push(
      `Đã phân tích HTML + ${scriptsFetched}/${scriptsFound} tệp JS → tìm thấy ${hints.phpEndpoints.size} endpoint PHP, ${hints.paths.size} đường dẫn REST, ${hints.origins.size} máy chủ.`,
    );
  } else {
    scanLogs.push(
      `Không tải được HTML trang game (HTTP ${htmlRes.status}${htmlRes.error ? ` — ${htmlRes.error}` : ''}). Tiếp tục dò các đường dẫn API chuẩn.`,
    );
  }

  // Always prefer pageOrigin first, then explicitly configured API origins, then other non-ad origins
  const allOrigins = Array.from(hints.origins);
  const orderedOrigins = [
    pageOrigin,
    ...allOrigins.filter((o) => o !== pageOrigin && hints.explicitApiOrigins.has(o)),
    ...allOrigins.filter((o) => o !== pageOrigin && !hints.explicitApiOrigins.has(o)),
  ].slice(0, 4);

  let chosenAuth: AuthStrategyInfo = gateCookieHeader
    ? {
        id: 'cookie',
        label: 'Session Cookie (từ cổng POST init_data)',
        cookieHeader: gateCookieHeader,
        jwtExchangeUrl: unlockedHtml.gatePostUrl || parsedPage.toString(),
      }
    : {
        id: initData ? 'tma' : 'none',
        label: AUTH_LABELS[initData ? 'tma' : 'none'],
      };
  let activeOrigin = pageOrigin;
  let authDetected = false;
  let gameProfile: Record<string, string | number> = {};
  let syncData: Record<string, unknown> = {};
  const endpoints: DiscoveredEndpoint[] = [];
  const tasksMap = new Map<string, DiscoveredTaskItem>();

  // Step 2A: Check PHP Form-URL-Encoded Backend first if .php endpoints were discovered!
  if (hints.phpEndpoints.size > 0) {
    scanLogs.push(
      `Phát hiện backend PHP trực tiếp trên ${pageOrigin}: ${Array.from(hints.phpEndpoints.keys()).join(', ')}`,
    );

    for (const phpHint of hints.phpEndpoints.values()) {
      const targetUrl = `${pageOrigin}${phpHint.path}`;
      const isExactSyncFile =
        hints.syncPhpPath !== null
          ? phpHint.path === hints.syncPhpPath
          : /save_score|sync|game_api/i.test(phpHint.path);
      const isSyncStyle = phpHint.isFormEncoded && phpHint.method === 'POST' && isExactSyncFile;

      if (isSyncStyle) {
        let syncStatus: number | null = null;
        let syncOk = false;
        let syncIsJson = false;
        let syncDuration: number | null = null;
        let summary: { preview: string; sampleKeys: string[]; itemCount: number | null } = {
          preview: 'Cần initData để đồng bộ trạng thái tài khoản trong game.',
          sampleKeys: [],
          itemCount: null,
        };

        let syncParsedData: Record<string, unknown> = {};

        if (initData) {
          const syncBody = `initData=${encodeURIComponent(initData)}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet=`;
          const phpSyncHeaders: Record<string, string> = {
            'User-Agent': MOBILE_UA,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json, text/plain, */*',
            Origin: pageOrigin,
            Referer: `${pageOrigin}/`,
          };
          if (gateCookieHeader) phpSyncHeaders.Cookie = gateCookieHeader;
          const res = await safeFetch(targetUrl, {
            method: 'POST',
            headers: phpSyncHeaders,
            body: syncBody,
            timeoutMs: 10000,
            maxBytes: 256 * 1024,
          });

          const { isJson, parsed } = isProbablyJsonResponse(res.contentType, res.text);
          syncStatus = res.status || null;
          syncOk = res.ok && isJson;
          syncIsJson = isJson;
          syncDuration = res.durationMs;
          summary = isJson
            ? summarizeJson(parsed)
            : {
                preview: res.error || (res.status ? `HTTP ${res.status}` : 'Lỗi mạng'),
                sampleKeys: [],
                itemCount: null,
              };

          if (syncOk) {
            chosenAuth = {
              id: 'form-init',
              label: AUTH_LABELS['form-init'],
              cookieHeader: gateCookieHeader || undefined,
              jwtExchangeUrl: gateCookieHeader
                ? unlockedHtml.gatePostUrl || parsedPage.toString()
                : undefined,
            };
            activeOrigin = pageOrigin;
            authDetected = true;
            gameProfile = extractGameProfileFromJson(parsed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const root = parsed as Record<string, unknown>;
              syncParsedData =
                root.data && typeof root.data === 'object' && !Array.isArray(root.data)
                  ? (root.data as Record<string, unknown>)
                  : root;
              syncData = syncParsedData;
            }
            scanLogs.push(
              `✓ Đồng bộ PHP thành công tại POST ${phpHint.path} (action=sync → HTTP ${res.status} JSON, ${res.durationMs}ms).`,
            );

            const phpTasks = extractTasksFromPhpSync(
              parsed,
              phpHint.path,
              pageOrigin,
              hints.dailyTaskUrls,
              hints.dailyTaskTitles,
            );
            for (const t of phpTasks) {
              tasksMap.set(t.id, t);
            }
            for (const t of extractTasksFromPayload(parsed, phpHint.path)) {
              if (!tasksMap.has(t.id)) tasksMap.set(t.id, t);
            }
          } else {
            scanLogs.push(
              `Thử POST ${phpHint.path} (action=sync) → HTTP ${res.status || 'Lỗi'}${res.error ? ` (${res.error})` : ''}.`,
            );
          }
        } else {
          chosenAuth = { id: 'form-init', label: AUTH_LABELS['form-init'] };
          activeOrigin = pageOrigin;
          authDetected = true;
          const phpTasks = extractTasksFromPhpSync(
            {},
            phpHint.path,
            pageOrigin,
            hints.dailyTaskUrls,
            hints.dailyTaskTitles,
          );
          for (const t of phpTasks) {
            tasksMap.set(t.id, t);
          }
        }

        // Add sync endpoint
        endpoints.push({
          id: `POST:${targetUrl}#sync`,
          label: 'Đồng bộ số dư & trạng thái game (sync)',
          url: targetUrl,
          origin: pageOrigin,
          path: `${phpHint.path} [action=sync]`,
          method: 'POST',
          contentType: 'form',
          source: 'html-js',
          category: 'profile',
          status: syncStatus,
          ok: syncOk,
          isJson: syncIsJson,
          durationMs: syncDuration,
          preview: summary.preview,
          sampleKeys: summary.sampleKeys,
          itemCount: summary.itemCount,
          isTemplate: false,
          suggestedEnabled: syncOk,
          bodyTemplate: 'initData={{initDataUrl}}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet=',
        });

        // Add daily check-in action
        if (hints.syncActions.has('do_checkin')) {
          endpoints.push({
            id: `POST:${targetUrl}#do_checkin`,
            label: 'Điểm danh hàng ngày (do_checkin)',
            url: targetUrl,
            origin: pageOrigin,
            path: `${phpHint.path} [action=do_checkin]`,
            method: 'POST',
            contentType: 'form',
            source: 'html-js',
            category: 'daily',
            status: null,
            ok: false,
            isJson: false,
            durationMs: null,
            preview: 'Điểm danh hàng ngày — bấm "Thử gọi" hoặc chạy tự động.',
            sampleKeys: [],
            itemCount: null,
            isTemplate: false,
            suggestedEnabled: true,
            bodyTemplate:
              'initData={{initDataUrl}}&startParam=&action=do_checkin&sellAmount=0&taskId=0&url=&wallet=',
          });
        }

        // Add Jackpot spin action (auto-enabled when user has available spins)
        if (hints.hasSpinJackpot) {
          const spins = Number(syncParsedData.available_spins ?? 0);
          endpoints.push({
            id: `POST:${targetUrl}#spin_jackpot`,
            label: spins > 0 ? `Quay Jackpot (đang có ${spins} lượt)` : 'Quay Jackpot (spin_jackpot)',
            url: targetUrl,
            origin: pageOrigin,
            path: `${phpHint.path} [action=spin_jackpot]`,
            method: 'POST',
            contentType: 'form',
            source: 'html-js',
            category: 'daily',
            status: null,
            ok: false,
            isJson: false,
            durationMs: null,
            preview:
              spins > 0
                ? `Bạn đang có ${spins} lượt quay Jackpot khả dụng.`
                : 'Dùng lượt quay Jackpot tích lũy từ nhiệm vụ hàng ngày.',
            sampleKeys: [],
            itemCount: null,
            isTemplate: false,
            suggestedEnabled: spins > 0,
            bodyTemplate: 'initData={{initDataUrl}}&action=spin_jackpot',
          });
        }

        // Add achievement milestone claims (auto-enabled when reached & unclaimed)
        const todayCount = Number(syncParsedData.today_tasks_count ?? 0);
        if (hints.syncActions.has('claim_achievement')) {
          for (const milestone of [30, 100, 300]) {
            const alreadyClaimed =
              syncParsedData[`achieve_${milestone}`] === 1 ||
              syncParsedData[`achieve_${milestone}`] === '1';
            const eligible = todayCount >= milestone && !alreadyClaimed;
            endpoints.push({
              id: `POST:${targetUrl}#achieve_${milestone}`,
              label: `Nhận mốc thành tích ${milestone} nhiệm vụ (${todayCount}/${milestone})`,
              url: targetUrl,
              origin: pageOrigin,
              path: `${phpHint.path} [claim_achievement=${milestone}]`,
              method: 'POST',
              contentType: 'form',
              source: 'html-js',
              category: 'claim',
              status: null,
              ok: false,
              isJson: false,
              durationMs: null,
              preview: alreadyClaimed
                ? 'Đã nhận mốc này hôm nay.'
                : eligible
                  ? 'Đủ điều kiện nhận thưởng ngay!'
                  : `Cần hoàn thành đủ ${milestone} nhiệm vụ trong ngày.`,
              sampleKeys: [],
              itemCount: null,
              isTemplate: false,
              suggestedEnabled: eligible,
              bodyTemplate: `initData={{initDataUrl}}&startParam=&action=claim_achievement&sellAmount=${milestone}&taskId=0&url=&wallet=`,
            });
          }
        }

        if (hints.syncActions.has('claim_ads3_ach')) {
          const ads3Claimed = readDoneFlag(syncParsedData, 'claim_ads3_ach');
          endpoints.push({
            id: `POST:${targetUrl}#claim_ads3_ach`,
            label: 'Nhận thưởng Bonus Ads 3 (claim_ads3_ach)',
            url: targetUrl,
            origin: pageOrigin,
            path: `${phpHint.path} [action=claim_ads3_ach]`,
            method: 'POST',
            contentType: 'form',
            source: 'html-js',
            category: 'claim',
            status: null,
            ok: false,
            isJson: false,
            durationMs: null,
            preview: ads3Claimed
              ? 'Đã nhận thưởng Bonus Ads 3 hôm nay.'
              : 'Nhận thưởng Bonus Ads 3 / thành tích phụ.',
            sampleKeys: [],
            itemCount: null,
            isTemplate: false,
            suggestedEnabled: !ads3Claimed,
            bodyTemplate:
              'initData={{initDataUrl}}&startParam=&action=claim_ads3_ach&sellAmount=0&taskId=0&url=&wallet=',
          });
        }

        // Add each daily channel/group task action (auto-enabled for all uncompleted daily tasks!)
        for (const [taskId, taskUrl] of hints.dailyTaskUrls.entries()) {
          const shortTarget = taskUrl.replace(/^https?:\/\/t\.me\//, '@');
          const customTitle = hints.dailyTaskTitles.get(taskId);
          const doneVal = syncParsedData[`task_${taskId}_done_today`];
          const isDone = doneVal === 1 || doneVal === '1' || doneVal === true;
          endpoints.push({
            id: `POST:${targetUrl}#do_task_${taskId}`,
            label: customTitle
              ? `Nhiệm vụ #${taskId}: ${customTitle}`
              : `Nhiệm vụ kênh #${taskId} (${shortTarget})`,
            url: targetUrl,
            origin: pageOrigin,
            path: `${phpHint.path} [do_task #${taskId}]`,
            method: 'POST',
            contentType: 'form',
            source: 'html-js',
            category: 'task',
            status: null,
            ok: false,
            isJson: false,
            durationMs: null,
            preview: isDone
              ? `Đã hoàn thành hôm nay (${shortTarget}).`
              : `Chưa làm hôm nay — nhận thưởng kênh ${shortTarget} (cần đã tham gia kênh).`,
            sampleKeys: [],
            itemCount: null,
            isTemplate: false,
            suggestedEnabled: !isDone,
            bodyTemplate: `initData={{initDataUrl}}&startParam=&action=do_task&sellAmount=0&taskId=${taskId}&url=${encodeURIComponent(taskUrl)}&wallet=`,
          });
        }

        // Add traced Ads/Video tasks discovered directly from HTML onclick / JS handlers
        const addedEndpointIds = new Set(endpoints.map((ep) => ep.id));
        const seenTracedPair = new Set<string>();
        for (const traced of hints.tracedTasks.values()) {
          const tidStr = String(traced.taskId ?? '').trim();
          if (!tidStr || tidStr.includes('${') || tidStr.includes('}')) continue;
          const epUrl = traced.endpointPath
            ? `${pageOrigin}${traced.endpointPath.startsWith('/') ? traced.endpointPath : `/${traced.endpointPath}`}`
            : targetUrl;
          const pairKey = `${epUrl}|${tidStr}`;
          if (seenTracedPair.has(pairKey)) continue;
          seenTracedPair.add(pairKey);

          const epId = `POST:${epUrl}#traced_${traced.key}`;
          if (addedEndpointIds.has(epId)) continue;

          const isRewardClusterSlot =
            /reward\.php/i.test(epUrl) &&
            (traced.action === 'bonus_step' || ['17', '19', '20', '21'].includes(tidStr));

          const lastTs = Number(syncParsedData[`task_${tidStr}`] ?? 0);
          const onCooldown30m =
            !isRewardClusterSlot &&
            /^\d+$/.test(tidStr) &&
            Number.isFinite(lastTs) &&
            lastTs > 1_000_000_000 &&
            Date.now() / 1000 - lastTs < 1800;

          const isDone =
            onCooldown30m ||
            readDoneFlag(syncParsedData, traced.taskId) ||
            readDoneFlag(syncParsedData, traced.action);

          const minsLeft = onCooldown30m
            ? Math.max(1, Math.ceil((1800 - (Date.now() / 1000 - lastTs)) / 60))
            : 0;

          endpoints.push({
            id: epId,
            label: `${traced.title} (${traced.action})`,
            url: epUrl,
            origin: pageOrigin,
            path: `${traced.endpointPath || phpHint.path} [taskId=${tidStr}]`,
            method: 'POST',
            contentType: 'form',
            source: 'html-js',
            category: 'task',
            status: null,
            ok: false,
            isJson: false,
            durationMs: null,
            preview: isRewardClusterSlot
              ? 'Đã chạy tự động chuẩn 2 bước + hồi chiêu trong cụm Ads & Bonus 3-4-5.'
              : onCooldown30m
                ? `Đang hồi chiêu — còn khoảng ${minsLeft} phút.`
                : isDone
                  ? `Đã hoàn thành (${traced.evidence}).`
                  : `Phát hiện trực tiếp từ mã game (${traced.evidence}).`,
            sampleKeys: [],
            itemCount: null,
            isTemplate: false,
            suggestedEnabled: !isDone && !isRewardClusterSlot,
            bodyTemplate:
              traced.bodyTemplate ||
              `initData={{initDataUrl}}&startParam=&action=${encodeURIComponent(traced.action)}&sellAmount=0&taskId=${encodeURIComponent(tidStr)}&url=&wallet=`,
          });
          addedEndpointIds.add(epId);
        }
      } else if (phpHint.method === 'POST') {
        // Không bỏ sót các file PHP POST riêng biệt (vd: ads.php, video.php, watch.php…)
        const category = classifyPath(phpHint.path);
        const isAdsOrVideoPhp = /(ads?|video|watch|reward|bonus|task)/i.test(phpHint.path);
        endpoints.push({
          id: `POST:${targetUrl}`,
          label: isAdsOrVideoPhp ? `POST ${phpHint.path} (Ads/Video)` : undefined,
          url: targetUrl,
          origin: pageOrigin,
          path: phpHint.path,
          method: 'POST',
          contentType: phpHint.isFormEncoded ? 'form' : 'json',
          source: 'html-js',
          category: isAdsOrVideoPhp ? 'task' : category,
          status: null,
          ok: false,
          isJson: false,
          durationMs: null,
          preview: 'Endpoint PHP POST riêng phát hiện trong mã game — bấm "Thử gọi" để kiểm tra.',
          sampleKeys: [],
          itemCount: null,
          isTemplate: false,
          suggestedEnabled: false,
          bodyTemplate: phpHint.isFormEncoded
            ? 'initData={{initDataUrl}}&startParam=&action=sync&sellAmount=0&taskId=0&url=&wallet='
            : '{"initData": "{{initData}}"}',
        });
      } else if (phpHint.method === 'GET') {
        const phpGetHeaders: Record<string, string> = {
          'User-Agent': MOBILE_UA,
          Accept: 'application/json, text/plain, */*',
          Referer: `${pageOrigin}/`,
        };
        if (gateCookieHeader) phpGetHeaders.Cookie = gateCookieHeader;
        const res = await safeFetch(targetUrl, {
          method: 'GET',
          headers: phpGetHeaders,
          timeoutMs: 8000,
          maxBytes: 192 * 1024,
        });
        const { isJson, parsed } = isProbablyJsonResponse(res.contentType, res.text);
        const summary = isJson
          ? summarizeJson(parsed)
          : {
              preview: res.error || (res.status ? `HTTP ${res.status}` : 'Lỗi mạng'),
              sampleKeys: [],
              itemCount: null,
            };
        if (res.ok && isJson) {
          scanLogs.push(`✓ GET ${phpHint.path} → HTTP ${res.status} JSON (${res.durationMs}ms)`);
        }
        endpoints.push({
          id: `GET:${targetUrl}`,
          label: phpHint.path.includes('bxh') ? 'Bảng xếp hạng' : undefined,
          url: targetUrl,
          origin: pageOrigin,
          path: phpHint.path,
          method: 'GET',
          contentType: 'json',
          source: 'html-js',
          category: classifyPath(phpHint.path),
          status: res.status || null,
          ok: res.ok && isJson,
          isJson,
          durationMs: res.durationMs,
          preview: summary.preview,
          sampleKeys: summary.sampleKeys,
          itemCount: summary.itemCount,
          isTemplate: false,
          suggestedEnabled: false,
        });
      }
    }
  }

  // Step 2B: If NOT already matched as PHP form-init backend, detect JWT / Cookie / REST headers
  if (!authDetected && initData) {
    const discoveredAuthPaths = Array.from(hints.paths.keys()).filter(
      (p) => classifyPath(p) === 'auth' && !p.includes('${') && !p.includes('/:'),
    );
    const authCandidates = Array.from(new Set([...discoveredAuthPaths, ...COMMON_AUTH_PATHS])).slice(
      0,
      10,
    );

    scanLogs.push('Đang kiểm tra đổi initData lấy JWT token hoặc phiên Cookie…');
    outerJwt: for (const origin of orderedOrigins) {
      for (const authPath of authCandidates) {
        const targetUrl = `${origin}${authPath}`;
        const payloads = [
          JSON.stringify({ initData }),
          JSON.stringify({ init_data: initData }),
          JSON.stringify({ tgWebAppData: initData }),
        ];

        for (const payload of payloads) {
          const res = await safeFetch(targetUrl, {
            method: 'POST',
            headers: {
              'User-Agent': MOBILE_UA,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/plain, */*',
              Origin: pageOrigin,
              Referer: `${pageOrigin}/`,
              Authorization: `tma ${initData}`,
              'X-Telegram-Init-Data': initData,
            },
            body: payload,
            timeoutMs: 6000,
            maxBytes: 128 * 1024,
          });

          if (res.status === 404 || res.status === 405 || res.status === 0) {
            break;
          }

          const { isJson, parsed } = isProbablyJsonResponse(res.contentType, res.text);
          if (res.ok) {
            const token = isJson ? extractJwtFromObject(parsed) : null;
            if (token) {
              chosenAuth = {
                id: 'jwt-bearer',
                label: AUTH_LABELS['jwt-bearer'],
                jwtToken: token,
                jwtExchangeUrl: targetUrl,
              };
              activeOrigin = origin;
              authDetected = true;
              scanLogs.push(
                `Đổi JWT thành công tại ${authPath} (${origin}) → dùng Authorization: Bearer <jwt>.`,
              );
              break outerJwt;
            }
            const cookieHeader = buildCookieHeaderFromSetCookies(res.setCookies);
            if (cookieHeader && isJson) {
              chosenAuth = {
                id: 'cookie',
                label: AUTH_LABELS.cookie,
                cookieHeader,
                jwtExchangeUrl: targetUrl,
              };
              activeOrigin = origin;
              authDetected = true;
              scanLogs.push(`Đăng nhập phiên Cookie thành công tại ${authPath} (${origin}).`);
              break outerJwt;
            }
          }
        }
      }
    }
  }

  // Step 2C: If still not detected, probe direct REST header/query auth modes
  if (!authDetected) {
    const discoveredGetPaths = Array.from(hints.paths.entries())
      .filter(([, meta]) => meta.methods.has('GET') && !meta.isTemplate)
      .map(([p]) => p);

    const probePaths = Array.from(
      new Set([
        ...discoveredGetPaths.filter((p) =>
          ['profile', 'task', 'farm', 'daily'].includes(classifyPath(p)),
        ),
        ...COMMON_GET_PATHS.slice(0, 8),
      ]),
    ).slice(0, 10);

    const modesToTest: AuthModeId[] = [
      ...(gateCookieHeader ? (['cookie'] as AuthModeId[]) : []),
      ...(initData
        ? (['tma', 'x-tg-init-data', 'x-init-data', 'init-data-hdr', 'bearer-init', 'raw-auth', 'query-init', 'none'] as AuthModeId[])
        : (['none'] as AuthModeId[])),
    ];

    scanLogs.push(
      `Đang kiểm tra các kiểu xác thực REST trên ${orderedOrigins.length} máy chủ và ${probePaths.length} đường dẫn mẫu…`,
    );

    outerAuth: for (const origin of orderedOrigins) {
      for (const pathItem of probePaths) {
        for (const mode of modesToTest) {
          const { headers, appendQuery } = buildAuthHeaders(
            mode,
            initData,
            pageOrigin,
            undefined,
            gateCookieHeader || undefined,
          );
          const fullUrl = attachQueryParam(`${origin}${pathItem}`, appendQuery);

          const res = await safeFetch(fullUrl, {
            method: 'GET',
            headers,
            timeoutMs: 6000,
            maxBytes: 128 * 1024,
          });

          if (res.status === 0) {
            scanLogs.push(
              `  ${origin}${pathItem} (${AUTH_LABELS[mode]}) → lỗi mạng: ${res.error || 'không kết nối được'}`,
            );
            break;
          }

          const { isJson } = isProbablyJsonResponse(res.contentType, res.text);
          if (res.ok && isJson) {
            chosenAuth = {
              id: mode,
              label: AUTH_LABELS[mode],
              cookieHeader: gateCookieHeader || undefined,
              jwtExchangeUrl: gateCookieHeader
                ? unlockedHtml.gatePostUrl || parsedPage.toString()
                : undefined,
            };
            activeOrigin = origin;
            authDetected = true;
            scanLogs.push(
              `  ✓ ${pathItem} → HTTP ${res.status} JSON (${AUTH_LABELS[mode]}, ${res.durationMs}ms)`,
            );
            break outerAuth;
          }

          if (res.status === 404 || (res.ok && !isJson)) {
            break;
          }
        }
      }
    }

    if (!authDetected) {
      scanLogs.push(
        `Chưa tìm thấy endpoint REST tự động khớp xác thực — giữ mặc định: ${chosenAuth.label}.`,
      );
    }
  }

  // Step 3: Probe REST GET endpoints (skip generic common paths if we already confirmed a PHP form-init backend!)
  if (chosenAuth.id !== 'form-init') {
    const endpointCandidates = new Map<
      string,
      { path: string; method: 'GET' | 'POST'; source: 'html-js' | 'common'; isTemplate: boolean }
    >();

    for (const [p, meta] of hints.paths.entries()) {
      for (const method of meta.methods) {
        const key = `${method}:${p}`;
        endpointCandidates.set(key, {
          path: p,
          method,
          source: 'html-js',
          isTemplate: meta.isTemplate,
        });
      }
    }

    for (const p of COMMON_GET_PATHS) {
      const key = `GET:${p}`;
      if (!endpointCandidates.has(key)) {
        endpointCandidates.set(key, {
          path: p,
          method: 'GET',
          source: 'common',
          isTemplate: false,
        });
      }
    }

    const allCandidates = Array.from(endpointCandidates.values());
    const getToProbe = allCandidates
      .filter((c) => c.method === 'GET' && !c.isTemplate)
      .slice(0, 42);

    const postAndTemplates = allCandidates
      .filter((c) => c.method === 'POST' || c.isTemplate)
      .slice(0, 35);

    scanLogs.push(`Đang kiểm tra ${getToProbe.length} đường dẫn GET trên ${activeOrigin}…`);

    const probedResults = await runWithConcurrency(getToProbe, 5, async (cand) => {
      const { headers, appendQuery } = buildAuthHeaders(
        chosenAuth.id,
        initData,
        pageOrigin,
        chosenAuth.jwtToken,
        chosenAuth.cookieHeader,
      );
      const fullUrl = attachQueryParam(`${activeOrigin}${cand.path}`, appendQuery);
      const res = await safeFetch(fullUrl, {
        method: 'GET',
        headers,
        timeoutMs: 7000,
        maxBytes: 192 * 1024,
      });

      const { isJson, parsed } = isProbablyJsonResponse(res.contentType, res.text);
      const summary = isJson
        ? summarizeJson(parsed)
        : {
            preview: res.error || (res.status ? `HTTP ${res.status}` : 'Lỗi mạng'),
            sampleKeys: [],
            itemCount: null,
          };

      const category = classifyPath(cand.path);
      const tasks = res.ok && isJson ? extractTasksFromPayload(parsed, cand.path) : [];

      if (res.ok && isJson && Object.keys(gameProfile).length === 0) {
        const extracted = extractGameProfileFromJson(parsed);
        if (Object.keys(extracted).length > 0) {
          gameProfile = extracted;
        }
      }

      const endpoint: DiscoveredEndpoint = {
        id: `${cand.method}:${activeOrigin}${cand.path}`,
        url: `${activeOrigin}${cand.path}`,
        origin: activeOrigin,
        path: cand.path,
        method: 'GET',
        contentType: 'json',
        source: cand.source,
        category,
        status: res.status || null,
        ok: res.ok && isJson,
        isJson,
        durationMs: res.durationMs,
        preview: summary.preview,
        sampleKeys: summary.sampleKeys,
        itemCount: summary.itemCount,
        isTemplate: false,
        suggestedEnabled:
          res.ok && isJson && ['task', 'daily', 'farm', 'profile'].includes(category),
      };

      return { endpoint, tasks };
    });

    for (const item of probedResults) {
      if (item.endpoint.ok || item.endpoint.source === 'html-js') {
        endpoints.push(item.endpoint);
      }
      for (const t of item.tasks) {
        if (!tasksMap.has(t.id)) tasksMap.set(t.id, t);
      }
    }

    for (const cand of postAndTemplates) {
      const category = classifyPath(cand.path);
      endpoints.push({
        id: `${cand.method}:${activeOrigin}${cand.path}`,
        url: `${activeOrigin}${cand.path}`,
        origin: activeOrigin,
        path: cand.path,
        method: cand.method,
        contentType: 'json',
        source: cand.source,
        category,
        status: null,
        ok: false,
        isJson: false,
        durationMs: null,
        preview: cand.isTemplate
          ? 'Đường dẫn có tham số động — cần điền ID trước khi gọi.'
          : 'Phát hiện trong mã JS (POST) — bấm "Thử gọi" để kiểm tra.',
        sampleKeys: [],
        itemCount: null,
        isTemplate: cand.isTemplate,
        suggestedEnabled: false,
        bodyTemplate: category === 'auth' ? '{"initData": "{{initData}}"}' : '{}',
      });
    }
  }

  endpoints.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    if (a.suggestedEnabled !== b.suggestedEnabled) return a.suggestedEnabled ? -1 : 1;
    if (a.source !== b.source) return a.source === 'html-js' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  const workingCount = endpoints.filter((e) => e.ok).length;

  // Phản hồi sync: cờ task_<id>_done_today + mọi mảng nhiệm vụ game trả kèm
  collectTaskIdsFromSync(syncData, hints.taskCandidates);
  collectFromJsonPayload(syncData, pageOrigin, hints.taskCandidates);

  let candidates = Array.from(hints.taskCandidates.values());
  const tasksFound = Array.from(tasksMap.values());

  // Bổ sung mọi task nhặt được vào danh sách hiển thị để không bị "mất tích"
  const knownTaskKeys = new Set(tasksFound.map((t) => String(t.rawId ?? '')));
  for (const candidate of candidates) {
    const key = String(candidate.taskId);
    if (!key || knownTaskKeys.has(key)) continue;
    tasksFound.push({
      id: `detected:${key}`,
      title:
        candidate.title ||
        (candidate.videoHint
          ? `Nhiệm vụ video #${key}`
          : `Nhiệm vụ #${key} (chưa rõ loại)`),
      reward: candidate.reward || '',
      status: candidate.done ? 'Đã xong hôm nay' : 'Chưa làm hôm nay',
      completed: candidate.done,
      sourcePath: `${pageOrigin} (nhận diện tự động)`,
      rawId: candidate.taskId,
      taskUrl: candidate.url,
    });
    knownTaskKeys.add(key);
  }

  // Step 4: Tách riêng nhiệm vụ video / quảng cáo để bộ chạy tự động xử lý
  const phpSyncPath = hints.syncPhpPath || Array.from(hints.phpEndpoints.keys())[0] || null;
  const tracedTasksList = Array.from(hints.tracedTasks.values());
  if (tracedTasksList.length > 0) {
    scanLogs.push(
      `Lần dấu trực tiếp từ nút HTML/JS được ${tracedTasksList.length} nhiệm vụ Ads/Video: ${tracedTasksList
        .map((t) => `${t.title} [${t.action}]`)
        .join(', ')}.`,
    );
  }
  let videoTasks = buildVideoTasks({
    pageOrigin,
    syncPath: phpSyncPath,
    dailyTaskUrls: hints.dailyTaskUrls,
    dailyTaskTitles: hints.dailyTaskTitles,
    tasksFound,
    candidates,
    actions: Array.from(hints.allActions),
    syncData,
    tracedTasks: tracedTasksList,
  });
  // Không thấy nhiệm vụ video thực từ HTML/JS → gọi thử API danh sách nhiệm vụ của game
  const hasRealDetectedVideo =
    tracedTasksList.length > 0 ||
    candidates.some((c) => c.videoHint) ||
    Array.from(hints.dailyTaskTitles.values()).some((t) => looksLikeVideoTitle(t));
  if (!hasRealDetectedVideo && phpSyncPath && initData) {
    scanLogs.push('Thử gọi thêm API danh sách nhiệm vụ của game để lấy danh sách video/ads…');
    try {
      const probe = await probeTaskLists({
        pageOrigin,
        initData,
        syncUrl: `${pageOrigin}${phpSyncPath}`,
        authMode: chosenAuth.id,
        jwtToken: chosenAuth.jwtToken,
        cookieHeader: chosenAuth.cookieHeader,
        actions: Array.from(hints.allActions),
        execute: executeGameRequest,
        limit: 8,
      });
      if (probe.tasks.length > 0) {
        const merged = new Map(candidates.map((c) => [String(c.taskId), c]));
        for (const task of probe.tasks) {
          const key = String(task.taskId);
          const existing = merged.get(key);
          merged.set(key, {
            ...existing,
            ...task,
            title: task.title || existing?.title,
            url: task.url || existing?.url,
            videoHint: task.videoHint || existing?.videoHint || false,
          });
        }
        candidates = Array.from(merged.values());
        for (const task of probe.tasks) {
          const key = String(task.taskId);
          if (knownTaskKeys.has(key)) continue;
          tasksFound.push({
            id: `detected:${key}`,
            title: task.title || `Nhiệm vụ #${key}`,
            reward: task.reward || '',
            status: task.done ? 'Đã xong hôm nay' : 'Chưa làm hôm nay',
            completed: task.done,
            sourcePath: `${pageOrigin}${phpSyncPath} (API danh sách)`,
            rawId: task.taskId,
            taskUrl: task.url,
          });
          knownTaskKeys.add(key);
        }
        videoTasks = buildVideoTasks({
          pageOrigin,
          syncPath: phpSyncPath,
          dailyTaskUrls: hints.dailyTaskUrls,
          dailyTaskTitles: hints.dailyTaskTitles,
          tasksFound,
          candidates,
          actions: Array.from(hints.allActions),
          syncData,
          tracedTasks: tracedTasksList,
        });
        scanLogs.push(
          `API danh sách nhiệm vụ trả về ${probe.tasks.length} mục — khoanh được ${videoTasks.length} nhiệm vụ video.`,
        );
      } else {
        scanLogs.push(
          `Đã gọi thử ${probe.attempted} action danh sách nhưng không có dữ liệu nhiệm vụ.`,
        );
      }
    } catch {
      scanLogs.push('Không gọi được API danh sách nhiệm vụ (bỏ qua bước này).');
    }
  }

  if (videoTasks.length > 0) {
    scanLogs.push(
      `Phát hiện ${videoTasks.length} nhiệm vụ video/quảng cáo: ${videoTasks
        .map((t) => `#${t.taskId}`)
        .join(', ')}.`,
    );
  } else {
    scanLogs.push(
      `Chưa khoanh được nhiệm vụ video. Đã nhặt ${candidates.length} taskId từ HTML/JS/trạng thái game — mở Bước 4 để chọn tay hoặc bấm "Dò nhiệm vụ từ server".`,
    );
  }
  if (candidates.length > 0) {
    const videoish = candidates.filter((c) => c.videoHint).length;
    scanLogs.push(
      `Nhận diện mù cấu trúc: ${candidates.length} taskId (${videoish} nằm trong vùng video/quảng cáo).`,
    );
  }
  scanLogs.push(
    `Quét hoàn tất: ${workingCount} đường dẫn trả JSON hợp lệ, ${endpoints.length} tổng đường dẫn phát hiện, ${tasksFound.length} nhiệm vụ trích xuất được.`,
  );

  return {
    pageUrl: parsedPage.toString(),
    pageOrigin,
    pageReadable,
    pageStatus: htmlRes.status,
    scriptsFound,
    scriptsFetched,
    discoveredOrigins: orderedOrigins,
    activeOrigin,
    authMode: chosenAuth,
    gameProfile,
    endpoints,
    tasksFound,
    videoTasks,
    candidates,
    actions: Array.from(hints.allActions),
    adBlockIds: Array.from(hints.adBlockIds),
    scanLogs,
    scannedAt: Date.now(),
  };
}

export async function executeGameRequest(params: {
  url: string;
  method: string;
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  contentType?: 'json' | 'form';
  jwtToken?: string;
  cookieHeader?: string;
  body?: string;
  extraHeaders?: Record<string, string>;
}): Promise<{
  ok: boolean;
  appOk: boolean;
  appMessage?: string;
  gameProfile?: Record<string, string | number>;
  status: number;
  statusText: string;
  durationMs: number;
  contentType: string;
  isJson: boolean;
  json: unknown;
  textPreview: string;
  error?: string;
}> {
  const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  const method = (params.method || 'GET').toUpperCase();
  if (!allowedMethods.has(method)) {
    throw new Error('Phương thức HTTP không được hỗ trợ.');
  }

  const origin = params.pageOrigin || new URL(params.url).origin;
  const { headers, appendQuery } = buildAuthHeaders(
    params.authMode,
    params.initData || '',
    origin,
    params.jwtToken,
    params.cookieHeader,
  );

  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      const cleanKey = k.trim();
      if (!cleanKey || /^host$|^content-length$|^connection$/i.test(cleanKey)) continue;
      headers[cleanKey] = String(v);
    }
  }

  let bodyStr: string | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const rawBody = (params.body ?? '').trim();
    const isForm =
      params.contentType === 'form' ||
      (params.authMode === 'form-init' && !rawBody.startsWith('{') && !rawBody.startsWith('['));

    const encodedInit = encodeURIComponent(params.initData || '');
    if (rawBody) {
      bodyStr = rawBody
        .replace(/\{\{initDataUrl\}\}/g, encodedInit)
        .replace(/\{\{initData\}\}/g, params.initData || '');
    } else if (isForm && params.initData) {
      bodyStr = `initData=${encodedInit}`;
    }

    if (bodyStr !== undefined && !headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = isForm
        ? 'application/x-www-form-urlencoded'
        : 'application/json';
    }
  }

  const finalTargetUrl = attachQueryParam(params.url, appendQuery);
  const res = await safeFetch(finalTargetUrl, {
    method,
    headers,
    body: bodyStr,
    timeoutMs: 12000,
    maxBytes: 256 * 1024,
  });

  const { isJson, parsed } = isProbablyJsonResponse(res.contentType, res.text);
  const textPreview = res.text.length > 4000 ? `${res.text.slice(0, 4000)}…` : res.text;

  // Detect application-level status inside HTTP 200 JSON (e.g., PHP returning {"status":"error","message":"..."})
  let appOk = res.ok;
  let appMessage: string | undefined;
  let gameProfile: Record<string, string | number> | undefined;

  if (isJson && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
    if (
      rawStatus === 'error' ||
      rawStatus === 'fail' ||
      rawStatus === 'failed' ||
      rec.ok === false ||
      rec.success === false
    ) {
      appOk = false;
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      appMessage = rec.message.trim();
    } else if (typeof rec.error === 'string' && rec.error.trim()) {
      appMessage = rec.error.trim();
    }
    const extractedProfile = extractGameProfileFromJson(parsed);
    if (Object.keys(extractedProfile).length > 0) {
      gameProfile = extractedProfile;
    }
  }

  return {
    ok: res.ok,
    appOk,
    appMessage,
    gameProfile,
    status: res.status,
    statusText: res.statusText,
    durationMs: res.durationMs,
    contentType: res.contentType,
    isJson,
    json: isJson ? parsed : null,
    textPreview,
    error: res.error,
  };
}
