/**
 * Nhận diện nhiệm vụ một cách "mù cấu trúc".
 * ------------------------------------------------------------------
 * Bản cũ chỉ đọc đúng 2 khuôn: <div class="task-title">…<span id="task-prog-N">
 * và biến `dailyTaskUrls`. Game đổi giao diện (tab Video render kiểu khác,
 * hoặc danh sách nhiệm vụ do JS dựng) là mất sạch nhiệm vụ video.
 *
 * Module này quét HTML + JS + phản hồi sync để nhặt MỌI taskId xuất hiện,
 * kèm tiêu đề gần nhất, và đánh dấu task nào nằm trong vùng "video/quảng cáo".
 */

export interface TaskCandidate {
  taskId: string | number;
  title?: string;
  url?: string;
  reward?: string;
  /** Nằm trong vùng/khu nhiệm vụ video — quảng cáo */
  videoHint: boolean;
  done: boolean;
  source: 'html' | 'js' | 'sync';
  evidence?: string;
}

export interface TracedActionTask {
  key: string;
  title: string;
  kind: 'ads' | 'video';
  taskId: string | number;
  action: string;
  endpointPath?: string;
  bodyTemplate?: string;
  taskUrl?: string;
  evidence: string;
}

const VIDEO_WORD_RE =
  /(video|vid[ée]o|qu[ảa]ng\s*c[áa]o|quang\s*cao|adsgram|monetag|rewarded|watch[_\s-]?ad|xem\s*clip|\bads?\b|\badv\b|bonus|th[ưởu][ởo]ng\s*th[êe]m|th[àa]nh\s*t[íi]ch\s*ph[ụu]|nhi[ệe]m\s*v[ụu]\s*[ẩa]n|ads[345])/i;

const TASK_WORD_RE = /(task|quest|mission|nhi[ệe]m\s*v[ụu]|video|ads|reward|bonus|ki[ếe]m\s*th[êe]m)/i;

const VIDEO_MAP_NAME_RE = /(video|ads|reward|watch|bonus)/i;
const TASK_MAP_NAME_RE = /(task|quest|mission|nhiemvu|nhiem_vu)/i;

/** Giới hạn số lượng để không phình bộ nhớ khi bundle JS rất lớn. */
const MAX_CANDIDATES = 400;

const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(input: string): string {
  return input
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITY_MAP[m.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ');
}

function stripTags(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTitle(raw?: string): string | undefined {
  if (!raw) return undefined;
  let title = stripTags(raw.replace(/<[^<>]*$/, ' '))
    .replace(/^[\s:•·\-–—|>»]+/, '')
    .replace(/[\s:•·\-–—|<«]+$/, '')
    .replace(/\(\s*$/, '')
    .trim();
  if (title.length < 2) return undefined;
  // Chuỗi còn dấu hiệu code (thẻ dở, biến, hàm) → không phải tiêu đề
  if (/[<>{}=;]|=>|\$\(|function\s|window\.|document\.|console\./i.test(title)) {
    return undefined;
  }
  if (title.length > 120) title = `${title.slice(0, 117)}…`;
  return title;
}

function normalizeId(raw: string): string | number {
  const trimmed = raw.trim();
  if (/^\d{1,12}$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    return Number.isFinite(num) ? num : trimmed;
  }
  return trimmed;
}

function addCandidate(
  sink: Map<string, TaskCandidate>,
  candidate: TaskCandidate,
): void {
  if (sink.size >= MAX_CANDIDATES) return;
  const key = String(candidate.taskId).trim();
  if (!key || key === '0') return;

  const existing = sink.get(key);
  if (!existing) {
    sink.set(key, candidate);
    return;
  }
  if (!existing.title && candidate.title) existing.title = candidate.title;
  if (!existing.url && candidate.url) existing.url = candidate.url;
  if (!existing.evidence && candidate.evidence) existing.evidence = candidate.evidence;
  if (candidate.videoHint) existing.videoHint = true;
  if (candidate.done) existing.done = true;
  if (existing.source === 'sync' && candidate.source !== 'sync') existing.source = candidate.source;
}

/** Lấy đoạn chữ ngay trước một vị trí — dùng cho kiểu "tiêu đề + số nhiệm vụ". */
function nearestTextBefore(code: string, index: number): string | undefined {
  const window = code.slice(Math.max(0, index - 320), index).replace(/<[^<>]*$/, ' ');
  const lastGt = window.lastIndexOf('>');
  if (lastGt >= 0) {
    const tail = window.slice(lastGt + 1);
    if (!tail.includes('<')) {
      const direct = cleanTitle(tail);
      if (direct) return direct;
    }
  }
  // Không đoán mò: hàng trước có thể là một nhiệm vụ khác.
  return undefined;
}

/** Tiêu đề nằm sau vị trí (markup đặt nhãn phía sau id). */
function nearestTextAfter(code: string, index: number): string | undefined {
  const raw = code.slice(index, Math.min(code.length, index + 400));
  const tagEnd = raw.indexOf('>');
  if (tagEnd < 0) return undefined;
  const afterTag = raw.slice(tagEnd + 1);
  const closing = afterTag.indexOf('</');
  const inner = closing >= 0 ? afterTag.slice(0, closing) : afterTag.slice(0, 200);
  return cleanTitle(inner);
}

/** Tiêu đề trong cùng một object literal JS: { id: 201, title: "…" } */
/** URL trong cùng object literal — tránh vơ nhầm link của nhiệm vụ bên cạnh. */
function readUrlInObject(code: string, index: number): string | undefined {
  const objectStart = code.lastIndexOf('{', index);
  if (objectStart < 0) return undefined;
  const endRaw = code.indexOf('}', index);
  const end = endRaw > 0 ? endRaw : Math.min(code.length, index + 260);
  const scope = code.slice(objectStart, Math.min(end + 1, code.length));
  const match = scope.match(
    /(?:url|link|href|target|ad_?url|task_?url)\s*[:=]\s*["'`]([^"'`]{4,400})["'`]/i,
  );
  // Có object nhưng không khai báo url → coi như "không có", tránh vơ link hàng xóm
  return match?.[1] ?? '';
}

function readDeclaredType(code: string, index: number): string | undefined {
  // Chỉ đọc thẻ đang chứa taskId, không lấn sang hàng nhiệm vụ bên cạnh
  const tagStartRaw = code.lastIndexOf('<', index);
  const tagStart = tagStartRaw >= 0 ? tagStartRaw : index;
  const tagEndRaw = code.indexOf('>', index);
  const tagEnd = tagEndRaw >= 0 ? tagEndRaw : Math.min(code.length, index + 200);
  const scope = code.slice(tagStart, tagEnd);
  return scope.match(/data-(?:type|kind|category)\s*=\s*["']([^"']{2,24})["']/i)?.[1];
}

function computeVideoHint(
  code: string,
  index: number,
  title: string | undefined,
  declaredType: string | undefined,
): boolean {
  if (declaredType) return VIDEO_WORD_RE.test(declaredType);
  if (title && /(kênh|channel|tham gia|join|group|nhóm|mời|invite|theo dõi)/i.test(title)) {
    return false;
  }
  return looksVideoAt(code, index) || Boolean(title && VIDEO_WORD_RE.test(title));
}

function readTitleInObject(code: string, index: number): string | undefined {
  const objectStart = Math.max(code.lastIndexOf('{', index), 0);
  const objectEndRaw = code.indexOf('}', index);
  const objectEnd = objectEndRaw > 0 ? objectEndRaw : Math.min(code.length, index + 260);
  const scope = code.slice(Math.min(objectStart, index), Math.min(objectEnd + 1, index + 320));
  const match = scope.match(
    /(?:title|name|label|text|description|desc|task_name)\s*[:=]\s*["'`]([^"'`]{2,140})["'`]/i,
  );
  return cleanTitle(match?.[1]);
}

function looksVideoAt(code: string, index: number, span = 450): boolean {
  const start = Math.max(0, index - span);
  const end = Math.min(code.length, index + span);
  return VIDEO_WORD_RE.test(code.slice(start, end));
}

function resolveUrl(raw: string | undefined, baseUrl: string): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return undefined;
  }
}

function readUrlNear(code: string, index: number): string | undefined {
  const window = code.slice(Math.max(0, index - 260), Math.min(code.length, index + 320));
  const match = window.match(
    /(?:url|link|href|target|ad_?url|task_?url)\s*[:=]\s*["'`]([^"'`]{4,400})["'`]/i,
  );
  return match?.[1];
}

function readTitleNear(code: string, index: number): string | undefined {
  const window = code.slice(Math.max(0, index - 260), Math.min(code.length, index + 320));
  const match = window.match(
    /(?:title|name|label|text|description|desc|task_name)\s*[:=]\s*["'`]([^"'`]{2,140})["'`]/i,
  );
  return cleanTitle(match?.[1]);
}

/** id:url hoặc id:title trong object literal kiểu `dailyTaskUrls = { 1: "https://…" }` */
function collectObjectMaps(
  code: string,
  baseUrl: string,
  sink: Map<string, TaskCandidate>,
): void {
  const mapRegex = /(?:const|let|var)\s+([A-Za-z0-9_$]{2,60})\s*=\s*\{([\s\S]{0,8000}?)\}\s*[;\n]/g;
  let m: RegExpExecArray | null;
  while ((m = mapRegex.exec(code)) !== null) {
    const name = m[1];
    if (!TASK_WORD_RE.test(name) && !VIDEO_MAP_NAME_RE.test(name) && !TASK_MAP_NAME_RE.test(name)) {
      continue;
    }
    const body = m[2];
    const base = m.index;
    const nameIsVideo = VIDEO_MAP_NAME_RE.test(name);
    const nameIsTitle =
      /(title|name|label|text|desc)/i.test(name) && !/(url|link)/i.test(name);

    const pairRegex =
      /(\d{1,12}|["'][a-zA-Z0-9_-]{1,24}["'])\s*:\s*["']([^"']{1,400})["']/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRegex.exec(body)) !== null) {
      const rawId = pm[1].replace(/["']/g, '');
      const value = pm[2];
      const isUrl = /^https?:\/\//i.test(value);
      if (!isUrl && !nameIsTitle) continue;
      const id = normalizeId(rawId);
      addCandidate(sink, {
        taskId: id,
        url: isUrl ? resolveUrl(value, baseUrl) : undefined,
        title: isUrl ? undefined : cleanTitle(value),
        videoHint: nameIsVideo || VIDEO_WORD_RE.test(value) || VIDEO_WORD_RE.test(name),
        done: false,
        source: 'js',
        evidence: `JS map ${name}`,
      });
    }
  }
}

/** Quét toàn bộ HTML/JS đang có để nhặt taskId + tiêu đề + link. */
export function collectTaskCandidates(
  code: string,
  baseUrl: string,
  sink: Map<string, TaskCandidate>,
): void {
  if (!code) return;

  const handle = (rawId: string, index: number, evidence: string): void => {
    const id = normalizeId(rawId);
    const key = String(id).trim();
    if (!key || key === '0') return;

    const inObject = readTitleInObject(code, index);
    const before = inObject ? undefined : nearestTextBefore(code, index);
    const after = inObject || before ? undefined : nearestTextAfter(code, index);
    const title = cleanTitle(inObject || before || after);
    const objectUrl = readUrlInObject(code, index);
    const rawUrl = objectUrl !== undefined ? objectUrl : readUrlNear(code, index);
    const videoHint = computeVideoHint(code, index, title, readDeclaredType(code, index));

    addCandidate(sink, {
      taskId: id,
      title,
      url: resolveUrl(rawUrl, baseUrl),
      videoHint,
      done: false,
      source: /task-prog-|data-task|id=["']task/i.test(evidence) ? 'html' : 'js',
      evidence,
    });
  };

  const patterns: Array<{ re: RegExp; label: string; requireTaskWord?: boolean }> = [
    { re: /task-prog-(\d{1,12})/gi, label: 'task-prog' },
    { re: /(?:ads?|video)[-_]?prog[-_]?(\d{1,4})/gi, label: 'ads-video-prog' },
    { re: /data-task-?id\s*=\s*["']?([a-zA-Z0-9_-]{1,32})/gi, label: 'data-task-id' },
    { re: /data-(?:id|item)\s*=\s*["']?(\d{1,12})/gi, label: 'data-id', requireTaskWord: true },
    { re: /(?<![a-zA-Z0-9_-])id\s*=\s*["'](?:task|quest|mission)[-_]?(?:item[-_])?(\d{1,12})["']/gi, label: 'element-id' },
    {
      re: /\b(?:doTask|claimTask|completeTask|finishTask|watchAd|watchAds|watchVideo|doVideoTask|claimAd|claimAds|showAd|showAds|openAd|startTask|openTask)\s*\(\s*["']?([a-zA-Z0-9_-]{1,32})["']?/gi,
      label: 'js-call',
    },
    { re: /\btaskId\s*[:=]\s*["']?(\d{1,12})/gi, label: 'taskId', requireTaskWord: true },
    { re: /\btask_id\s*[:=]\s*["']?(\d{1,12})/gi, label: 'task_id', requireTaskWord: true },
    { re: /action=(?:do_task|do_video_task|watch_ad|watch_ads|watch_video|complete_task|claim_task)[^"'`<>]{0,160}?taskId=([a-zA-Z0-9_-]{1,32})/gi, label: 'form-body' },
    { re: /\btaskId=(\d{1,12})/gi, label: 'query', requireTaskWord: true },
  ];

  for (const { re, label, requireTaskWord } of patterns) {
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(code)) !== null) {
      guard += 1;
      if (guard > 1500) break;
      if (requireTaskWord) {
        const start = Math.max(0, m.index - 220);
        const context = code.slice(start, Math.min(code.length, m.index + 220));
        if (!TASK_WORD_RE.test(context)) continue;
      }
      handle(m[1], m.index, label);
    }
  }

  // Tiêu đề khai báo rời: { id: 8, title: 'Xem video…' } — hai thứ tự đều được
  const inlineRegexes: RegExp[] = [
    /\{[^{}]{0,320}?(?:title|name|label)\s*:\s*["'`]([^"'`]{3,140})["'`][^{}]{0,240}?(?:taskId|task_id|id)\s*:\s*["']?(\d{1,12})/gi,
    /\{[^{}]{0,320}?(?:taskId|task_id|id)\s*:\s*["']?(\d{1,12})["']?[^{}]{0,240}?(?:title|name|label)\s*:\s*["'`]([^"'`]{3,140})["'`]/gi,
  ];
  inlineRegexes.forEach((re, idx) => {
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(code)) !== null) {
      guard += 1;
      if (guard > 800) break;
      const title = cleanTitle(idx === 0 ? m[1] : m[2]);
      const id = normalizeId(idx === 0 ? m[2] : m[1]);
      if (!title) continue;
      const objectUrl = readUrlInObject(code, m.index);
      const rawUrl = objectUrl !== undefined ? objectUrl : readUrlNear(code, m.index);
      addCandidate(sink, {
        taskId: id,
        title,
        url: resolveUrl(rawUrl, baseUrl),
        videoHint: computeVideoHint(code, m.index, title, undefined),
        done: false,
        source: 'js',
        evidence: 'inline-object',
      });
    }
  });

  collectObjectMaps(code, baseUrl, sink);
}

function unwrapData(parsed: unknown): Record<string, unknown> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const rec = parsed as Record<string, unknown>;
  for (const key of ['data', 'result', 'payload', 'response']) {
    const inner = rec[key];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>;
    }
  }
  return rec;
}

/**
 * Phản hồi action=sync có cờ task_<id>_done_today cho từng nhiệm vụ.
 * Task nào có cờ mà không nằm trong bảng nhiệm vụ kênh → rất có thể là nhiệm vụ video.
 */
export function collectTaskIdsFromSync(
  parsed: unknown,
  sink: Map<string, TaskCandidate>,
): void {
  const data = unwrapData(parsed);
  const flagRe = /^task_(\d{1,12})_(?:done_today|done|is_done|completed|claimed)$/i;
  const adsVideoKeyRe =
    /^(bonus_?ads?|bonus|ads?|video|watch_?ads?|watch_?video)[_-]?(\d{1,2})(?:[_-](done(?:_today)?|is_done|completed|claimed|watched|count|today))?$/i;
  const ads3AchRe = /^(?:claim_)?ads3_ach(?:_(?:done|claimed|today))?$/i;

  for (const [key, value] of Object.entries(data)) {
    const match = key.match(flagRe);
    if (match) {
      const done = value === 1 || value === '1' || value === true;
      addCandidate(sink, {
        taskId: Number.parseInt(match[1], 10),
        done,
        videoHint: false,
        source: 'sync',
        evidence: `cờ ${key}`,
      });
      continue;
    }

    if (ads3AchRe.test(key)) {
      const done = value === 1 || value === '1' || value === true || value === 'true';
      addCandidate(sink, {
        taskId: 'claim_ads3_ach',
        title: 'Bonus thành tích Ads 3 (claim_ads3_ach)',
        done,
        videoHint: true,
        source: 'sync',
        evidence: `cờ sync ${key}`,
      });
      continue;
    }

    const avMatch = key.match(adsVideoKeyRe);
    if (avMatch) {
      const rawKind = avMatch[1].toLowerCase();
      const slot = avMatch[2];
      const suffix = (avMatch[3] || '').toLowerCase();
      const isVideo = rawKind.includes('video');
      const isBonus = rawKind.includes('bonus');
      const id = isBonus ? `bonus_${slot}` : `${isVideo ? 'video' : 'ads'}_${slot}`;
      const title = isBonus
        ? `Bonus Ads ${slot}`
        : isVideo
          ? `Xem Video ${slot}`
          : `Xem Ads ${slot}`;

      // Nếu là biến đếm (count/today), kiểm tra xem có limit/max tương ứng không
      let done = false;
      if (suffix === 'count' || suffix === 'today' || suffix === 'watched') {
        const numVal = Number(value);
        const maxVal = Number(
          data[`${avMatch[1]}_${slot}_max`] ??
            data[`${avMatch[1]}${slot}_max`] ??
            data[`${avMatch[1]}_${slot}_limit`] ??
            data[`${avMatch[1]}${slot}_limit`] ??
            NaN,
        );
        if (Number.isFinite(maxVal) && maxVal > 0 && Number.isFinite(numVal)) {
          done = numVal >= maxVal;
        } else {
          done = false;
        }
      } else {
        done = value === 1 || value === '1' || value === true || value === 'true';
      }

      addCandidate(sink, {
        taskId: id,
        title,
        done,
        videoHint: true,
        source: 'sync',
        evidence: `cờ sync ${key}`,
      });
    }
  }
}

function extractBalancedBlock(code: string, openBraceIndex: number, maxLen = 8000): string {
  if (openBraceIndex < 0 || code[openBraceIndex] !== '{') return '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  const limit = Math.min(code.length, openBraceIndex + maxLen);

  for (let i = openBraceIndex; i < limit; i++) {
    const ch = code[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(openBraceIndex, i + 1);
    }
  }
  return code.slice(openBraceIndex, limit);
}

interface ParsedJsFunc {
  name: string;
  params: string[];
  body: string;
}

function indexJsFunctions(code: string): Map<string, ParsedJsFunc> {
  const funcs = new Map<string, ParsedJsFunc>();
  const fnRe =
    /(?:async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]{1,60})\s*\(([^)]{0,160})\)\s*\{/g;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = fnRe.exec(code)) !== null) {
    guard += 1;
    if (guard > 600) break;
    const name = m[1];
    const params = m[2]
      .split(',')
      .map((p) => p.split('=')[0].trim())
      .filter(Boolean);
    const braceIdx = m.index + m[0].length - 1;
    const body = extractBalancedBlock(code, braceIdx);
    funcs.set(name, { name, params, body });
  }

  const arrowRe =
    /(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]{1,60})\s*=\s*(?:async\s*)?\(([^)]{0,160})\)\s*=>\s*\{/g;
  guard = 0;
  while ((m = arrowRe.exec(code)) !== null) {
    guard += 1;
    if (guard > 600) break;
    const name = m[1];
    if (funcs.has(name)) continue;
    const params = m[2]
      .split(',')
      .map((p) => p.split('=')[0].trim())
      .filter(Boolean);
    const braceIdx = m.index + m[0].length - 1;
    const body = extractBalancedBlock(code, braceIdx);
    funcs.set(name, { name, params, body });
  }
  return funcs;
}

function splitCallArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      cur += ch;
      if (ch === quote && raw[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stripQuotes(s: string): string {
  return s.trim().replace(/^["'`]|["'`]$/g, '').trim();
}

function resolveSimpleExpr(expr: string, env: Record<string, string>): string {
  const trimmed = expr.trim();
  if (!trimmed) return '';
  if (/^["'][^"']*["']$/.test(trimmed)) return stripQuotes(trimmed);
  if (/^\d+$/.test(trimmed)) return trimmed;
  if (trimmed in env) return env[trimmed];
  // Template literal: `watch_ads_${id}`
  if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).replace(/\$\{\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\}/g, (_, k) => env[k] ?? '');
  }
  // String concatenation: 'watch_ads_' + id
  if (trimmed.includes('+')) {
    return trimmed
      .split('+')
      .map((part) => resolveSimpleExpr(part, env))
      .join('');
  }
  return '';
}

function buildSyncServerBody(
  syncFn: ParsedJsFunc | undefined,
  action: string,
  extraArgs: string[],
): string {
  // Mặc định chuẩn của save_score.php: syncServer(action, sellAmount, taskId, url, wallet)
  let sellAmount = '0';
  let taskId = '0';
  let url = '';
  let wallet = '';

  if (syncFn && syncFn.params.length >= 2) {
    syncFn.params.slice(1).forEach((paramName, idx) => {
      const val = extraArgs[idx] ?? '';
      if (!val) return;
      const lower = paramName.toLowerCase();
      if (lower.includes('task') || lower === 'id' || lower === 'tid') taskId = val;
      else if (lower.includes('url') || lower.includes('link')) url = val;
      else if (lower.includes('wallet')) wallet = val;
      else if (lower.includes('amount') || lower.includes('sell') || lower.includes('milestone')) {
        sellAmount = val;
      } else if (idx === 0 && /^\d+$/.test(val)) {
        // Nếu tham số thứ 2 là số (nhiều game viết syncServer(action, taskId))
        taskId = val;
      }
    });
  } else if (extraArgs.length === 1 && extraArgs[0]) {
    taskId = extraArgs[0];
  } else if (extraArgs.length >= 2) {
    sellAmount = extraArgs[0] || '0';
    taskId = extraArgs[1] || '0';
    url = extraArgs[2] || '';
    wallet = extraArgs[3] || '';
  }

  return `initData={{initDataUrl}}&startParam=&action=${encodeURIComponent(action)}&sellAmount=${encodeURIComponent(sellAmount)}&taskId=${encodeURIComponent(taskId)}&url=${encodeURIComponent(url)}&wallet=${encodeURIComponent(wallet)}`;
}

const ADS_VIDEO_LABEL_RE =
  /(?:xem\s*(?:ads?|qu[ảa]ng\s*c[áa]o|video|clip)|(?:ads?|video|bonus)\s*(?:ads?\s*)?(?:#|s[ốo]\s*)?[1-9]|bonus(?:\s*ads?)?|th[ưởu][ởo]ng\s*th[êe]m|th[àa]nh\s*t[íi]ch\s*ph[ụu]|monetag|adsgram|rewarded|watch[_\s-]?(?:ads?|video))/i;

const ADS_VIDEO_ACTION_RE =
  /(?:ads?|video|watch|clip|monetag|adsgram|reward|bonus|quangcao)/i;

const SKIP_TRACED_ACTION_RE =
  /^(?:sync|login|auth|spin_jackpot|do_checkin|withdraw|sell|buy|wallet|claim_achievement|bxh|leaderboard|get_tasks|task_list)$/i;

/**
 * Dò ngược từ nút HTML (onclick="watchAds(1)", onclick="watchVideo2()", onclick="doBonus(3)"...) vào thân hàm JS
 * để lấy chính xác endpoint PHP, tên action và payload cho các nhiệm vụ Xem Ads 1/2, Xem Video 1/2, Bonus 3/4/5.
 */
export function extractTracedAdsVideoTasks(
  code: string,
  defaultSyncPath: string | null,
): TracedActionTask[] {
  if (!code) return [];
  const funcs = indexJsFunctions(code);
  const syncFn = funcs.get('syncServer');
  const out = new Map<string, TracedActionTask>();
  const rewardOwnedTaskIds = new Set<string>();

  const register = (item: TracedActionTask): void => {
    if (!item.action || SKIP_TRACED_ACTION_RE.test(item.action)) return;
    const tidStr = String(item.taskId ?? '').trim();
    if (!tidStr || tidStr.includes('${') || tidStr.includes('}')) return;
    if (
      rewardOwnedTaskIds.has(tidStr) &&
      !/reward\.php/i.test(item.endpointPath || '')
    ) {
      return;
    }
    if (
      rewardOwnedTaskIds.size > 0 &&
      /reward\.php/i.test(item.endpointPath || '') &&
      !rewardOwnedTaskIds.has(tidStr)
    ) {
      return;
    }
    if (!out.has(item.key)) {
      out.set(item.key, item);
    }
  };

  const deriveTracedTaskId = (
    action: string,
    rawTid: string,
    isVideo: boolean,
    titleHint: string,
  ): string | number => {
    const cleanTid = rawTid.trim();
    const lowerAct = action.toLowerCase();
    if (lowerAct === 'claim_ads3_ach') return 'claim_ads3_ach';
    if (lowerAct === 'do_task' || lowerAct === 'reward' || lowerAct === 'bonus_step') {
      if (cleanTid && cleanTid !== '0') return normalizeId(cleanTid);
      return action;
    }
    const isBonus = /bonus/i.test(`${titleHint} ${action}`);
    const numFromAction = /(\d+)$/.exec(action)?.[1];
    const numFromTitle = /(?:bonus(?:\s*ads?)?|ads?|qu[ảa]ng\s*c[áa]o|vid[ée]?o|clip)\s*#?\s*(\d+)\b/i.exec(titleHint)?.[1];
    const numFromTid = /^\d+$/.test(cleanTid) && cleanTid !== '0' ? cleanTid : undefined;
    const slotNum = numFromAction || numFromTitle || numFromTid;
    if (slotNum) {
      if (isBonus) return `bonus_${slotNum}`;
      return `${isVideo ? 'video' : 'ads'}_${slotNum}`;
    }
    return action;
  };

  const inspectBodyForCalls = (
    body: string,
    env: Record<string, string>,
    titleHint: string,
    evidence: string,
    depth: number,
  ): void => {
    if (!body || depth > 2) return;

    // 1) syncServer(action, ...args)
    const syncCallRe = /syncServer\s*\(([^()]{1,260})\)/g;
    let m: RegExpExecArray | null;
    while ((m = syncCallRe.exec(body)) !== null) {
      const args = splitCallArgs(m[1]).map((a) => resolveSimpleExpr(a, env));
      const action = args[0] || '';
      if (!action || SKIP_TRACED_ACTION_RE.test(action)) continue;
      const extraArgs = args.slice(1);
      const nonEmptyExtra = extraArgs.find((a) => a && a !== '0') || '';
      const rawTid = nonEmptyExtra || env[Object.keys(env)[0] || ''] || '';
      const isVideo = /video|clip/i.test(`${titleHint} ${action}`);
      const taskId = deriveTracedTaskId(action, rawTid, isVideo, titleHint);
      const key = `${action}:${taskId}`;
      register({
        key,
        title: titleHint || `Nhiệm vụ ${isVideo ? 'Video' : 'Ads'} (${action}${nonEmptyExtra ? ` #${nonEmptyExtra}` : ''})`,
        kind: isVideo ? 'video' : 'ads',
        taskId,
        action,
        endpointPath: defaultSyncPath || undefined,
        bodyTemplate: buildSyncServerBody(syncFn, action, extraArgs),
        evidence,
      });
    }

    // 2) Direct fetch('something.php', { ... body: ... })
    const fetchRe = /fetch\s*\(\s*["'`]([^"'`]+\.php(?:\?[^"'`]*)?)["'`]\s*,\s*\{([\s\S]{0,600}?)\}\s*\)/gi;
    while ((m = fetchRe.exec(body)) !== null) {
      const phpPath = m[1];
      const opts = m[2];
      const actMatch =
        opts.match(/action=([a-zA-Z0-9_${}-]{2,48})/) ||
        opts.match(/["']?action["']?\s*[:=]\s*["'`]([^"'`]{2,48})["'`]/);
      const rawAction = actMatch ? resolveSimpleExpr(actMatch[1].startsWith('`') ? actMatch[1] : `\`${actMatch[1]}\``, env) : '';
      const action = rawAction || phpPath.replace(/^.*\/|\.php.*$/gi, '');
      if (!action || SKIP_TRACED_ACTION_RE.test(action)) continue;
      const tidMatch = opts.match(/taskId=([a-zA-Z0-9_${}-]{1,32})/);
      const resolvedTid = tidMatch
        ? resolveSimpleExpr(`\`${tidMatch[1]}\``, env)
        : env[Object.keys(env)[0] || ''] || '';
      const isVideo = /video|clip/i.test(`${titleHint} ${action} ${phpPath}`);
      const taskId = deriveTracedTaskId(action, resolvedTid, isVideo, titleHint);
      const normalizedPath = phpPath.startsWith('/') ? phpPath : `/${phpPath.replace(/^\.\//, '')}`;
      const key = `${normalizedPath}:${action}:${taskId}`;
      const isDirectRewardPhp = !rawAction && /reward\.php/i.test(phpPath);
      const stepMatch = opts.match(/step=([a-zA-Z0-9_${}-]{2,24})/);
      const bodyTemplate = isDirectRewardPhp
        ? stepMatch
          ? `initData={{initDataUrl}}&taskId=${encodeURIComponent(resolvedTid || '0')}&step=start`
          : `initData={{initDataUrl}}&taskId=${encodeURIComponent(resolvedTid || '0')}`
        : `initData={{initDataUrl}}&startParam=&action=${encodeURIComponent(action)}&sellAmount=0&taskId=${encodeURIComponent(resolvedTid || '0')}&url=&wallet=`;
      register({
        key,
        title: titleHint || `Nhiệm vụ ${isVideo ? 'Video' : 'Ads'} (${action})`,
        kind: isVideo ? 'video' : 'ads',
        taskId,
        action,
        endpointPath: normalizedPath,
        bodyTemplate,
        evidence,
      });
    }

    // 3) Follow 1 level of helper call inside onclick handler (e.g. showAd().then(() => claimAdsReward(1)))
    if (depth < 2) {
      const helperRe = /\b([a-zA-Z_$][a-zA-Z0-9_$]{2,50})\s*\(([^()]{0,120})\)/g;
      let hm: RegExpExecArray | null;
      while ((hm = helperRe.exec(body)) !== null) {
        const helperName = hm[1];
        if (helperName === 'syncServer' || helperName === 'fetch') continue;
        const helperFn = funcs.get(helperName);
        if (!helperFn) continue;
        const callArgs = splitCallArgs(hm[2]).map((a) => resolveSimpleExpr(a, env));
        if (
          rewardOwnedTaskIds.size > 0 &&
          /^(?:watchAdsgramTask|claimAdsReward)$/i.test(helperName)
        ) {
          const targetTid = String(callArgs[0] || env.taskId || '').trim();
          if (targetTid && !rewardOwnedTaskIds.has(targetTid)) {
            continue;
          }
        }
        const nextEnv: Record<string, string> = { ...env };
        helperFn.params.forEach((p, idx) => {
          if (callArgs[idx]) nextEnv[p] = callArgs[idx];
        });
        inspectBodyForCalls(helperFn.body, nextEnv, titleHint, `${evidence} -> ${helperName}()`, depth + 1);
      }
    }
  };

  // Helper: tìm nhãn gần nút bấm nhất (ưu tiên nhãn cuối cùng ngay trước nút, rồi tới chữ bên trong chính nút)
  const findClosestTitle = (index: number, fnName: string): string => {
    const before = code.slice(Math.max(0, index - 540), index);
    const afterBtn = code.slice(index, Math.min(code.length, index + 180));
    const btnTextMatch = afterBtn.match(/>([^<]{2,80})<\/(?:button|a|div|span)/i);
    const btnText = cleanTitle(btnTextMatch?.[1]);

    const findLastMatch = (text: string, re: RegExp): string | undefined => {
      let last: string | undefined;
      let mm: RegExpExecArray | null;
      while ((mm = re.exec(text)) !== null) {
        const cleaned = cleanTitle(mm[1].replace(/<span[^>]*class=["'][^"']*note[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, ''));
        if (cleaned) last = cleaned;
      }
      return last;
    };

    const lastTaskTitleDiv = findLastMatch(
      before,
      /<div[^>]*class=["'][^"']*task-title[^"']*["'][^>]*>([\s\S]{2,320}?)<\/div>/gi,
    );
    if (lastTaskTitleDiv && ADS_VIDEO_LABEL_RE.test(lastTaskTitleDiv)) return lastTaskTitleDiv;

    const lastClassTitle = findLastMatch(
      before,
      /<(?:div|span|h[1-6]|p|strong|b)[^>]*class=["'][^"']*title[^"']*["'][^>]*>([\s\S]{2,260}?)<\/(?:div|span|h[1-6]|p|strong|b)>/gi,
    );
    if (lastClassTitle && ADS_VIDEO_LABEL_RE.test(lastClassTitle)) return lastClassTitle;

    const lastLabelBefore = findLastMatch(
      before,
      /((?:Xem\s*(?:Ads?|Qu[ảa]ng\s*c[áa]o|Video|Clip)[^<\n]{0,40})|(?:Bonus(?:\s*Ads?)?|Ads?|Video)\s*(?:#|s[ốo]\s*)?[1-9][^<\n]{0,30}|Bonus\s*Ads?[^<\n]{0,30})/gi,
    );
    if (lastLabelBefore) return lastLabelBefore;

    if (btnText && ADS_VIDEO_LABEL_RE.test(btnText)) return btnText;
    if (lastClassTitle) return lastClassTitle;
    return fnName;
  };

  // 0) Phát hiện cụm reward.php trước (Ads 1-2 = 15/16, Ads 3-4-5 = 17/19/20, Bonus Ads 3-4-5 = 21)
  // để không bị cắt bởi giới hạn số lượng hoặc bị ghi đè bởi nhánh save_score.php của watchVideoTask()
  const rewardPhpMatch = code.match(/fetch\s*\(\s*["']([^"']*reward\.php[^"']*)["']/i);
  if (rewardPhpMatch) {
    const rawRewardPath = rewardPhpMatch[1];
    const rewardEndpoint = rawRewardPath.startsWith('/')
      ? rawRewardPath
      : `/${rawRewardPath.replace(/^\.\//, '')}`;

    // 0A) Các task Adsgram reward/interstitial chuyển hướng sang watchAdsgramTask / claimAdsReward (vd: 15, 16)
    const redirectRe = /taskId\s*===?\s*(\d+)\s*(?:\|\|\s*taskId\s*===?\s*(\d+))?\s*\)\s*return\s+watchAdsgramTask/gi;
    let rm: RegExpExecArray | null;
    let adsgramIdx = 0;
    while ((rm = redirectRe.exec(code)) !== null) {
      for (const rawId of [rm[1], rm[2]]) {
        if (!rawId) continue;
        const idNum = Number(rawId);
        if (!Number.isFinite(idNum) || idNum <= 0) continue;
        adsgramIdx += 1;
        const btnPos = code.indexOf(`watchVideoTask(${idNum})`);
        const detectedTitle =
          btnPos >= 0 ? findClosestTitle(btnPos, `Xem Ads ${adsgramIdx}`) : `Xem Ads ${adsgramIdx}`;
        rewardOwnedTaskIds.add(String(idNum));
        register({
          key: `${rewardEndpoint}:reward:${idNum}`,
          title: detectedTitle,
          kind: 'ads',
          taskId: idNum,
          action: 'reward',
          endpointPath: rewardEndpoint,
          bodyTemplate: `initData={{initDataUrl}}&taskId=${idNum}`,
          evidence: `watchAdsgramTask(${idNum}) → ${rewardEndpoint}`,
        });
      }
    }

    // 0B) Các thẻ <adsgram-task id="adsgram-task-<id>"> và AG_TASK_IDS (vd: 17 = Ads 3, 19 = Ads 4, 20 = Ads 5)
    const agNamesMap = new Map<number, string>();
    const agNamesBlock = /AG_NAMES\s*=\s*\{([^}]{1,240})\}/.exec(code);
    if (agNamesBlock) {
      const pairRe = /(\d+)\s*:\s*['"]([^'"]{1,40})['"]/g;
      let pm: RegExpExecArray | null;
      while ((pm = pairRe.exec(agNamesBlock[1])) !== null) {
        agNamesMap.set(Number(pm[1]), pm[2].trim());
      }
    }

    const agIds = new Set<number>();
    const agElRe = /<adsgram-task[^>]+id=["']adsgram-task-(\d+)["']/gi;
    let agm: RegExpExecArray | null;
    while ((agm = agElRe.exec(code)) !== null) {
      const idNum = Number(agm[1]);
      if (Number.isFinite(idNum) && idNum > 0) agIds.add(idNum);
    }
    const agArrM = /AG_TASK_IDS\s*=\s*\[([0-9,\s]+)\]/.exec(code);
    if (agArrM) {
      for (const piece of agArrM[1].split(',')) {
        const idNum = Number(piece.trim());
        if (Number.isFinite(idNum) && idNum > 0) agIds.add(idNum);
      }
    }

    for (const idNum of agIds) {
      const friendly = agNamesMap.get(idNum);
      const title = friendly ? `Xem ${friendly}` : `Xem Ads #${idNum}`;
      rewardOwnedTaskIds.add(String(idNum));
      register({
        key: `${rewardEndpoint}:reward:${idNum}`,
        title,
        kind: 'ads',
        taskId: idNum,
        action: 'reward',
        endpointPath: rewardEndpoint,
        bodyTemplate: `initData={{initDataUrl}}&taskId=${idNum}`,
        evidence: `adsgram-task-${idNum} → ${rewardEndpoint}`,
      });
    }

    // 0C) Bonus Ads 3-4-5 hai bước (bonusPost('start') -> bonusPost('claim') trên reward.php)
    const bonusPostM = /taskId=(\d+)&step=/i.exec(code);
    if (bonusPostM) {
      const bonusTid = Number(bonusPostM[1]);
      const bonusLinkM = /BONUS_LINK\s*=\s*['"](https?:\/\/[^'"]+)['"]/i.exec(code);
      if (Number.isFinite(bonusTid) && bonusTid > 0) {
        rewardOwnedTaskIds.add(String(bonusTid));
        register({
          key: `${rewardEndpoint}:bonus_step:${bonusTid}`,
          title: 'Bonus Ads 3-4-5 (mở khóa cụm Ads 3/4/5)',
          kind: 'ads',
          taskId: bonusTid,
          action: 'bonus_step',
          taskUrl: bonusLinkM?.[1],
          endpointPath: rewardEndpoint,
          bodyTemplate: `initData={{initDataUrl}}&taskId=${bonusTid}&step=start`,
          evidence: `doBonusAds() → ${rewardEndpoint} (start/claim)`,
        });
      }
    }
  }

  // A) Quét toàn bộ onclick="fn(args)" trong HTML liên quan tới Ads / Video
  const onclickRe = /onclick\s*=\s*["']\s*([a-zA-Z_$][a-zA-Z0-9_$]{1,60})\s*\(([^)"']{0,160})\)[^"']*["']/gi;
  let om: RegExpExecArray | null;
  let guard = 0;
  while ((om = onclickRe.exec(code)) !== null) {
    guard += 1;
    if (guard > 400) break;
    const fnName = om[1];
    const rawArgs = om[2];
    if (rawArgs.includes('${') || rawArgs.includes('}')) continue;
    const around = code.slice(Math.max(0, om.index - 280), Math.min(code.length, om.index + 180));
    const looksRelevant = ADS_VIDEO_LABEL_RE.test(around) || ADS_VIDEO_ACTION_RE.test(fnName);
    if (!looksRelevant) continue;

    const titleHint = findClosestTitle(om.index, fnName);

    const parsedArgs = splitCallArgs(rawArgs).map(stripQuotes);
    const targetFn = funcs.get(fnName);

    if (fnName === 'syncServer' && parsedArgs[0]) {
      const action = parsedArgs[0];
      const extraArgs = parsedArgs.slice(1);
      const rawTid = extraArgs.find((a) => a && a !== '0') || '';
      const isVideo = /video|clip/i.test(`${titleHint} ${action}`);
      const taskId = deriveTracedTaskId(action, rawTid, isVideo, titleHint);
      register({
        key: `${action}:${taskId}`,
        title: titleHint,
        kind: isVideo ? 'video' : 'ads',
        taskId,
        action,
        endpointPath: defaultSyncPath || undefined,
        bodyTemplate: buildSyncServerBody(syncFn, action, extraArgs),
        evidence: `onclick=syncServer(${rawArgs})`,
      });
      continue;
    }

    if (targetFn) {
      const env: Record<string, string> = {};
      targetFn.params.forEach((p, idx) => {
        if (parsedArgs[idx] !== undefined) env[p] = parsedArgs[idx];
      });
      inspectBodyForCalls(
        targetFn.body,
        env,
        titleHint,
        `onclick=${fnName}(${rawArgs})`,
        0,
      );
    }
  }

  // B) Quét trực tiếp mọi lời gọi syncServer('ads_action', ...) trong JS
  const directSyncRe = /syncServer\s*\(\s*["']([a-zA-Z0-9_-]{2,48})["'](?:\s*,\s*([^()]{0,160}))?\)/g;
  let dm: RegExpExecArray | null;
  while ((dm = directSyncRe.exec(code)) !== null) {
    const action = dm[1];
    if (SKIP_TRACED_ACTION_RE.test(action)) continue;
    if (!ADS_VIDEO_ACTION_RE.test(action)) continue;
    const extraArgs = dm[2] ? splitCallArgs(dm[2]).map((a) => resolveSimpleExpr(a, {})) : [];
    const nonEmptyExtra = extraArgs.find((a) => a && a !== '0') || '';
    const isVideo = /video|clip/i.test(action);
    const slotMatch = action.match(/(\d+)$/) || (nonEmptyExtra.match(/^(\d+)$/) ?? null);
    const prettyTitle = isVideo
      ? slotMatch
        ? `Xem Video ${slotMatch[1]} (${action})`
        : `Xem Video (${action})`
      : slotMatch
        ? `Xem Ads ${slotMatch[1]} (${action})`
        : `Xem Ads (${action})`;
    const taskId = deriveTracedTaskId(action, nonEmptyExtra, isVideo, prettyTitle);
    register({
      key: `${action}:${taskId}`,
      title: prettyTitle,
      kind: isVideo ? 'video' : 'ads',
      taskId,
      action,
      endpointPath: defaultSyncPath || undefined,
      bodyTemplate: buildSyncServerBody(syncFn, action, extraArgs),
      evidence: `JS syncServer('${action}')`,
    });
  }

  return Array.from(out.values()).slice(0, 80);
}

/** Dùng khi bộ dò server trả về danh sách nhiệm vụ (JSON) mà trang không hiển thị. */
export function collectFromJsonPayload(
  parsed: unknown,
  baseUrl: string,
  sink: Map<string, TaskCandidate>,
  depth = 0,
): void {
  if (depth > 4 || parsed === null || parsed === undefined) return;

  if (Array.isArray(parsed)) {
    for (const item of parsed.slice(0, 200)) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const rawId =
          rec.taskId ?? rec.task_id ?? rec.id ?? rec.tid ?? rec.task;
        const titleRaw =
          rec.title ?? rec.name ?? rec.label ?? rec.task_name ?? rec.taskName ?? rec.description;
        if (
          (typeof rawId === 'string' || typeof rawId === 'number') &&
          typeof titleRaw === 'string' &&
          titleRaw.trim()
        ) {
          const urlRaw = rec.url ?? rec.link ?? rec.task_url ?? rec.taskUrl ?? rec.target;
          const typeRaw = rec.type ?? rec.kind ?? rec.category ?? rec.task_type;
          const title = cleanTitle(titleRaw);
          const url = resolveUrl(
            typeof urlRaw === 'string' ? urlRaw : undefined,
            baseUrl,
          );
          addCandidate(sink, {
            taskId: normalizeId(String(rawId)),
            title,
            url,
            reward:
              typeof rec.reward === 'number' || typeof rec.reward === 'string'
                ? String(rec.reward)
                : undefined,
            videoHint:
              (typeof typeRaw === 'string' && VIDEO_WORD_RE.test(typeRaw)) ||
              (title ? VIDEO_WORD_RE.test(title) : false) ||
              (url ? VIDEO_WORD_RE.test(url) : false),
            done: Boolean(
              rec.completed === true ||
                rec.done === true ||
                rec.claimed === true ||
                rec.is_completed === true,
            ),
            source: 'sync',
            evidence: 'API danh sách nhiệm vụ',
          });
        }
      }
    }
    return;
  }

  if (typeof parsed === 'object') {
    for (const value of Object.values(parsed as Record<string, unknown>)) {
      if (value && typeof value === 'object') {
        collectFromJsonPayload(value, baseUrl, sink, depth + 1);
      }
    }
  }
}
