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

export interface TelegramUserSummary {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  phone: string;
}

export interface GameSessionData {
  methodUsed: string;
  botUsername: string;
  appShortName: string;
  pageUrl: string;
  pageOrigin: string;
  initData: string;
  tgUser: {
    id?: number;
    first_name?: string;
    last_name?: string;
    username?: string;
  } | null;
  authDate: number | null;
  fetchedAt: number;
  steps: string[];
}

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
  enabled?: boolean;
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

export type VideoTaskKind = 'video' | 'ads' | 'watch' | 'link';

export interface VideoTaskDef {
  id: string;
  taskId: string | number | null;
  title: string;
  reward?: string;
  kind: VideoTaskKind;
  taskUrl?: string;
  endpointUrl?: string;
  bodyTemplate?: string;
  contentType: 'form' | 'json';
  actions: string[];
  completed: boolean;
  source: 'php-sync' | 'task-list' | 'manual';
  note?: string;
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

export interface TaskCandidate {
  taskId: string | number;
  title?: string;
  url?: string;
  reward?: string;
  videoHint: boolean;
  done: boolean;
  source: 'html' | 'js' | 'sync';
  evidence?: string;
}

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
  gameProfile?: Record<string, string | number>;
  endpoints: DiscoveredEndpoint[];
  tasksFound: DiscoveredTaskItem[];
  videoTasks?: VideoTaskDef[];
  candidates?: TaskCandidate[];
  actions?: string[];
  adBlockIds?: string[];
  scanLogs: string[];
  scannedAt: number;
}

export interface ProxyRequestResponse {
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
}

export type LogLevel = 'info' | 'success' | 'warn' | 'error';

export interface ActivityLog {
  id: string;
  timestamp: number;
  level: LogLevel;
  category: 'telegram' | 'session' | 'scan' | 'auto';
  message: string;
  detail?: string;
}

export type WorkspaceSection =
  | 'connect'
  | 'session'
  | 'scanner'
  | 'video'
  | 'jackpot'
  | 'automation'
  | 'lucky';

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

export interface BgWorkerSnapshot {
  hasWorker: boolean;
  automationRunning: boolean;
  cycleInFlight: boolean;
  intervalMinutes: number;
  autoRefreshSession: boolean;
  adsCycleInAuto: boolean;
  startedAt: number | null;
  expiresAt: number | null;
  endpointCount: number;
  stats: {
    cycles: number;
    successCount: number;
    errorCount: number;
    nextRunAt: number | null;
  };
  gameProfile: Record<string, string | number>;
  completedVideoIds: string[];
  adsCycleRunning: boolean;
  adsCycleResult: AdsCycleResult | null;
  logs: ActivityLog[];
  updatedAt: number;
}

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

export interface TapActivityLog {
  id: string;
  timestamp: number;
  level: LogLevel;
  message: string;
  detail?: string;
}

export interface TapWorkerSnapshot {
  hasWorker: boolean;
  running: boolean;
  status: 'idle' | 'tapping' | 'resting' | 'stopping';
  botUsername: string;
  pageOrigin: string;
  tapUrl: string;
  startedAt: number | null;
  restingUntil: number | null;
  lastTapAt: number | null;
  telemetry: TapTelemetry;
  stats: {
    batchesSent: number;
    totalTaps: number;
    totalEarned: number;
    successCount: number;
    errorCount: number;
    refillsUsed: number;
  };
  configSummary: {
    tapsPerBatch: number;
    delayMs: number;
    minEnergy: number;
    restSeconds: number;
    autoRefill: boolean;
    autoRefreshSession: boolean;
  };
  logs: TapActivityLog[];
  updatedAt: number;
}


