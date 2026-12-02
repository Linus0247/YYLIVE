import { useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckSquare,
  Download,
  ExternalLink,
  Play,
  Plus,
  Radar,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { proxyGameRequest } from '../api';
import type {
  AuthModeId,
  DiscoveredEndpoint,
  GameScanResult,
  GameSessionData,
  ProxyRequestResponse,
} from '../types';

const AUTH_OPTIONS: { id: AuthModeId; label: string }[] = [
  { id: 'form-init', label: 'POST Form (initData trong body)' },
  { id: 'jwt-bearer', label: 'JWT Bearer (đổi token)' },
  { id: 'cookie', label: 'Session Cookie (tự đăng nhập)' },
  { id: 'tma', label: 'Authorization: tma <initData>' },
  { id: 'x-tg-init-data', label: 'X-Telegram-Init-Data' },
  { id: 'x-init-data', label: 'X-Init-Data' },
  { id: 'init-data-hdr', label: 'init-data / X-Tg-Data' },
  { id: 'bearer-init', label: 'Authorization: Bearer <initData>' },
  { id: 'raw-auth', label: 'Authorization: <initData>' },
  { id: 'query-init', label: '?initData=<initData>' },
  { id: 'none', label: 'Không gửi xác thực' },
];

interface ScannerViewProps {
  gameSession: GameSessionData | null;
  scanResult: GameScanResult | null;
  gameProfile: Record<string, string | number>;
  endpoints: DiscoveredEndpoint[];
  authMode: AuthModeId;
  jwtToken: string;
  cookieHeader: string;
  extraApiOrigin: string;
  scanning: boolean;
  onChangeExtraApiOrigin: (val: string) => void;
  onChangeAuthMode: (mode: AuthModeId) => void;
  onChangeJwtToken: (token: string) => void;
  onRunScan: () => void;
  onToggleEndpoint: (id: string) => void;
  onBatchSelectEndpoints: (ids: string[], enabled: boolean) => void;
  onSelectFullTasks: () => void;
  onAddManualEndpoint: (ep: DiscoveredEndpoint) => void;
  onDeleteEndpoint: (id: string) => void;
  onUpdateEndpointBody: (id: string, body: string) => void;
  onUpdateEndpointUrl: (id: string, url: string) => void;
  onEndpointTested: (id: string, response: ProxyRequestResponse) => void;
  onGoSession: () => void;
  onGoAutomation: () => void;
  onLog: (level: 'info' | 'success' | 'warn' | 'error', message: string, detail?: string) => void;
}

export function ScannerView({
  gameSession,
  scanResult,
  gameProfile,
  endpoints,
  authMode,
  jwtToken,
  cookieHeader,
  extraApiOrigin,
  scanning,
  onChangeExtraApiOrigin,
  onChangeAuthMode,
  onChangeJwtToken,
  onRunScan,
  onToggleEndpoint,
  onBatchSelectEndpoints,
  onSelectFullTasks,
  onAddManualEndpoint,
  onDeleteEndpoint,
  onUpdateEndpointBody,
  onUpdateEndpointUrl,
  onEndpointTested,
  onGoSession,
  onGoAutomation,
  onLog,
}: ScannerViewProps) {
  const [activeTab, setActiveTab] = useState<'endpoints' | 'tasks' | 'logs'>('endpoints');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'ok' | 'post' | 'selected'>('all');
  const [testingId, setTestingId] = useState<string | null>(null);
  const [inspected, setInspected] = useState<{
    endpoint: DiscoveredEndpoint;
    response: ProxyRequestResponse;
  } | null>(null);

  // Manual endpoint creator state
  const [showAddForm, setShowAddForm] = useState(false);
  const [manualMethod, setManualMethod] = useState<'GET' | 'POST' | 'PUT'>('POST');
  const [manualPath, setManualPath] = useState('/api/tasks/claim');
  const [manualBody, setManualBody] = useState('{}');

  const filteredEndpoints = useMemo(() => {
    const q = search.trim().toLowerCase();
    return endpoints.filter((ep) => {
      if (filter === 'ok' && !ep.ok) return false;
      if (filter === 'post' && ep.method === 'GET') return false;
      if (filter === 'selected' && !ep.enabled) return false;
      if (q) {
        const hay = `${ep.method} ${ep.path} ${ep.url} ${ep.category} ${ep.preview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [endpoints, search, filter]);

  const selectedCount = useMemo(
    () => endpoints.filter((e) => e.enabled).length,
    [endpoints],
  );
  const workingCount = useMemo(() => endpoints.filter((e) => e.ok).length, [endpoints]);

  async function handleTestEndpoint(ep: DiscoveredEndpoint) {
    if (!gameSession) return;
    setTestingId(ep.id);
    onLog('info', `Thử gọi ${ep.method} ${ep.path} qua máy chủ proxy…`);
    try {
      const response = await proxyGameRequest({
        url: ep.url,
        method: ep.method,
        pageOrigin: gameSession.pageOrigin,
        initData: gameSession.initData,
        authMode,
        contentType: ep.contentType,
        jwtToken: jwtToken || undefined,
        cookieHeader: cookieHeader || undefined,
        body: ep.method !== 'GET' ? ep.bodyTemplate || '{}' : undefined,
      });
      onEndpointTested(ep.id, response);
      setInspected({ endpoint: ep, response });
      const title = ep.label || ep.path;
      if (response.ok && response.appOk) {
        onLog(
          'success',
          `${title} → Thành công (HTTP ${response.status}, ${response.durationMs}ms)`,
          response.appMessage,
        );
      } else if (response.ok && !response.appOk) {
        onLog(
          'warn',
          `${title} → Game từ chối: ${response.appMessage || 'chưa đủ điều kiện'}`,
        );
      } else {
        onLog(
          'warn',
          `${title} → HTTP ${response.status || 'Lỗi mạng'}${
            response.error ? ` (${response.error})` : ''
          }`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Lỗi gọi thử endpoint.';
      onLog('error', `${ep.method} ${ep.path}: ${msg}`);
    } finally {
      setTestingId(null);
    }
  }

  function handleCreateManual(e: React.FormEvent) {
    e.preventDefault();
    if (!gameSession) return;
    const raw = manualPath.trim();
    if (!raw) return;

    const baseOrigin = scanResult?.activeOrigin || gameSession.pageOrigin;
    let url = '';
    let path = raw;
    let origin = baseOrigin;

    if (raw.startsWith('https://')) {
      try {
        const parsed = new URL(raw);
        url = parsed.toString();
        origin = parsed.origin;
        path = parsed.pathname + parsed.search;
      } catch {
        return;
      }
    } else {
      path = raw.startsWith('/') ? raw : `/${raw}`;
      url = `${baseOrigin}${path}`;
    }

    const newEp: DiscoveredEndpoint = {
      id: `manual:${manualMethod}:${url}:${Date.now()}`,
      url,
      origin,
      path,
      method: manualMethod,
      source: 'manual',
      category: 'other',
      status: null,
      ok: false,
      isJson: false,
      durationMs: null,
      preview: 'Endpoint thêm thủ công — bấm Thử gọi để kiểm tra phản hồi thật.',
      sampleKeys: [],
      itemCount: null,
      isTemplate: false,
      suggestedEnabled: true,
      enabled: true,
      bodyTemplate: manualMethod !== 'GET' ? manualBody : undefined,
    };

    onAddManualEndpoint(newEp);
    setShowAddForm(false);
    setManualPath('/api/');
    onLog('info', `Đã thêm đường dẫn thủ công: ${manualMethod} ${path}`);
  }

  function handleExportDump() {
    if (!scanResult) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      pageUrl: scanResult.pageUrl,
      activeOrigin: scanResult.activeOrigin,
      discoveredOrigins: scanResult.discoveredOrigins,
      authMode: { id: authMode, label: scanResult.authMode.label },
      scriptsFound: scanResult.scriptsFound,
      scriptsFetched: scanResult.scriptsFetched,
      endpoints: endpoints.map((e) => ({
        method: e.method,
        url: e.url,
        path: e.path,
        status: e.status,
        ok: e.ok,
        isJson: e.isJson,
        category: e.category,
        enabled: Boolean(e.enabled),
        preview: e.preview,
      })),
      tasksFound: scanResult.tasksFound,
      scanLogs: scanResult.scanLogs,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ran-cute-scan-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (!gameSession) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg px-6 py-12 text-center space-y-3">
        <div className="text-sm font-semibold text-slate-900">Chưa có phiên game để quét</div>
        <p className="text-xs text-slate-500 max-w-md mx-auto">
          Hãy hoàn thành Bước 2 (lấy phiên tự động từ Telegram hoặc nhập trực tiếp URL Mini App) trước khi chạy quét API qua máy chủ proxy.
        </p>
        <button
          type="button"
          onClick={onGoSession}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
        >
          Về Bước 2: Lấy phiên game
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Scanner Control Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Quét mã nguồn & API qua máy chủ Proxy</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Máy chủ tự tải HTML + tệp JS của <span className="font-mono text-slate-700">{gameSession.pageOrigin}</span>, tách đường dẫn API (kể cả tên miền API riêng) và thử xác thực trực tiếp không bị chặn CORS.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onRunScan}
              disabled={scanning}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
            >
              <Radar className={`w-4 h-4 ${scanning ? 'animate-spin' : ''}`} />
              {scanning ? 'Đang quét qua Proxy…' : scanResult ? 'Quét lại game' : 'Bắt đầu quét game'}
            </button>
            {scanResult && (
              <>
                <button
                  type="button"
                  onClick={handleExportDump}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Xuất JSON
                </button>
                <button
                  type="button"
                  onClick={onGoAutomation}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                >
                  Sang Bước 6 ({selectedCount} đã chọn)
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-slate-200">
          <div>
            <label htmlFor="extra-origin" className="block text-xs font-medium text-slate-600 mb-1">
              Máy chủ API riêng (tùy chọn)
            </label>
            <input
              id="extra-origin"
              type="url"
              placeholder="https://api.tenmien.com (để trống để tự dò)"
              value={extraApiOrigin}
              onChange={(e) => onChangeExtraApiOrigin(e.target.value)}
              className="w-full px-3 py-1.5 text-xs font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
            />
          </div>
          <div>
            <label htmlFor="auth-mode-select" className="block text-xs font-medium text-slate-600 mb-1">
              Kiểu xác thực API
            </label>
            <select
              id="auth-mode-select"
              value={authMode}
              onChange={(e) => onChangeAuthMode(e.target.value as AuthModeId)}
              className="w-full px-3 py-1.5 text-xs font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
            >
              {AUTH_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="jwt-override" className="block text-xs font-medium text-slate-600 mb-1">
              JWT Token (tự điền nếu game đổi token)
            </label>
            <input
              id="jwt-override"
              type="text"
              placeholder="Tự động phát hiện hoặc dán JWT thủ công…"
              value={jwtToken}
              onChange={(e) => onChangeJwtToken(e.target.value)}
              className="w-full px-3 py-1.5 text-xs font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
            />
          </div>
        </div>
      </div>

      {/* Loading Skeleton State */}
      {scanning && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 text-xs font-medium text-slate-600">
            Máy chủ đang đọc mã trang game, phân tích tệp JS và kiểm tra phản hồi JSON…
          </div>
          <div className="divide-y divide-slate-200">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="px-5 h-11 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 flex-1">
                  <div className="w-4 h-4 bg-slate-200 rounded" />
                  <div className="w-11 h-4 bg-slate-200 rounded" />
                  <div className="w-48 h-4 bg-slate-200 rounded" />
                </div>
                <div className="w-24 h-4 bg-slate-100 rounded" />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Populated Scan Results */}
      {!scanning && scanResult && (
        <>
          {/* Compact Flat Metric Strip */}
          <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 md:grid-cols-5 divide-y md:divide-y-0 md:divide-x divide-slate-200">
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Trang HTML</div>
              <div className="text-sm font-mono tabular-nums font-semibold mt-0.5 text-slate-900">
                {scanResult.pageReadable ? (
                  <span className="text-emerald-700">HTTP {scanResult.pageStatus}</span>
                ) : (
                  <span className="text-red-600">HTTP {scanResult.pageStatus || 'Lỗi'}</span>
                )}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Tệp JS đã phân tích</div>
              <div className="text-sm font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {scanResult.scriptsFetched}/{scanResult.scriptsFound}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">API trả JSON hợp lệ</div>
              <div className="text-sm font-mono tabular-nums font-semibold text-emerald-700 mt-0.5">
                {workingCount} / {endpoints.length}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Nhiệm vụ trích xuất</div>
              <div className="text-sm font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {scanResult.tasksFound.length}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Máy chủ API chính</div>
              <div className="text-xs font-mono font-medium text-slate-900 mt-1 truncate" title={scanResult.activeOrigin}>
                {scanResult.activeOrigin.replace(/^https:\/\//, '')}
              </div>
            </div>
          </div>

          {/* Live Game Profile Strip (if returned from sync) */}
          {Object.keys(gameProfile).length > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-2.5 border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-700">
                Dữ liệu tài khoản trong game (cập nhật trực tiếp)
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 divide-y md:divide-y-0 md:divide-x divide-slate-200">
                {Object.entries(gameProfile).map(([label, val]) => (
                  <div key={label} className="px-5 py-3">
                    <div className="text-xs text-slate-500">{label}</div>
                    <div className="text-sm font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                      {typeof val === 'number' ? val.toLocaleString('vi-VN') : val}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Main Data Tabs */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div className="flex">
                <button
                  type="button"
                  onClick={() => setActiveTab('endpoints')}
                  className={`px-3.5 py-3 text-xs font-semibold border-b-2 cursor-pointer ${
                    activeTab === 'endpoints'
                      ? 'border-emerald-600 text-slate-900'
                      : 'border-transparent text-slate-500 hover:text-slate-700'
                  }`}
                >
                  Đường dẫn API ({endpoints.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('tasks')}
                  className={`px-3.5 py-3 text-xs font-semibold border-b-2 cursor-pointer ${
                    activeTab === 'tasks'
                      ? 'border-emerald-600 text-slate-900'
                      : 'border-transparent text-slate-500 hover:text-slate-700'
                  }`}
                >
                  Nhiệm vụ tìm thấy ({scanResult.tasksFound.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('logs')}
                  className={`px-3.5 py-3 text-xs font-semibold border-b-2 cursor-pointer ${
                    activeTab === 'logs'
                      ? 'border-emerald-600 text-slate-900'
                      : 'border-transparent text-slate-500 hover:text-slate-700'
                  }`}
                >
                  Nhật ký quét ({scanResult.scanLogs.length})
                </button>
              </div>

              {activeTab === 'endpoints' && (
                <div className="flex flex-wrap items-center gap-2 py-2">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectFullTasks();
                      onLog('info', 'Đã chọn toàn bộ nhiệm vụ & hành động (Full Task).');
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    Chọn full task
                  </button>
                  {selectedCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onBatchSelectEndpoints(
                          endpoints.map((e) => e.id),
                          false,
                        );
                        onLog('info', 'Đã bỏ chọn toàn bộ đường dẫn.');
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" />
                      Bỏ chọn ({selectedCount})
                    </button>
                  )}
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="Lọc đường dẫn…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      className="pl-8 pr-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md w-40 focus:outline-none focus:border-emerald-600"
                    />
                  </div>
                  <select
                    value={filter}
                    onChange={(e) => setFilter(e.target.value as typeof filter)}
                    className="px-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-emerald-600"
                  >
                    <option value="all">Tất cả ({endpoints.length})</option>
                    <option value="ok">Trả JSON ({workingCount})</option>
                    <option value="post">POST / Hành động</option>
                    <option value="selected">Đã chọn chạy ({selectedCount})</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => setShowAddForm((v) => !v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Thêm API
                  </button>
                </div>
              )}

              {activeTab === 'tasks' && scanResult.tasksFound.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 py-2">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectFullTasks();
                      onLog('success', 'Đã tích chọn toàn bộ nhiệm vụ để chạy tự động.');
                      onGoAutomation();
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    Chọn full task & Sang Bước 6
                  </button>
                </div>
              )}
            </div>

            {/* Inline Add Manual Endpoint Form */}
            {activeTab === 'endpoints' && showAddForm && (
              <form
                onSubmit={handleCreateManual}
                className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-end gap-3"
              >
                <div className="w-24">
                  <label className="block text-xs font-medium text-slate-600 mb-1">Phương thức</label>
                  <select
                    value={manualMethod}
                    onChange={(e) => setManualMethod(e.target.value as 'GET' | 'POST' | 'PUT')}
                    className="w-full px-2 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md"
                  >
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                    <option value="PUT">PUT</option>
                  </select>
                </div>
                <div className="flex-1 min-w-[200px]">
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    Đường dẫn hoặc URL HTTPS đầy đủ
                  </label>
                  <input
                    type="text"
                    required
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                    placeholder="/api/tasks/claim hoặc https://api.game.com/v1/claim"
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md"
                  />
                </div>
                {manualMethod !== 'GET' && (
                  <div className="flex-1 min-w-[180px]">
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      JSON Body (hỗ trợ {'{{initData}}'})
                    </label>
                    <input
                      type="text"
                      value={manualBody}
                      onChange={(e) => setManualBody(e.target.value)}
                      placeholder='{"taskId": 1}'
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md"
                    />
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
                  >
                    Lưu
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddForm(false)}
                    className="px-2.5 py-1.5 text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Hủy
                  </button>
                </div>
              </form>
            )}

            {/* Tab 1: Endpoints Data Grid */}
            {activeTab === 'endpoints' && (
              <div className="overflow-x-auto">
                {filteredEndpoints.length === 0 ? (
                  <div className="px-6 py-10 text-center text-xs text-slate-500">
                    Không có đường dẫn nào khớp bộ lọc hiện tại. Bạn có thể xóa bộ lọc hoặc bấm “Thêm API” để nhập đường dẫn thủ công.
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 pl-5 pr-2 w-10">
                          <input
                            type="checkbox"
                            checked={
                              filteredEndpoints.length > 0 &&
                              filteredEndpoints.every((ep) => Boolean(ep.enabled))
                            }
                            onChange={(e) =>
                              onBatchSelectEndpoints(
                                filteredEndpoints.map((ep) => ep.id),
                                e.target.checked,
                              )
                            }
                            title="Chọn / bỏ chọn tất cả dòng đang hiển thị"
                            aria-label="Chọn tất cả dòng đang hiển thị"
                            className="w-3.5 h-3.5 accent-emerald-600 rounded cursor-pointer"
                          />
                        </th>
                        <th className="py-2.5 px-2 w-16">Method</th>
                        <th className="py-2.5 px-3">Đường dẫn</th>
                        <th className="py-2.5 px-3 w-24">Trạng thái</th>
                        <th className="py-2.5 px-3 w-20 text-right">Độ trễ</th>
                        <th className="py-2.5 px-3">Xem nhanh phản hồi</th>
                        <th className="py-2.5 pl-2 pr-5 w-28 text-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 text-xs">
                      {filteredEndpoints.map((ep) => {
                        const isTesting = testingId === ep.id;
                        return (
                          <tr
                            key={ep.id}
                            className="hover:bg-slate-50/80 transition-colors"
                          >
                            <td className="py-2.5 pl-5 pr-2">
                              <input
                                type="checkbox"
                                checked={Boolean(ep.enabled)}
                                onChange={() => onToggleEndpoint(ep.id)}
                                aria-label={`Chọn ${ep.path}`}
                                className="w-3.5 h-3.5 accent-emerald-600 rounded cursor-pointer"
                              />
                            </td>
                            <td className="py-2.5 px-2 font-mono font-semibold">
                              <span
                                className={
                                  ep.method === 'GET'
                                    ? 'text-slate-700'
                                    : 'text-amber-700'
                                }
                              >
                                {ep.method}
                              </span>
                            </td>
                            <td className="py-2.5 px-3">
                              {ep.label && (
                                <div className="text-xs font-semibold text-slate-900 mb-0.5">
                                  {ep.label}
                                </div>
                              )}
                              <div className="font-mono text-slate-700 text-[11px] break-all">
                                {ep.path}
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                {ep.source === 'html-js'
                                  ? 'Từ mã nguồn game'
                                  : ep.source === 'manual'
                                    ? 'Thêm thủ công'
                                    : 'Đường dẫn chuẩn'}
                                {' · '}
                                {ep.contentType === 'form' ? 'Form POST' : ep.category}
                                {ep.itemCount !== null ? ` · ${ep.itemCount} mục` : ''}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 font-mono tabular-nums">
                              {ep.status === null ? (
                                <span className="text-slate-400">Chưa gọi</span>
                              ) : ep.ok ? (
                                <span className="text-emerald-700 font-semibold">
                                  {ep.status} JSON
                                </span>
                              ) : (
                                <span className="text-red-600 font-medium">
                                  {ep.status || 'Lỗi'}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                              {ep.durationMs !== null ? `${ep.durationMs}ms` : '—'}
                            </td>
                            <td className="py-2.5 px-3 max-w-xs">
                              <div className="font-mono text-[11px] text-slate-600 truncate" title={ep.preview}>
                                {ep.preview}
                              </div>
                            </td>
                            <td className="py-2.5 pl-2 pr-5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isTesting}
                                  onClick={() => handleTestEndpoint(ep)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-100 disabled:opacity-50 rounded cursor-pointer"
                                >
                                  <Play className="w-3 h-3" />
                                  {isTesting ? 'Gọi…' : 'Thử gọi'}
                                </button>
                                {ep.source === 'manual' && (
                                  <button
                                    type="button"
                                    onClick={() => onDeleteEndpoint(ep.id)}
                                    title="Xóa đường dẫn này"
                                    className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* Tab 2: Extracted Tasks */}
            {activeTab === 'tasks' && (
              <div className="overflow-x-auto">
                {scanResult.tasksFound.length === 0 ? (
                  <div className="px-6 py-10 text-center text-xs text-slate-500">
                    Chưa trích xuất được danh sách nhiệm vụ tự động từ phản hồi JSON. Bạn có thể bấm “Thử gọi” từng đường dẫn API ở tab đầu để kiểm tra cấu trúc dữ liệu của game.
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 pl-5 pr-3">Tên nhiệm vụ</th>
                        <th className="py-2.5 px-3 w-28 text-right">Phần thưởng</th>
                        <th className="py-2.5 px-3 w-36">Trạng thái</th>
                        <th className="py-2.5 px-3 w-40">Nguồn API</th>
                        <th className="py-2.5 pl-2 pr-5 w-32 text-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 text-xs">
                      {scanResult.tasksFound.map((task) => {
                        const claimTemplate = endpoints.find(
                          (e) => e.method === 'POST' && (e.category === 'claim' || e.category === 'task'),
                        );
                        return (
                          <tr key={task.id} className="hover:bg-slate-50/80">
                            <td className="py-2.5 pl-5 pr-3 font-medium text-slate-900">
                              {task.title}
                              {task.rawId !== undefined && (
                                <span className="ml-2 font-mono text-[11px] text-slate-400">
                                  #{String(task.rawId)}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                              {task.reward || '—'}
                            </td>
                            <td className="py-2.5 px-3 font-medium">
                              <span className={task.completed ? 'text-emerald-700' : 'text-amber-700'}>
                                {task.status}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500">
                              {task.sourcePath}
                            </td>
                            <td className="py-2.5 pl-2 pr-5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                {task.taskUrl && (
                                  <a
                                    href={task.taskUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-100 rounded"
                                  >
                                    Mở kênh
                                    <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                                {!task.completed && task.rawId !== undefined ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const baseOrigin = scanResult.activeOrigin;
                                      const claimEp: DiscoveredEndpoint = task.claimAction
                                        ? {
                                            id: `manual:POST:${task.claimAction.url}:${task.id}:${Date.now()}`,
                                            label: task.title,
                                            url: task.claimAction.url,
                                            origin: baseOrigin,
                                            path: `${task.sourcePath} [${task.title}]`,
                                            method: 'POST',
                                            contentType: task.claimAction.contentType,
                                            source: 'manual',
                                            category: 'claim',
                                            status: null,
                                            ok: false,
                                            isJson: false,
                                            durationMs: null,
                                            preview: task.title,
                                            sampleKeys: [],
                                            itemCount: null,
                                            isTemplate: false,
                                            suggestedEnabled: true,
                                            enabled: true,
                                            bodyTemplate: task.claimAction.bodyTemplate,
                                          }
                                        : (() => {
                                            const rawTemplatePath = claimTemplate?.path || '/api/tasks/claim';
                                            const resolvedPath = rawTemplatePath
                                              .replace(/\$\{[^}]+\}/g, String(task.rawId))
                                              .replace(/:[a-zA-Z0-9_]+/g, String(task.rawId));
                                            return {
                                              id: `manual:POST:${baseOrigin}${resolvedPath}:${task.rawId}:${Date.now()}`,
                                              label: task.title,
                                              url: `${baseOrigin}${resolvedPath}`,
                                              origin: baseOrigin,
                                              path: resolvedPath,
                                              method: 'POST',
                                              contentType: 'json',
                                              source: 'manual',
                                              category: 'claim',
                                              status: null,
                                              ok: false,
                                              isJson: false,
                                              durationMs: null,
                                              preview: `Nhận thưởng nhiệm vụ #${String(task.rawId)}`,
                                              sampleKeys: [],
                                              itemCount: null,
                                              isTemplate: false,
                                              suggestedEnabled: true,
                                              enabled: true,
                                              bodyTemplate: JSON.stringify({
                                                taskId: task.rawId,
                                                task_id: task.rawId,
                                                id: task.rawId,
                                              }),
                                            };
                                          })();
                                      onAddManualEndpoint(claimEp);
                                      setActiveTab('endpoints');
                                      handleTestEndpoint(claimEp);
                                    }}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded cursor-pointer"
                                  >
                                    <Play className="w-3 h-3" />
                                    Thử làm
                                  </button>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* Tab 3: Server Scan Logs */}
            {activeTab === 'logs' && (
              <div className="p-5 bg-slate-50/60 font-mono text-xs text-slate-700 space-y-1.5 max-h-80 overflow-y-auto">
                {scanResult.scanLogs.map((line, i) => (
                  <div key={i} className="leading-relaxed">
                    <span className="text-slate-400 select-none mr-2 tabular-nums">
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    {line}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Live JSON Response Inspector Panel */}
          {inspected && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-900 font-mono truncate">
                    {inspected.endpoint.method} {inspected.endpoint.url}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                    HTTP {inspected.response.status || 'Lỗi'} · {inspected.response.durationMs}ms ·{' '}
                    {inspected.response.contentType || 'không có content-type'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setInspected(null)}
                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                  aria-label="Đóng khung xem phản hồi"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 space-y-2.5">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-xs font-medium text-slate-600 w-20 shrink-0">URL gọi:</span>
                  <input
                    type="url"
                    value={inspected.endpoint.url}
                    onChange={(e) => {
                      const val = e.target.value;
                      onUpdateEndpointUrl(inspected.endpoint.id, val);
                      setInspected((prev) =>
                        prev
                          ? { ...prev, endpoint: { ...prev.endpoint, url: val } }
                          : null,
                      );
                    }}
                    className="flex-1 min-w-[200px] px-2.5 py-1 text-xs font-mono bg-white border border-slate-300 rounded"
                  />
                  <button
                    type="button"
                    disabled={testingId === inspected.endpoint.id}
                    onClick={() => handleTestEndpoint(inspected.endpoint)}
                    className="px-3 py-1 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded cursor-pointer"
                  >
                    {testingId === inspected.endpoint.id ? 'Đang gửi…' : 'Gửi lại'}
                  </button>
                </div>
                {inspected.endpoint.method !== 'GET' && (
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="text-xs font-medium text-slate-600 w-20 shrink-0">JSON Body:</span>
                    <input
                      type="text"
                      value={inspected.endpoint.bodyTemplate || '{}'}
                      onChange={(e) => {
                        const val = e.target.value;
                        onUpdateEndpointBody(inspected.endpoint.id, val);
                        setInspected((prev) =>
                          prev
                            ? { ...prev, endpoint: { ...prev.endpoint, bodyTemplate: val } }
                            : null,
                        );
                      }}
                      className="flex-1 min-w-[200px] px-2.5 py-1 text-xs font-mono bg-white border border-slate-300 rounded"
                    />
                  </div>
                )}
              </div>

              <pre className="p-5 text-xs font-mono text-slate-800 bg-slate-50/50 overflow-x-auto max-h-80 whitespace-pre-wrap break-words">
                {inspected.response.error
                  ? inspected.response.error
                  : inspected.response.isJson
                    ? JSON.stringify(inspected.response.json, null, 2)
                    : inspected.response.textPreview || '(Phản hồi trống)'}
              </pre>
            </div>
          )}
        </>
      )}

      {/* Initial Empty State before first scan */}
      {!scanning && !scanResult && (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-12 text-center space-y-3">
          <div className="text-sm font-semibold text-slate-900">Sẵn sàng quét game qua Proxy</div>
          <p className="text-xs text-slate-500 max-w-lg mx-auto">
            Bấm “Bắt đầu quét game” để máy chủ đọc mã HTML & JS của <span className="font-mono">{gameSession.pageOrigin}</span>, tự động phát hiện kiểu xác thực và liệt kê các API nhiệm vụ hoạt động thật.
          </p>
        </div>
      )}
    </div>
  );
}
