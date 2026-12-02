import type {
  AdsCycleGate,
  AdsCycleResult,
  AuthModeId,
  BgWorkerSnapshot,
  DiscoveredEndpoint,
  GameScanResult,
  GameSessionData,
  ProxyRequestResponse,
  SingleTapResult,
  TapEndpointCandidate,
  TapProbeResult,
  TapScanResult,
  TapTelemetry,
  TapWorkerSnapshot,
  TaskCandidate,
  TaskProbeResult,
  TelegramUserSummary,
  VideoTaskDef,
  VideoTaskRunResult,
} from './types';

async function apiPost<T>(
  path: string,
  body: Record<string, unknown>,
  bearerToken?: string | null,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'fetch',
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify(body),
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload as T;
}

export interface SendCodeResponse {
  token: string;
  phone: string;
  deliveryType: 'app' | 'sms' | 'fragment' | 'email' | 'call' | 'other';
  deliveryLabel: string;
  timeout: number;
}

export async function tgSendCode(
  phone: string,
  oldToken?: string | null,
): Promise<SendCodeResponse> {
  const res = await apiPost<{ ok: true } & SendCodeResponse>(
    '/api/tg/send-code',
    { phone },
    oldToken,
  );
  return {
    token: res.token,
    phone: res.phone,
    deliveryType: res.deliveryType,
    deliveryLabel: res.deliveryLabel,
    timeout: res.timeout,
  };
}

export async function tgResendCode(
  token: string,
): Promise<Omit<SendCodeResponse, 'token'>> {
  const res = await apiPost<{ ok: true } & Omit<SendCodeResponse, 'token'>>(
    '/api/tg/resend-code',
    {},
    token,
  );
  return {
    phone: res.phone,
    deliveryType: res.deliveryType,
    deliveryLabel: res.deliveryLabel,
    timeout: res.timeout,
  };
}

export async function tgQrStart(oldToken?: string | null): Promise<{
  token: string;
  loginUrl: string;
  expiresAt: number;
}> {
  const res = await apiPost<{
    ok: true;
    token: string;
    loginUrl: string;
    expiresAt: number;
  }>('/api/tg/qr/start', {}, oldToken);
  return { token: res.token, loginUrl: res.loginUrl, expiresAt: res.expiresAt };
}

export async function tgQrPoll(token: string): Promise<{
  status: 'pending' | 'need_password' | 'authorized';
  loginUrl?: string;
  expiresAt?: number;
  user?: TelegramUserSummary;
  sessionString?: string;
}> {
  const res = await apiPost<{
    ok: true;
    status: 'pending' | 'need_password' | 'authorized';
    loginUrl?: string;
    expiresAt?: number;
    user?: TelegramUserSummary;
    sessionString?: string;
  }>('/api/tg/qr/poll', {}, token);
  return {
    status: res.status,
    loginUrl: res.loginUrl,
    expiresAt: res.expiresAt,
    user: res.user,
    sessionString: res.sessionString,
  };
}

export async function tgVerifyCode(
  token: string,
  code: string,
): Promise<{
  needPassword: boolean;
  user?: TelegramUserSummary;
  sessionString?: string;
}> {
  const res = await apiPost<{
    ok: true;
    needPassword: boolean;
    user?: TelegramUserSummary;
    sessionString?: string;
  }>('/api/tg/verify-code', { code }, token);
  return {
    needPassword: res.needPassword,
    user: res.user,
    sessionString: res.sessionString,
  };
}

export async function tgVerifyPassword(
  token: string,
  password: string,
): Promise<{
  user: TelegramUserSummary;
  sessionString: string;
}> {
  const res = await apiPost<{
    ok: true;
    user: TelegramUserSummary;
    sessionString: string;
  }>('/api/tg/verify-password', { password }, token);
  return { user: res.user, sessionString: res.sessionString };
}

export async function tgRestoreSession(sessionString: string): Promise<{
  token: string;
  user: TelegramUserSummary;
}> {
  const res = await apiPost<{
    ok: true;
    token: string;
    user: TelegramUserSummary;
  }>('/api/tg/restore', { sessionString });
  return { token: res.token, user: res.user };
}

export async function tgGetMe(): Promise<{
  token: string;
  user: TelegramUserSummary;
} | null> {
  try {
    const res = await fetch('/api/tg/me', {
      method: 'GET',
      credentials: 'include',
      headers: { 'X-Requested-With': 'fetch' },
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean;
      token?: string;
      user?: TelegramUserSummary;
    } | null;
    if (!payload?.ok || !payload.token || !payload.user) return null;
    return { token: payload.token, user: payload.user };
  } catch {
    return null;
  }
}

export async function tgLogout(token: string | null): Promise<void> {
  await apiPost('/api/tg/logout', {}, token).catch(() => {});
}

export async function tgGetGameSession(
  token: string,
  botUsername: string,
  appShortName: string,
): Promise<GameSessionData> {
  const res = await apiPost<{ ok: true; data: GameSessionData }>(
    '/api/tg/game-session',
    { botUsername, appShortName },
    token,
  );
  return res.data;
}

export async function scanGame(params: {
  pageUrl: string;
  initData: string;
  extraApiOrigin?: string;
}): Promise<GameScanResult> {
  const res = await apiPost<{ ok: true; data: GameScanResult }>('/api/game/scan', params);
  return res.data;
}

export async function refreshGameAuthToken(params: {
  exchangeUrl: string;
  pageOrigin: string;
  initData: string;
}): Promise<{ jwtToken?: string; cookieHeader?: string }> {
  const res = await apiPost<{
    ok: true;
    data: { jwtToken?: string; cookieHeader?: string };
  }>('/api/game/refresh-auth', params);
  return res.data;
}

export async function proxyGameRequest(params: {
  url: string;
  method: string;
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  contentType?: 'json' | 'form';
  jwtToken?: string;
  cookieHeader?: string;
  body?: string;
}): Promise<ProxyRequestResponse> {
  const res = await apiPost<{ ok: true; data: ProxyRequestResponse }>(
    '/api/game/request',
    params,
  );
  return res.data;
}

export async function runVideoTaskRequest(params: {
  task: VideoTaskDef;
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  syncUrl?: string;
  syncBody?: string;
  adBlockId?: string;
  watchSeconds?: number;
  openAdLink?: boolean;
  maxAttempts?: number;
}): Promise<VideoTaskRunResult> {
  const res = await apiPost<{ ok: true; data: VideoTaskRunResult }>(
    '/api/game/video-task/run',
    params,
  );
  return res.data;
}

export async function probeTaskCandidatesRequest(params: {
  pageOrigin: string;
  initData: string;
  syncUrl: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  actions: string[];
}): Promise<TaskProbeResult> {
  const res = await apiPost<{ ok: true; data: TaskProbeResult }>(
    '/api/game/tasks/probe',
    params,
  );
  return res.data;
}

export async function runAdsCycleRequest(
  params: {
    pageOrigin: string;
    initData: string;
    authMode: AuthModeId;
    jwtToken?: string;
    cookieHeader?: string;
    syncUrl: string;
    syncBody?: string;
    tasks: VideoTaskDef[];
    gate?: AdsCycleGate;
    cycles?: number;
    watchSeconds?: number;
    openAdLink?: boolean;
  },
  bearerToken?: string | null,
): Promise<AdsCycleResult> {
  const res = await apiPost<{ ok: true; data: AdsCycleResult }>(
    '/api/game/ads-cycle/run',
    params,
    bearerToken,
  );
  return res.data;
}

function buildBgHeaders(
  bgToken?: string | null,
  bearerToken?: string | null,
  isJson = false,
): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'fetch',
  };
  if (isJson) headers['Content-Type'] = 'application/json';
  if (bgToken) headers['X-Bg-Token'] = bgToken;
  if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
  return headers;
}

export async function getBgStatus(bgToken?: string | null): Promise<BgWorkerSnapshot> {
  const res = await fetch('/api/bg/status', {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, false),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as BgWorkerSnapshot;
}

export interface BgAutomationPayload {
  pageOrigin: string;
  initData: string;
  fetchedAt?: number;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  jwtExchangeUrl?: string;
  botUsername?: string;
  appShortName?: string;
  autoRefreshSession: boolean;
  intervalMinutes: number;
  endpoints: Array<
    Pick<
      DiscoveredEndpoint,
      'id' | 'label' | 'url' | 'path' | 'method' | 'contentType' | 'bodyTemplate'
    >
  >;
  syncUrl?: string;
  syncBody?: string;
  videoAutoInCycle: boolean;
  adsCycleInAuto: boolean;
  videoTasks: VideoTaskDef[];
  candidates?: TaskCandidate[];
  discoveredActions?: string[];
  adBlockId?: string;
  watchSeconds?: number;
  openAdLink?: boolean;
  gate?: AdsCycleGate;
  adsCycles?: number;
}

export async function startBgAutomation(
  body: BgAutomationPayload,
  bearerToken?: string | null,
  bgToken?: string | null,
): Promise<{ workerToken: string; data: BgWorkerSnapshot }> {
  const res = await fetch('/api/bg/automation/start', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, bearerToken, true),
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return {
    workerToken: payload.workerToken as string,
    data: payload.data as BgWorkerSnapshot,
  };
}

export async function runBgAutomationOnce(
  body: BgAutomationPayload,
  bearerToken?: string | null,
  bgToken?: string | null,
): Promise<{ workerToken: string; data: BgWorkerSnapshot }> {
  const res = await fetch('/api/bg/automation/run-once', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, bearerToken, true),
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return {
    workerToken: payload.workerToken as string,
    data: payload.data as BgWorkerSnapshot,
  };
}

export async function stopBgAutomation(bgToken?: string | null): Promise<BgWorkerSnapshot> {
  const res = await fetch('/api/bg/automation/stop', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, true),
    body: '{}',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as BgWorkerSnapshot;
}

export async function startBgAdsCycle(
  body: {
    pageOrigin: string;
    initData: string;
    authMode: AuthModeId;
    jwtToken?: string;
    cookieHeader?: string;
    syncUrl: string;
    syncBody?: string;
    tasks: VideoTaskDef[];
    candidates?: TaskCandidate[];
    discoveredActions?: string[];
    adBlockId?: string;
    gate?: AdsCycleGate;
    cycles?: number;
    watchSeconds?: number;
    openAdLink?: boolean;
  },
  bearerToken?: string | null,
  bgToken?: string | null,
): Promise<{ workerToken: string; data: BgWorkerSnapshot }> {
  const res = await fetch('/api/bg/ads-cycle/start', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, bearerToken, true),
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return {
    workerToken: payload.workerToken as string,
    data: payload.data as BgWorkerSnapshot,
  };
}

export async function stopBgAdsCycle(bgToken?: string | null): Promise<BgWorkerSnapshot> {
  const res = await fetch('/api/bg/ads-cycle/stop', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, true),
    body: '{}',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as BgWorkerSnapshot;
}

export async function clearBgLogs(bgToken?: string | null): Promise<BgWorkerSnapshot> {
  const res = await fetch('/api/bg/logs/clear', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, true),
    body: '{}',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as BgWorkerSnapshot;
}

// --- Bot #2: Lucky Money Tap APIs ---
export async function luckyScanGame(params: {
  pageUrl: string;
  initData: string;
  extraApiOrigin?: string;
}): Promise<TapScanResult> {
  const res = await apiPost<{ ok: true; data: TapScanResult }>('/api/lucky/scan', params);
  return res.data;
}

export async function luckyProbeTap(params: {
  candidates: TapEndpointCandidate[];
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  currentEnergy: number | null;
  previousBalance: number | null;
}): Promise<TapProbeResult> {
  const res = await apiPost<{ ok: true; data: TapProbeResult }>('/api/lucky/probe-tap', params);
  return res.data;
}

export async function luckyTapOnce(params: {
  pageOrigin: string;
  initData: string;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  tapUrl: string;
  tapMethod: 'POST' | 'PUT' | 'PATCH' | 'GET';
  tapContentType: 'json' | 'form';
  tapBodyTemplate: string;
  taps: number;
  currentEnergy: number | null;
  previousBalance: number | null;
}): Promise<SingleTapResult> {
  const res = await apiPost<{ ok: true; data: SingleTapResult }>('/api/lucky/tap-once', params);
  return res.data;
}

export interface LuckyBgStartPayload {
  botUsername: string;
  appShortName: string;
  pageOrigin: string;
  initData: string;
  fetchedAt?: number;
  authMode: AuthModeId;
  jwtToken?: string;
  cookieHeader?: string;
  jwtExchangeUrl?: string;
  autoRefreshSession: boolean;
  tapUrl: string;
  tapMethod: 'POST' | 'PUT' | 'PATCH' | 'GET';
  tapContentType: 'json' | 'form';
  tapBodyTemplate: string;
  syncUrl?: string;
  syncMethod?: 'GET' | 'POST';
  syncContentType?: 'json' | 'form';
  syncBody?: string;
  refillUrl?: string;
  refillMethod?: 'POST' | 'PUT' | 'GET';
  refillContentType?: 'json' | 'form';
  refillBody?: string;
  autoRefill: boolean;
  tapsPerBatch: number;
  delayMs: number;
  minEnergy: number;
  restSeconds: number;
  initialTelemetry?: TapTelemetry;
}

export async function getLuckyBgStatus(bgToken?: string | null): Promise<TapWorkerSnapshot> {
  const res = await fetch('/api/lucky/bg/status', {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, false),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as TapWorkerSnapshot;
}

export async function startLuckyBgTap(
  body: LuckyBgStartPayload,
  bearerToken?: string | null,
  bgToken?: string | null,
): Promise<{ workerToken: string; data: TapWorkerSnapshot }> {
  const res = await fetch('/api/lucky/bg/start', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, bearerToken, true),
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return {
    workerToken: payload.workerToken as string,
    data: payload.data as TapWorkerSnapshot,
  };
}

export async function stopLuckyBgTap(bgToken?: string | null): Promise<TapWorkerSnapshot> {
  const res = await fetch('/api/lucky/bg/stop', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, true),
    body: '{}',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as TapWorkerSnapshot;
}

export async function clearLuckyBgLogs(bgToken?: string | null): Promise<TapWorkerSnapshot> {
  const res = await fetch('/api/lucky/bg/logs/clear', {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildBgHeaders(bgToken, null, true),
    body: '{}',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.ok) {
    throw new Error(payload?.error || `Lỗi máy chủ (HTTP ${res.status})`);
  }
  return payload.data as TapWorkerSnapshot;
}


