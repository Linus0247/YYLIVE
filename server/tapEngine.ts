import { assertSafeUrl } from './ssrf.ts';
import {
  executeGameRequest,
  scanGameServerSide,
  type AuthModeId,
  type AuthStrategyInfo,
  type DiscoveredEndpoint,
  type GameScanResult,
  type UnlockedScanSources,
} from './gameScanner.ts';

export interface TapTelemetry {
  balance: number | null;
  balanceKey?: string;
  energy: number | null;
  maxEnergy: number | null;
  earnPerTap: number | null;
  regenPerSec: number | null;
  refillsLeft: number | null;
}

export interface TapEndpointCandidate {
  id: string;
  label: string;
  url: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'GET';
  contentType: 'json' | 'form';
  bodyTemplate: string;
  role: 'tap' | 'sync' | 'refill';
  source: 'js-trace' | 'scan' | 'common';
  confidence: number;
  note?: string;
}

export interface TapScanResult {
  pageUrl: string;
  pageOrigin: string;
  activeOrigin: string;
  authMode: AuthStrategyInfo;
  gameProfile: Record<string, string | number>;
  telemetry: TapTelemetry;
  tapCandidates: TapEndpointCandidate[];
  syncCandidates: TapEndpointCandidate[];
  refillCandidates: TapEndpointCandidate[];
  recommendedTap: TapEndpointCandidate | null;
  recommendedSync: TapEndpointCandidate | null;
  recommendedRefill: TapEndpointCandidate | null;
  discoveredEndpoints: DiscoveredEndpoint[];
  scanLogs: string[];
  scannedAt: number;
}

export interface SingleTapResult {
  ok: boolean;
  status: number;
  tapsSent: number;
  durationMs: number;
  message: string;
  preview: string;
  telemetry: TapTelemetry;
  earnedDelta: number | null;
  energyDepleted: boolean;
  rateLimited: boolean;
  authExpired: boolean;
}

export interface TapProbeAttempt {
  candidateId: string;
  label: string;
  url: string;
  status: number;
  ok: boolean;
  hasTelemetry: boolean;
  message: string;
  preview: string;
}

export interface TapProbeResult {
  matched: TapEndpointCandidate | null;
  telemetry: TapTelemetry;
  attempts: TapProbeAttempt[];
}

const IGNORED_HOST_RE =
  /(?:telegram\.org|t\.me|adsgram|monetag|google|gstatic|googleapis|cloudflare|jsdelivr|cdnjs|unpkg|facebook|tiktok|sentry|yandex|analytics|gtag)/i;

const STATIC_EXT_RE =
  /\.(?:js|mjs|cjs|css|png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|webm|map)(?:$|\?)/i;

const TAP_PATH_RE =
  /(?:^|\/|_|-|\?|=)(?:tap|taps|click|clicks|clicker|mine|mining|hit|press|scratch|shake|coin|coins|xu|lixi|li[_-]?xi|lucky|bam|cham|nhan|money|cash|collect|claim|earn|play|touch|save[_-]?tap|do[_-]?tap|save[_-]?click|add[_-]?coin|tap[_-]?coin)(?:$|\/|_|-|\.|&|\?)/i;

const SYNC_PATH_RE =
  /(?:^|\/|_|-|\?|=)(?:sync|me|user|profile|state|status|info|init|load|home|dashboard|game|balance|energy|get[_-]?user|get[_-]?data|get[_-]?state)(?:$|\/|_|-|\.|&|\?)/i;

const REFILL_PATH_RE =
  /(?:refill|full[_-]?energy|energy[_-]?boost|restore[_-]?energy|boost[_-]?energy|free[_-]?energy|turbo|hoi[_-]?nang[_-]?luong)/i;

const EMPTY_ENERGY_RE =
  /(not\s+enough\s+energy|no\s+energy|low\s+energy|insufficient\s+energy|out\s+of\s+energy|energy\s*(?:is\s*)?(?:empty|0|depleted|exhausted)|hết\s*năng\s*lượng|không\s*đủ\s*năng\s*lượng|chờ\s*hồi|hết\s*lượt\s*tap|hết\s*tap)/i;

const RATE_LIMIT_RE =
  /(too\s+many|rate\s*limit|slow\s+down|cooldown|wait\s+\d+|quá\s*nhanh|chờ\s*vài\s*giây)/i;

const BALANCE_KEYS = [
  'balanceCoins',
  'balance_coins',
  'lucky_money',
  'luckyMoney',
  'balance',
  'coins',
  'totalCoins',
  'total_coins',
  'money',
  'cash',
  'wallet_balance',
  'points',
  'score',
  'gold',
  'tokens',
  'vnd',
  'usd',
  'venom',
  'total_venom',
];

const ENERGY_KEYS = [
  'availableTaps',
  'available_taps',
  'currentEnergy',
  'current_energy',
  'energy',
  'tapsLeft',
  'taps_left',
  'stamina',
  'currentStamina',
  'clicks_left',
  'mana',
];

const MAX_ENERGY_KEYS = [
  'maxTaps',
  'max_taps',
  'maxEnergy',
  'max_energy',
  'energyLimit',
  'energy_limit',
  'maxStamina',
  'max_stamina',
  'totalEnergy',
];

const EARN_PER_TAP_KEYS = [
  'earnPerTap',
  'earn_per_tap',
  'tapPower',
  'tap_power',
  'tapValue',
  'tap_value',
  'perTap',
  'per_tap',
  'clickPower',
  'click_power',
  'multitap',
  'coinsPerTap',
];

const REGEN_KEYS = [
  'tapsRecoverPerSec',
  'taps_recover_per_sec',
  'energyRegen',
  'energy_regen',
  'regenRate',
  'regen_rate',
  'recoverPerSec',
  'energyPerSec',
];

const REFILLS_KEYS = [
  'energyRefills',
  'energy_refills',
  'refillsLeft',
  'refills_left',
  'freeRefills',
  'free_refills',
  'availableRefills',
  'available_refills',
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const cleaned = v.replace(/,/g, '').trim();
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function extractTapTelemetry(root: unknown): TapTelemetry {
  const result: TapTelemetry = {
    balance: null,
    energy: null,
    maxEnergy: null,
    earnPerTap: null,
    regenPerSec: null,
    refillsLeft: null,
  };

  if (!root || typeof root !== 'object') return result;

  const findNumberByKeys = (
    node: unknown,
    keyList: string[],
    depth = 0,
  ): { value: number; key: string } | null => {
    if (depth > 5 || !node) return null;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 20)) {
        const hit = findNumberByKeys(item, keyList, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (!isPlainObject(node)) return null;

    // Exact match first (case-insensitive)
    const entries = Object.entries(node);
    for (const wanted of keyList) {
      const wantedLow = wanted.toLowerCase();
      for (const [k, v] of entries) {
        if (k.toLowerCase() === wantedLow) {
          const num = toFiniteNumber(v);
          if (num !== null) return { value: num, key: k };
        }
      }
    }

    // Prioritize common nested container objects
    const priorityContainers = [
      'clickerUser',
      'user',
      'player',
      'data',
      'state',
      'game',
      'account',
      'profile',
      'stats',
      'result',
    ];
    for (const containerKey of priorityContainers) {
      if (containerKey in node && isPlainObject(node[containerKey])) {
        const hit = findNumberByKeys(node[containerKey], keyList, depth + 1);
        if (hit) return hit;
      }
    }

    for (const [k, v] of entries) {
      if (priorityContainers.includes(k)) continue;
      if (isPlainObject(v)) {
        const hit = findNumberByKeys(v, keyList, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };

  const bal = findNumberByKeys(root, BALANCE_KEYS);
  if (bal) {
    result.balance = bal.value;
    result.balanceKey = bal.key;
  }
  const eng = findNumberByKeys(root, ENERGY_KEYS);
  if (eng) result.energy = eng.value;
  const maxEng = findNumberByKeys(root, MAX_ENERGY_KEYS);
  if (maxEng) result.maxEnergy = maxEng.value;
  const perTap = findNumberByKeys(root, EARN_PER_TAP_KEYS);
  if (perTap) result.earnPerTap = perTap.value;
  const regen = findNumberByKeys(root, REGEN_KEYS);
  if (regen) result.regenPerSec = regen.value;
  const refills = findNumberByKeys(root, REFILLS_KEYS);
  if (refills) result.refillsLeft = refills.value;

  return result;
}

export function mergeTelemetry(base: TapTelemetry, incoming: TapTelemetry): TapTelemetry {
  return {
    balance: incoming.balance !== null ? incoming.balance : base.balance,
    balanceKey: incoming.balanceKey || base.balanceKey,
    energy: incoming.energy !== null ? incoming.energy : base.energy,
    maxEnergy: incoming.maxEnergy !== null ? incoming.maxEnergy : base.maxEnergy,
    earnPerTap: incoming.earnPerTap !== null ? incoming.earnPerTap : base.earnPerTap,
    regenPerSec: incoming.regenPerSec !== null ? incoming.regenPerSec : base.regenPerSec,
    refillsLeft: incoming.refillsLeft !== null ? incoming.refillsLeft : base.refillsLeft,
  };
}

export function renderTapBody(
  template: string,
  vars: {
    taps: number;
    energy: number;
    initData: string;
    nowMs?: number;
  },
): string {
  const nowMs = vars.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const safeTaps = Math.max(1, Math.round(vars.taps));
  const safeEnergy = Math.max(0, Math.round(vars.energy));
  const encodedInit = encodeURIComponent(vars.initData || '');

  return template
    .replace(/\{\{taps\}\}/gi, String(safeTaps))
    .replace(/\{\{count\}\}/gi, String(safeTaps))
    .replace(/\{\{energy\}\}/gi, String(safeEnergy))
    .replace(/\{\{availableTaps\}\}/gi, String(safeEnergy))
    .replace(/\{\{timestamp\}\}/gi, String(nowMs))
    .replace(/\{\{timestampSec\}\}/gi, String(nowSec))
    .replace(/\{\{initDataUrl\}\}/g, encodedInit)
    .replace(/\{\{initData\}\}/g, vars.initData || '');
}

function extractInlineTelemetryFromHtml(html: string): TapTelemetry {
  const result: TapTelemetry = {
    balance: null,
    energy: null,
    maxEnergy: null,
    earnPerTap: null,
    regenPerSec: null,
    refillsLeft: null,
  };
  if (!html) return result;

  const findJsVar = (names: string[]): number | null => {
    const pattern = new RegExp(
      `(?:\\b(?:let|const|var)\\s+|["']?)(?:${names.join('|')})["']?\\s*[:=]\\s*([0-9]+(?:\\.[0-9]+)?)`,
      'i',
    );
    const m = pattern.exec(html);
    if (!m?.[1]) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  };

  result.balance = findJsVar(['balanceCoins', 'balance_coins', 'lucky_money', 'balance', 'coins', 'money', 'points', 'score', 'xu']);
  result.energy = findJsVar(['availableTaps', 'available_taps', 'currentEnergy', 'current_energy', 'energy', 'tapsLeft', 'taps_left']);
  result.maxEnergy = findJsVar(['maxTaps', 'max_taps', 'maxEnergy', 'max_energy', 'energyLimit', 'energy_limit']);
  result.earnPerTap = findJsVar(['earnPerTap', 'earn_per_tap', 'tapPower', 'tap_power', 'perTap', 'per_tap']);
  return result;
}

/**
 * Inspect unlocked HTML/JS source code to extract exact tap/click/sync/refill fetch, axios, jQuery,
 * XHR, relative PHP, query-action, and same-page POST calls and their body fields.
 */
export function extractTapCandidatesFromSource(
  sourceText: string,
  activeOrigin: string,
  pageOrigin: string,
  pageUrl?: string,
  csrfToken?: string,
): TapEndpointCandidate[] {
  const found = new Map<string, TapEndpointCandidate>();
  const baseForRelative = pageUrl || `${activeOrigin || pageOrigin}/`;

  const resolveEndpointUrl = (rawTarget: string): string | null => {
    const trimmed = rawTarget.trim();
    if (!trimmed || trimmed === '#' || /^javascript:|^mailto:|^tel:|^data:/i.test(trimmed)) {
      return null;
    }
    if (STATIC_EXT_RE.test(trimmed)) return null;
    try {
      const resolved = new URL(trimmed, baseForRelative);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
      if (IGNORED_HOST_RE.test(resolved.hostname)) return null;
      return resolved.toString();
    } catch {
      return null;
    }
  };

  const buildTemplateFromKeys = (
    snippet: string,
    isForm: boolean,
    role: TapEndpointCandidate['role'],
    explicitAction?: string,
  ): string => {
    const hasCount = /\bcount\b/i.test(snippet);
    const hasTaps = /\btaps\b/i.test(snippet);
    const hasClicks = /\bclicks\b/i.test(snippet);
    const hasAmount = /\bamount\b/i.test(snippet);
    const hasTapCount = /\btap_?count\b/i.test(snippet);
    const hasAvailableTaps = /\bavailable_?taps\b/i.test(snippet);
    const hasEnergy = /\benergy\b/i.test(snippet);
    const hasTimestamp = /\btimestamp\b/i.test(snippet);
    const hasInitDataCamel = /\binitData\b/.test(snippet);
    const hasInitDataSnake = /\binit_data\b/.test(snippet);
    const csrfKeyM = /\b(csrf_?token|xsrf_?token|_token)\b/i.exec(snippet);
    const actionM =
      explicitAction
        ? [explicitAction, explicitAction]
        : /(?:\baction|\bact|\btype|\bcmd)\s*['"`]?\s*[:=]\s*['"`]([a-zA-Z0-9_-]{2,40})['"`]/i.exec(
            snippet,
          ) || /[?&](?:action|act)=([a-zA-Z0-9_-]{2,40})/i.exec(snippet);

    if (role === 'sync') {
      if (isForm) {
        const act = actionM?.[1] || 'sync';
        const parts: string[] = [];
        if (hasInitDataSnake) parts.push('init_data={{initDataUrl}}');
        else if (hasInitDataCamel) parts.push('initData={{initDataUrl}}');
        parts.push(`action=${encodeURIComponent(act)}`);
        if (csrfToken && csrfKeyM?.[1]) {
          parts.push(`${csrfKeyM[1]}=${encodeURIComponent(csrfToken)}`);
        }
        return parts.join('&');
      }
      return '';
    }

    if (role === 'refill') {
      if (isForm) {
        const act = actionM?.[1] || 'refill_energy';
        const parts: string[] = [];
        if (hasInitDataSnake) parts.push('init_data={{initDataUrl}}');
        else if (hasInitDataCamel) parts.push('initData={{initDataUrl}}');
        parts.push(`action=${encodeURIComponent(act)}`);
        if (csrfToken && csrfKeyM?.[1]) {
          parts.push(`${csrfKeyM[1]}=${encodeURIComponent(csrfToken)}`);
        }
        return parts.join('&');
      }
      return csrfToken && csrfKeyM?.[1] ? `{"${csrfKeyM[1]}": "${csrfToken}"}` : '{}';
    }

    if (isForm) {
      const parts: string[] = [];
      if (hasInitDataSnake) parts.push('init_data={{initDataUrl}}');
      else if (hasInitDataCamel) parts.push('initData={{initDataUrl}}');
      if (actionM?.[1]) parts.push(`action=${encodeURIComponent(actionM[1])}`);
      const tapParam = hasTapCount
        ? 'tap_count={{taps}}'
        : hasTaps
          ? 'taps={{taps}}'
          : hasClicks
            ? 'clicks={{taps}}'
            : hasAmount
              ? 'amount={{taps}}'
              : 'count={{taps}}';
      parts.push(tapParam);
      if (hasEnergy) parts.push('energy={{energy}}');
      if (csrfToken && csrfKeyM?.[1]) {
        parts.push(`${csrfKeyM[1]}=${encodeURIComponent(csrfToken)}`);
      }
      return parts.join('&');
    }

    const parts: string[] = [];
    if (actionM?.[1]) parts.push(`"action": "${actionM[1]}"`);
    if (hasTapCount) parts.push('"tap_count": {{taps}}');
    else if (hasTaps) parts.push('"taps": {{taps}}');
    else if (hasClicks) parts.push('"clicks": {{taps}}');
    else if (hasAmount) parts.push('"amount": {{taps}}');
    else if (hasCount || (!hasAvailableTaps && !hasEnergy)) parts.push('"count": {{taps}}');

    if (hasAvailableTaps) {
      const snake = /\bavailable_taps\b/.test(snippet);
      parts.push(`"${snake ? 'available_taps' : 'availableTaps'}": {{energy}}`);
    } else if (hasEnergy) {
      parts.push('"energy": {{energy}}');
    }

    if (hasTimestamp) {
      parts.push('"timestamp": {{timestamp}}');
    }
    if (hasInitDataSnake) {
      parts.push('"init_data": "{{initData}}"');
    } else if (hasInitDataCamel) {
      parts.push('"initData": "{{initData}}"');
    }
    if (csrfToken && csrfKeyM?.[1]) {
      parts.push(`"${csrfKeyM[1]}": "${csrfToken}"`);
    }

    return `{${parts.join(', ')}}`;
  };

  const addCandidate = (cand: TapEndpointCandidate) => {
    const existing = found.get(cand.id);
    if (!existing || cand.confidence > existing.confidence) {
      found.set(cand.id, cand);
    }
  };

  const formatShortTarget = (fullUrl: string): string => {
    try {
      const u = new URL(fullUrl);
      return `${u.pathname}${u.search}` || '/';
    } catch {
      return fullUrl;
    }
  };

  const discoveredPhpUrls = new Set<string>();

  // Layer A: Direct network calls — fetch(...), axios.<method>(...), $.post/get/ajax(...), xhr.open(...)
  const networkCallPatterns: Array<{
    re: RegExp;
    kind: 'fetch' | 'samepage' | 'axios' | 'jquery' | 'xhr';
  }> = [
    {
      re: /\bfetch\s*\(\s*(['"`])([^'"`\n]{1,180})\1/gi,
      kind: 'fetch',
    },
    {
      re: /\bfetch\s*\(\s*(?:window\.)?location(?:\.href|\.pathname)?\s*(?:,|\))/gi,
      kind: 'samepage',
    },
    {
      re: /\baxios\.(post|get|put|patch)\s*\(\s*(['"`])([^'"`\n]{1,180})\2/gi,
      kind: 'axios',
    },
    {
      re: /\$\.(post|get)\s*\(\s*(['"`])([^'"`\n]{1,180})\2/gi,
      kind: 'jquery',
    },
    {
      re: /\.open\s*\(\s*['"`](GET|POST|PUT|PATCH)['"`]\s*,\s*(['"`])([^'"`\n]{1,180})\2/gi,
      kind: 'xhr',
    },
  ];

  for (const { re, kind } of networkCallPatterns) {
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(sourceText)) !== null && guard < 400) {
      guard += 1;

      let rawTarget = '';
      let explicitMethod: TapEndpointCandidate['method'] | null = null;

      if (kind === 'samepage') {
        rawTarget = baseForRelative;
      } else if (kind === 'fetch') {
        rawTarget = m[2];
        if (rawTarget === '' || rawTarget === './' || rawTarget === '.') {
          rawTarget = baseForRelative;
        }
      } else {
        explicitMethod = m[1].toUpperCase() as TapEndpointCandidate['method'];
        rawTarget = m[3];
      }

      // Skip template expressions that are purely dynamic variables like `${url}`
      if (/^\$\{[^}]+\}$/.test(rawTarget.trim())) continue;
      // Strip template suffixes cleanly if needed (e.g. `api.php?action=${act}` -> `api.php`)
      const cleanedTarget = rawTarget.replace(/\$\{[^}]+\}/g, '').replace(/[?&]$/, '');
      const fullUrl = resolveEndpointUrl(cleanedTarget || baseForRelative);
      if (!fullUrl) continue;

      if (/\.php(?:$|\?)/i.test(fullUrl)) {
        discoveredPhpUrls.add(fullUrl.split('?')[0]);
      }

      const callStart = m.index;
      // Extract the exact call argument list by balancing parentheses up to 650 chars
      let depth = 0;
      let sawOpen = false;
      let callEnd = Math.min(sourceText.length, callStart + m[0].length + 280);
      const maxScan = Math.min(sourceText.length, callStart + 700);
      for (let idx = callStart; idx < maxScan; idx++) {
        const ch = sourceText[idx];
        if (ch === '(') {
          depth += 1;
          sawOpen = true;
        } else if (ch === ')') {
          depth -= 1;
          if (sawOpen && depth <= 0) {
            callEnd = idx + 1;
            break;
          }
        }
      }
      const callSnippet = sourceText.slice(callStart, callEnd);
      // Small preceding window (only up to previous `;` or `{`) for function name / URLSearchParams built right before fetch
      const preRaw = sourceText.slice(Math.max(0, callStart - 160), callStart);
      const lastBoundary = Math.max(preRaw.lastIndexOf('}'), preRaw.lastIndexOf('\n\n'));
      const preSnippet = lastBoundary >= 0 ? preRaw.slice(lastBoundary + 1) : preRaw;
      const ctx = `${preSnippet} ${callSnippet}`;

      const methodM = /\bmethod\s*:\s*['"`](GET|POST|PUT|PATCH)['"`]/i.exec(callSnippet);
      const hasBody =
        /\bbody\s*:/i.test(callSnippet) ||
        /FormData|URLSearchParams|JSON\.stringify/i.test(callSnippet);
      const method = (
        explicitMethod ||
        methodM?.[1]?.toUpperCase() ||
        (hasBody ? 'POST' : 'GET')
      ) as TapEndpointCandidate['method'];

      // Ignore the initial POST init_data gate form if accidentally matched
      if (/Telegram\.WebApp[\s\S]{0,120}createElement\s*\(\s*['"]form['"]\s*\)/i.test(ctx)) {
        continue;
      }

      const isJsonCtx = /application\/json|JSON\.stringify/i.test(callSnippet);
      const isFormCtx =
        !isJsonCtx &&
        (/x-www-form-urlencoded|URLSearchParams|FormData/i.test(ctx) ||
          /\.php(?:$|\?)/i.test(fullUrl));

      const shortTarget = formatShortTarget(fullUrl);
      const combinedSignal = `${shortTarget} ${callSnippet}`;

      const isRefill = REFILL_PATH_RE.test(combinedSignal);
      const isSyncUrl = SYNC_PATH_RE.test(shortTarget);
      const isTap = TAP_PATH_RE.test(combinedSignal);

      let role: TapEndpointCandidate['role'];
      let confidence: number;
      if (isRefill) {
        role = 'refill';
        confidence = 92;
      } else if (isSyncUrl && !TAP_PATH_RE.test(shortTarget)) {
        role = 'sync';
        confidence = 94;
      } else if (isTap) {
        role = 'tap';
        confidence = 96;
      } else if (method === 'GET' || SYNC_PATH_RE.test(callSnippet)) {
        role = 'sync';
        confidence = isSyncUrl ? 92 : 76;
      } else {
        // Any real POST/PUT/PATCH endpoint found in the game's unlocked code!
        role = 'tap';
        confidence = 84;
      }

      const actionM =
        /[?&](?:action|act)=([a-zA-Z0-9_-]{2,40})/i.exec(shortTarget) ||
        /(?:\baction|\bact)\s*['"`]?\s*[:=]\s*['"`]?([a-zA-Z0-9_-]{2,40})['"`&\s,})]/i.exec(
          callSnippet,
        );
      const actionSuffix = actionM?.[1] ? `#${actionM[1]}` : '';
      const bodyTemplate =
        method === 'GET'
          ? ''
          : buildTemplateFromKeys(ctx, isFormCtx, role, actionM?.[1]);

      const key = `${role}:${method}:${fullUrl}${actionSuffix}`;
      const labelPrefix =
        role === 'refill'
          ? 'Hồi năng lượng'
          : role === 'sync'
            ? 'Đồng bộ'
            : isTap
              ? 'Tap API'
              : 'API Game';

      addCandidate({
        id: key,
        label: actionM?.[1]
          ? `${labelPrefix} (${shortTarget} · ${actionM[1]})`
          : `${labelPrefix} (${shortTarget})`,
        url: fullUrl,
        method,
        contentType: isFormCtx ? 'form' : 'json',
        bodyTemplate,
        role,
        source: 'js-trace',
        confidence,
        note: 'Trích trực tiếp từ lệnh gọi mạng trong mã nguồn Mini App.',
      });
    }
  }

  // Layer B: Quoted endpoint paths (both leading-slash /... and relative *.php) matching tap / refill
  const urlRe =
    /(['"`])((?:https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?)?(?:\/[a-zA-Z0-9_./?=&-]{2,110}|[a-zA-Z0-9_./-]{1,60}\.php(?:\?[a-zA-Z0-9_=&-]{1,60})?))\1/g;
  let match: RegExpExecArray | null;
  let scanned = 0;

  while ((match = urlRe.exec(sourceText)) !== null && scanned < 2000) {
    scanned += 1;
    const rawPath = match[2];
    if (STATIC_EXT_RE.test(rawPath)) continue;

    if (/\.php(?:$|\?)/i.test(rawPath)) {
      const resolvedPhp = resolveEndpointUrl(rawPath);
      if (resolvedPhp) discoveredPhpUrls.add(resolvedPhp.split('?')[0]);
    }

    const isTap = TAP_PATH_RE.test(rawPath);
    const isRefill = REFILL_PATH_RE.test(rawPath);
    if (!isTap && !isRefill) continue;

    const fullUrl = resolveEndpointUrl(rawPath);
    if (!fullUrl) continue;

    const start = Math.max(0, match.index - 180);
    const end = Math.min(sourceText.length, match.index + match[0].length + 420);
    const ctx = sourceText.slice(start, end);

    const isJsonCtx = /application\/json|JSON\.stringify/i.test(ctx);
    const isForm =
      !isJsonCtx &&
      (/x-www-form-urlencoded|URLSearchParams|\.php\b/i.test(ctx) || /\.php(?:$|\?)/i.test(fullUrl));
    const methodM = /\bmethod\s*:\s*['"`](GET|POST|PUT|PATCH)['"`]/i.exec(ctx);
    const axiosM = /\.(post|put|patch|get)\s*\(/i.exec(ctx.slice(0, 220));
    const method = (
      methodM?.[1] ||
      axiosM?.[1] ||
      'POST'
    ).toUpperCase() as TapEndpointCandidate['method'];

    const role: TapEndpointCandidate['role'] = isRefill ? 'refill' : 'tap';
    const bodyTemplate = buildTemplateFromKeys(ctx, isForm, role);

    const key = `${role}:${method}:${fullUrl}`;
    const shortTarget = formatShortTarget(fullUrl);
    addCandidate({
      id: key,
      label: role === 'refill' ? `Hồi năng lượng (${shortTarget})` : `Tap API (${shortTarget})`,
      url: fullUrl,
      method,
      contentType: isForm ? 'form' : 'json',
      bodyTemplate,
      role,
      source: 'js-trace',
      confidence: role === 'tap' ? 93 : 85,
      note: 'Trích trực tiếp từ mã JS của Mini App.',
    });
  }

  // Layer C: Action-based dispatchers (action=tap / action: 'click' / action: 'lixi' / action: 'refill')
  const phpActionRe =
    /(?:action['"`]?\s*[:=]\s*['"`]?)(tap|taps|click|clicks|do_tap|save_tap|tap_coin|mine|collect|claim|lixi|lucky|earn|refill|refill_energy|full_energy|boost_energy|sync|get_user|get_state)(?:['"`&\s,})]|$)/gi;
  const actionTargetUrl =
    Array.from(discoveredPhpUrls)[0] ||
    (pageUrl ? pageUrl.split('#')[0] : `${pageOrigin}/api.php`);

  let phpMatch: RegExpExecArray | null;
  while ((phpMatch = phpActionRe.exec(sourceText)) !== null) {
    const act = phpMatch[1].toLowerCase();
    const isRefill = REFILL_PATH_RE.test(act);
    const isSync = SYNC_PATH_RE.test(act) && !TAP_PATH_RE.test(act);
    const role: TapEndpointCandidate['role'] = isRefill ? 'refill' : isSync ? 'sync' : 'tap';
    const start = Math.max(0, phpMatch.index - 180);
    const end = Math.min(sourceText.length, phpMatch.index + 240);
    const ctx = sourceText.slice(start, end);
    const isJson = /application\/json|JSON\.stringify/i.test(ctx);
    const key = `${role}:POST:${actionTargetUrl}#${act}`;
    addCandidate({
      id: key,
      label: isRefill
        ? `Hồi năng lượng (action=${act})`
        : isSync
          ? `Đồng bộ (action=${act})`
          : `Tap (action=${act})`,
      url: actionTargetUrl,
      method: 'POST',
      contentType: isJson ? 'json' : 'form',
      bodyTemplate: buildTemplateFromKeys(ctx, !isJson, role, act),
      role,
      source: 'js-trace',
      confidence: isSync ? 86 : 90,
      note: `Phát hiện action=${act} trong mã game.`,
    });
  }

  return Array.from(found.values());
}

export async function scanTapGame(params: {
  pageUrl: string;
  initData: string;
  extraApiOrigin?: string;
}): Promise<TapScanResult> {
  await assertSafeUrl(params.pageUrl);

  let unlockedSources: UnlockedScanSources | null = null;
  const scan: GameScanResult = await scanGameServerSide({
    ...params,
    onUnlockedSources: (sources) => {
      unlockedSources = sources;
    },
  });
  const scanLogs = [...scan.scanLogs];

  // Ensure gate cookie is always preserved in authMode when unlocked via POST gate
  const effectiveAuthMode: AuthStrategyInfo =
    unlockedSources && (unlockedSources as UnlockedScanSources).cookieHeader && !scan.authMode.cookieHeader
      ? {
          ...scan.authMode,
          cookieHeader: (unlockedSources as UnlockedScanSources).cookieHeader,
        }
      : scan.authMode;

  const tapMap = new Map<string, TapEndpointCandidate>();
  const syncMap = new Map<string, TapEndpointCandidate>();
  const refillMap = new Map<string, TapEndpointCandidate>();

  const pushCandidate = (cand: TapEndpointCandidate) => {
    const targetMap =
      cand.role === 'tap' ? tapMap : cand.role === 'refill' ? refillMap : syncMap;
    const existing = targetMap.get(cand.id);
    if (!existing || cand.confidence > existing.confidence) {
      targetMap.set(cand.id, cand);
    }
  };

  let telemetry: TapTelemetry = {
    balance: null,
    energy: null,
    maxEnergy: null,
    earnPerTap: null,
    regenPerSec: null,
    refillsLeft: null,
  };

  // 1) Analyze the ALREADY-UNLOCKED HTML + JS bundles returned by scanGameServerSide (zero duplicate gate fetch!)
  if (unlockedSources) {
    const src = unlockedSources as UnlockedScanSources;
    const htmlTelemetry = extractInlineTelemetryFromHtml(src.html);
    telemetry = mergeTelemetry(telemetry, htmlTelemetry);

    for (const c of extractTapCandidatesFromSource(
      src.html,
      scan.activeOrigin,
      scan.pageOrigin,
      src.finalUrl,
      src.csrfToken,
    )) {
      pushCandidate(c);
    }

    for (const script of src.scripts) {
      for (const c of extractTapCandidatesFromSource(
        script.text,
        scan.activeOrigin,
        scan.pageOrigin,
        src.finalUrl,
        src.csrfToken,
      )) {
        pushCandidate(c);
      }
    }

    const tracedFromCode = [
      ...Array.from(tapMap.values()),
      ...Array.from(syncMap.values()),
      ...Array.from(refillMap.values()),
    ];
    if (tracedFromCode.length > 0) {
      const sampleList = tracedFromCode
        .slice(0, 6)
        .map((c) => `${c.method} ${c.label}`)
        .join(', ');
      scanLogs.push(
        `✓ Trích xuất được ${tracedFromCode.length} lệnh gọi mạng từ mã game đã mở khóa: ${sampleList}.`,
      );
    } else if (src.gateUnlocked) {
      scanLogs.push(
        `Đã mở khóa trang game (${(src.html.length / 1024).toFixed(1)} KB HTML, ${src.scripts.length} tệp JS) nhưng chưa thấy lệnh fetch/axios Tap rõ ràng — có thể game dùng WebSocket hoặc tên hàm riêng.`,
      );
    }
  }

  // 2) Incorporate endpoints discovered by scanGameServerSide
  const isPhpBackend = effectiveAuthMode.id === 'form-init';

  for (const ep of scan.endpoints) {
    const combined = `${ep.path} ${ep.label || ''} ${ep.bodyTemplate || ''}`;
    if (REFILL_PATH_RE.test(combined)) {
      pushCandidate({
        id: `refill:${ep.method}:${ep.url}`,
        label: ep.label || `Hồi năng lượng (${ep.path})`,
        url: ep.url,
        method: ep.method,
        contentType: ep.contentType || (isPhpBackend ? 'form' : 'json'),
        bodyTemplate: ep.bodyTemplate || (isPhpBackend ? 'initData={{initDataUrl}}&action=refill_energy' : '{}'),
        role: 'refill',
        source: 'scan',
        confidence: ep.ok ? 90 : 75,
      });
    } else if (TAP_PATH_RE.test(combined) || ep.category === 'farm') {
      const isForm = ep.contentType === 'form' || isPhpBackend;
      pushCandidate({
        id: `tap:${ep.method}:${ep.url}`,
        label: ep.label || `Tap (${ep.path})`,
        url: ep.url,
        method: ep.method === 'GET' ? 'POST' : ep.method,
        contentType: isForm ? 'form' : 'json',
        bodyTemplate:
          ep.bodyTemplate ||
          (isForm
            ? 'initData={{initDataUrl}}&action=tap&taps={{taps}}&count={{taps}}'
            : '{"count": {{taps}}, "taps": {{taps}}, "availableTaps": {{energy}}, "timestamp": {{timestamp}}}'),
        role: 'tap',
        source: 'scan',
        confidence: ep.ok ? 92 : 80,
        note: ep.preview ? ep.preview.slice(0, 100) : undefined,
      });
    }

    if (
      ep.ok &&
      ep.isJson &&
      (ep.category === 'profile' || SYNC_PATH_RE.test(ep.path) || ep.id.endsWith('#sync'))
    ) {
      pushCandidate({
        id: `sync:${ep.method}:${ep.url}`,
        label: ep.label || `Đồng bộ (${ep.path})`,
        url: ep.url,
        method: ep.method,
        contentType: ep.contentType || (isPhpBackend ? 'form' : 'json'),
        bodyTemplate: ep.bodyTemplate || '',
        role: 'sync',
        source: 'scan',
        confidence: ep.id.endsWith('#sync') ? 96 : 90,
      });
    }
  }

  // 3) Add smart fallback tap candidates for activeOrigin so user can always auto-probe
  const origin = scan.activeOrigin || scan.pageOrigin;
  if (isPhpBackend) {
    const syncEp = scan.endpoints.find((e) => /\.php(?:$|\?)/i.test(e.url));
    const phpUrl = syncEp?.url || `${origin}/api.php`;
    for (const act of ['tap', 'click', 'do_tap', 'save_tap', 'mine', 'collect']) {
      pushCandidate({
        id: `tap:POST:${phpUrl}#${act}`,
        label: `PHP Tap (action=${act})`,
        url: phpUrl,
        method: 'POST',
        contentType: 'form',
        bodyTemplate: `initData={{initDataUrl}}&action=${act}&taps={{taps}}&count={{taps}}`,
        role: 'tap',
        source: 'common',
        confidence: 55,
      });
    }
  } else {
    const commonTapSpecs: Array<{ path: string; body: string; label: string }> = [
      {
        path: '/api/tap',
        body: '{"count": {{taps}}, "taps": {{taps}}, "availableTaps": {{energy}}, "timestamp": {{timestamp}}}',
        label: '/api/tap',
      },
      {
        path: '/api/clicker/tap',
        body: '{"count": {{taps}}, "availableTaps": {{energy}}, "timestamp": {{timestamp}}}',
        label: '/api/clicker/tap',
      },
      {
        path: '/api/click',
        body: '{"clicks": {{taps}}, "count": {{taps}}, "timestamp": {{timestamp}}}',
        label: '/api/click',
      },
      {
        path: '/api/game/tap',
        body: '{"taps": {{taps}}, "count": {{taps}}, "energy": {{energy}}, "timestamp": {{timestamp}}}',
        label: '/api/game/tap',
      },
      {
        path: '/api/user/tap',
        body: '{"taps": {{taps}}, "count": {{taps}}, "timestamp": {{timestamp}}}',
        label: '/api/user/tap',
      },
      {
        path: '/api/v1/tap',
        body: '{"count": {{taps}}, "taps": {{taps}}, "timestamp": {{timestamp}}}',
        label: '/api/v1/tap',
      },
      {
        path: '/tap',
        body: '{"taps": {{taps}}, "count": {{taps}}}',
        label: '/tap',
      },
    ];
    for (const spec of commonTapSpecs) {
      const fullUrl = `${origin}${spec.path}`;
      pushCandidate({
        id: `tap:POST:${fullUrl}`,
        label: spec.label,
        url: fullUrl,
        method: 'POST',
        contentType: 'json',
        bodyTemplate: spec.body,
        role: 'tap',
        source: 'common',
        confidence: 45,
        note: 'Đường dẫn Tap phổ biến — bấm "Tự dò nút Tap" để kiểm chứng.',
      });
    }
  }

  const tapCandidates = Array.from(tapMap.values())
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 16);
  const syncCandidates = Array.from(syncMap.values())
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 8);
  const refillCandidates = Array.from(refillMap.values())
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 6);

  // 4) Pull live initial telemetry from top sync endpoint
  const recommendedSync = syncCandidates[0] || null;
  if (recommendedSync) {
    try {
      const syncRes = await executeGameRequest({
        url: recommendedSync.url,
        method: recommendedSync.method,
        pageOrigin: scan.pageOrigin,
        initData: params.initData,
        authMode: effectiveAuthMode.id,
        contentType: recommendedSync.contentType,
        jwtToken: effectiveAuthMode.jwtToken,
        cookieHeader: effectiveAuthMode.cookieHeader,
        body: recommendedSync.bodyTemplate || undefined,
      });
      if (syncRes.ok && syncRes.isJson) {
        telemetry = mergeTelemetry(telemetry, extractTapTelemetry(syncRes.json));
        scanLogs.push(
          `✓ Đồng bộ trạng thái Tap: số dư=${telemetry.balance ?? '—'}, năng lượng=${telemetry.energy ?? '—'}/${telemetry.maxEnergy ?? '—'}`,
        );
      }
    } catch {
      // Ignore sync probe error
    }
  }

  const fromCodeCount = tapCandidates.filter((c) => c.source !== 'common').length;
  scanLogs.push(
    `Phát hiện ${tapCandidates.length} ứng viên Tap (${fromCodeCount} từ mã game), ${syncCandidates.length} Sync, ${refillCandidates.length} Hồi năng lượng.`,
  );

  return {
    pageUrl: scan.pageUrl,
    pageOrigin: scan.pageOrigin,
    activeOrigin: scan.activeOrigin,
    authMode: effectiveAuthMode,
    gameProfile: scan.gameProfile,
    telemetry,
    tapCandidates,
    syncCandidates,
    refillCandidates,
    recommendedTap: tapCandidates[0] || null,
    recommendedSync,
    recommendedRefill: refillCandidates[0] || null,
    discoveredEndpoints: scan.endpoints,
    scanLogs,
    scannedAt: Date.now(),
  };
}

export async function executeSingleTapBatch(params: {
  tapUrl: string;
  tapMethod: 'POST' | 'PUT' | 'PATCH' | 'GET';
  tapContentType: 'json' | 'form';
  tapBodyTemplate: string;
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  taps: number;
  currentEnergy: number | null;
  previousBalance: number | null;
}): Promise<SingleTapResult> {
  const safeTaps = Math.min(500, Math.max(1, Math.round(params.taps)));
  const estimatedAfterEnergy =
    params.currentEnergy !== null ? Math.max(0, params.currentEnergy - safeTaps) : 0;

  const renderedBody =
    params.tapMethod === 'GET'
      ? undefined
      : renderTapBody(params.tapBodyTemplate, {
          taps: safeTaps,
          energy: estimatedAfterEnergy,
          initData: params.initData,
        });

  const res = await executeGameRequest({
    url: params.tapUrl,
    method: params.tapMethod,
    pageOrigin: params.pageOrigin,
    initData: params.initData,
    authMode: params.authMode,
    contentType: params.tapContentType,
    jwtToken: params.jwtToken,
    cookieHeader: params.cookieHeader,
    body: renderedBody,
  });

  const telemetry = res.isJson
    ? extractTapTelemetry(res.json)
    : {
        balance: null,
        energy: null,
        maxEnergy: null,
        earnPerTap: null,
        regenPerSec: null,
        refillsLeft: null,
      };

  const combinedMsg = `${res.appMessage || ''} ${res.error || ''} ${res.textPreview.slice(0, 300)}`;
  const energyDepleted =
    EMPTY_ENERGY_RE.test(combinedMsg) || (telemetry.energy !== null && telemetry.energy <= 0);
  const rateLimited = res.status === 429 || RATE_LIMIT_RE.test(combinedMsg);
  const authExpired = res.status === 401 || res.status === 403;

  const earnedDelta =
    params.previousBalance !== null && telemetry.balance !== null
      ? Number((telemetry.balance - params.previousBalance).toFixed(4))
      : null;

  const ok = res.ok && res.appOk && !authExpired;
  const message =
    res.appMessage ||
    res.error ||
    (ok
      ? earnedDelta !== null && earnedDelta > 0
        ? `Tap x${safeTaps} thành công (+${earnedDelta})`
        : `Tap x${safeTaps} thành công (HTTP ${res.status})`
      : `HTTP ${res.status || 'ERR'} · Tap thất bại`);

  return {
    ok,
    status: res.status,
    tapsSent: safeTaps,
    durationMs: res.durationMs,
    message,
    preview: res.textPreview.slice(0, 260),
    telemetry,
    earnedDelta,
    energyDepleted,
    rateLimited,
    authExpired,
  };
}

export async function probeWorkingTapEndpoint(params: {
  candidates: TapEndpointCandidate[];
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  currentEnergy: number | null;
  previousBalance: number | null;
}): Promise<TapProbeResult> {
  const attempts: TapProbeAttempt[] = [];
  let matched: TapEndpointCandidate | null = null;
  let bestTelemetry: TapTelemetry = {
    balance: params.previousBalance,
    energy: params.currentEnergy,
    maxEnergy: null,
    earnPerTap: null,
    regenPerSec: null,
    refillsLeft: null,
  };

  for (const cand of params.candidates.slice(0, 12)) {
    try {
      const res = await executeSingleTapBatch({
        tapUrl: cand.url,
        tapMethod: cand.method,
        tapContentType: cand.contentType,
        tapBodyTemplate: cand.bodyTemplate,
        pageOrigin: params.pageOrigin,
        initData: params.initData,
        authMode: params.authMode,
        jwtToken: params.jwtToken,
        cookieHeader: params.cookieHeader,
        taps: 1,
        currentEnergy: params.currentEnergy,
        previousBalance: params.previousBalance,
      });

      const hasTelemetry =
        res.telemetry.balance !== null || res.telemetry.energy !== null;
      const isHtml = /^\s*<!doctype|^\s*<html/i.test(res.preview);
      const validOk = res.ok && !isHtml;

      attempts.push({
        candidateId: cand.id,
        label: cand.label,
        url: cand.url,
        status: res.status,
        ok: validOk,
        hasTelemetry,
        message: res.message,
        preview: res.preview.slice(0, 160),
      });

      if (validOk) {
        bestTelemetry = mergeTelemetry(bestTelemetry, res.telemetry);
        matched = cand;
        if (hasTelemetry || (res.earnedDelta !== null && res.earnedDelta > 0)) {
          break;
        }
      }
    } catch (err) {
      attempts.push({
        candidateId: cand.id,
        label: cand.label,
        url: cand.url,
        status: 0,
        ok: false,
        hasTelemetry: false,
        message: err instanceof Error ? err.message : 'Lỗi mạng',
        preview: '',
      });
    }
  }

  return {
    matched,
    telemetry: bestTelemetry,
    attempts,
  };
}
