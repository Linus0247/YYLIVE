import { useMemo, useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import type { ActivityLog, DiscoveredEndpoint, LogLevel } from '../types';

interface AutomationViewProps {
  selectedEndpoints: DiscoveredEndpoint[];
  bgEndpointCount: number;
  gameProfile: Record<string, string | number>;
  hasTelegramAuth: boolean;
  isRunning: boolean;
  cycleInFlight: boolean;
  bgStartedAt: number | null;
  canRunBg: boolean;
  intervalMinutes: number;
  autoRefreshSession: boolean;
  adsCycleInAuto: boolean;
  hasSyncEndpoint: boolean;
  stats: {
    cycles: number;
    successCount: number;
    errorCount: number;
    nextRunAt: number | null;
  };
  countdownText: string;
  logs: ActivityLog[];
  onChangeInterval: (mins: number) => void;
  onToggleAutoRefresh: (enabled: boolean) => void;
  onToggleAdsCycleInAuto: (enabled: boolean) => void;
  onStart: () => void;
  onStop: () => void;
  onRunOnce: () => void;
  onClearLogs: () => void;
  onGoScanner: () => void;
}

export function AutomationView({
  selectedEndpoints,
  bgEndpointCount,
  gameProfile,
  hasTelegramAuth,
  isRunning,
  cycleInFlight,
  bgStartedAt,
  canRunBg,
  intervalMinutes,
  autoRefreshSession,
  adsCycleInAuto,
  hasSyncEndpoint,
  stats,
  countdownText,
  logs,
  onChangeInterval,
  onToggleAutoRefresh,
  onToggleAdsCycleInAuto,
  onStart,
  onStop,
  onRunOnce,
  onClearLogs,
  onGoScanner,
}: AutomationViewProps) {
  const [levelFilter, setLevelFilter] = useState<'all' | LogLevel>('all');
  const [logSearch, setLogSearch] = useState('');
  const [copied, setCopied] = useState(false);
  const [copiedPing, setCopiedPing] = useState(false);

  const keepAliveUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/api/ping` : '/api/ping';

  async function handleCopyPingUrl() {
    try {
      await navigator.clipboard.writeText(keepAliveUrl);
      setCopiedPing(true);
      setTimeout(() => setCopiedPing(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  }

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter((item) => {
      if (levelFilter !== 'all' && item.level !== levelFilter) return false;
      if (q) {
        const hay = `${item.message} ${item.detail || ''} ${item.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [logs, levelFilter, logSearch]);

  async function handleCopyLogs() {
    const text = filteredLogs
      .map((l) => {
        const t = new Date(l.timestamp).toLocaleTimeString('vi-VN');
        return `${t} [${l.level.toUpperCase()}] ${l.message}${l.detail ? ` — ${l.detail}` : ''}`;
      })
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  }

  const queuedCount = selectedEndpoints.length > 0 ? selectedEndpoints.length : bgEndpointCount;

  return (
    <div className="space-y-6">
      {/* Background Mode Banner */}
      {isRunning && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 flex items-start gap-3">
          <Cloud className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <div className="text-xs text-emerald-900 space-y-0.5">
            <div className="font-semibold">
              Đang chạy nền trên máy chủ — không cần treo tab
            </div>
            <div className="text-emerald-800/90">
              Bạn có thể thoát tab, khoá màn hình hoặc chuyển sang ứng dụng khác; tiến trình vẫn tiếp tục tự động chạy
              {bgStartedAt ? ` (bắt đầu lúc ${new Date(bgStartedAt).toLocaleTimeString('vi-VN')})` : ''}. Khi quay lại, trang sẽ tự đồng bộ trạng thái và nhật ký mới nhất.
            </div>
          </div>
        </div>
      )}

      {/* Automation Control Panel */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Bộ chạy tự động chạy nền trên máy chủ</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Thực thi tuần tự API, nhiệm vụ video và cụm Ads/Bonus ngay trên máy chủ — thoát tab hoặc dùng app khác vẫn chạy liên tục.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!isRunning ? (
              <button
                type="button"
                disabled={!canRunBg}
                onClick={onStart}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
              >
                <Play className="w-4 h-4" />
                Bắt đầu chạy nền
              </button>
            ) : (
              <button
                type="button"
                onClick={onStop}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors cursor-pointer"
              >
                <Square className="w-4 h-4" />
                Dừng chạy nền
              </button>
            )}
            <button
              type="button"
              disabled={!canRunBg || cycleInFlight}
              onClick={onRunOnce}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md cursor-pointer"
            >
              {cycleInFlight ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              {cycleInFlight ? 'Đang chạy lượt…' : 'Chạy 1 lượt ngay'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-200">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-700">Chu kỳ lặp lại</div>
              <div className="text-[11px] text-slate-500">Khoảng nghỉ giữa mỗi lượt chạy nền</div>
            </div>
            <select
              value={intervalMinutes}
              disabled={isRunning}
              onChange={(e) => onChangeInterval(Number(e.target.value))}
              className="px-3 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md disabled:opacity-60"
            >
              <option value={1}>1 phút</option>
              <option value={3}>3 phút</option>
              <option value={5}>5 phút</option>
              <option value={10}>10 phút</option>
              <option value={15}>15 phút</option>
              <option value={30}>30 phút</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-700">Tự làm mới phiên mỗi 20 phút</div>
              <div className="text-[11px] text-slate-500">
                {hasTelegramAuth
                  ? 'Máy chủ tự giữ initData luôn mới bằng tài khoản Telegram'
                  : 'Cần kết nối Telegram ở Bước 1 để bật tính năng này'}
              </div>
            </div>
            <input
              type="checkbox"
              checked={autoRefreshSession && hasTelegramAuth}
              disabled={!hasTelegramAuth || isRunning}
              onChange={(e) => onToggleAutoRefresh(e.target.checked)}
              aria-label="Tự làm mới phiên game"
              className="w-4 h-4 accent-emerald-600 cursor-pointer disabled:opacity-40"
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-slate-700">Chạy kèm cụm Ads 1-2 + Bonus 3-4-5</div>
              <div className="text-[11px] text-slate-500">
                {hasSyncEndpoint
                  ? 'Tự mở khoá và nhận thưởng cụm Ads + Bonus mỗi chu kỳ'
                  : 'Cần quét game ở Bước 3 để tìm endpoint đồng bộ'}
              </div>
            </div>
            <input
              type="checkbox"
              checked={adsCycleInAuto && hasSyncEndpoint}
              disabled={!hasSyncEndpoint || isRunning}
              onChange={(e) => onToggleAdsCycleInAuto(e.target.checked)}
              aria-label="Chạy kèm cụm Ads và Bonus mỗi chu kỳ"
              className="w-4 h-4 accent-emerald-600 cursor-pointer disabled:opacity-40"
            />
          </div>
        </div>
      </div>

      {/* 24/7 Keep-Alive (Không cần VPS) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Chạy liên tục 24/7 không cần VPS (tắt web / tắt điện thoại vẫn chạy)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Tiến trình chạy nền đã tự lưu cấu hình mã hóa trên máy chủ và tự khôi phục khi khởi động lại.
              Để máy chủ miễn phí (Render / Koyeb / Cloud Run) không bao giờ ngủ đông khi bạn đóng trình duyệt, hãy đặt ping tự động vào link dưới đây:
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void handleCopyPingUrl();
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 hover:bg-slate-100 rounded-md cursor-pointer shrink-0"
          >
            {copiedPing ? (
              <Check className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            {copiedPing ? 'Đã sao chép' : 'Sao chép link Ping'}
          </button>
        </div>

        <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-md font-mono text-xs text-slate-800 break-all">
          {keepAliveUrl}
        </div>

        <ol className="text-xs text-slate-600 space-y-1 list-decimal list-inside">
          <li>Bật <span className="font-medium text-slate-800">Tự làm mới phiên mỗi 20 phút</span> rồi bấm <span className="font-medium text-slate-800">Bắt đầu chạy nền</span>.</li>
          <li>Vào <span className="font-mono text-slate-800">cron-job.org</span> hoặc <span className="font-mono text-slate-800">uptimerobot.com</span> (miễn phí), tạo lịch gọi <span className="font-mono text-slate-800">GET</span> vào link Ping ở trên mỗi <span className="font-medium text-slate-800">5 phút</span>.</li>
          <li>Đóng tab hoặc tắt ứng dụng thoải mái — máy chủ luôn thức 24/7, tự gia hạn <span className="font-mono">initData</span> và tự chạy lại ngay cả khi host restart.</li>
        </ol>
      </div>

      {/* Live Game Profile Progress */}
      {Object.keys(gameProfile).length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-2.5 border-b border-slate-200 bg-slate-50/70 text-xs font-semibold text-slate-700">
            Tiến độ tài khoản trong game (tự cập nhật sau mỗi lượt)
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

      {/* Live Metrics Strip */}
      <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 md:grid-cols-4 divide-y md:divide-y-0 md:divide-x divide-slate-200">
        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Đường dẫn đang xếp hàng</div>
          <div className="text-base font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
            {queuedCount}
          </div>
        </div>
        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Tổng lượt đã chạy</div>
          <div className="text-base font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
            {stats.cycles}
          </div>
        </div>
        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Thành công / Lỗi</div>
          <div className="text-base font-mono tabular-nums font-semibold mt-0.5">
            <span className="text-emerald-700">{stats.successCount}</span>
            <span className="text-slate-300 mx-1">/</span>
            <span className={stats.errorCount > 0 ? 'text-red-600' : 'text-slate-500'}>
              {stats.errorCount}
            </span>
          </div>
        </div>
        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Trạng thái lịch chạy</div>
          <div className="text-sm font-mono tabular-nums font-semibold mt-1">
            {cycleInFlight ? (
              <span className="text-emerald-700">Đang thực thi trên máy chủ…</span>
            ) : isRunning ? (
              <span className="text-emerald-700">{countdownText || 'Đang chạy nền…'}</span>
            ) : (
              <span className="text-slate-500">Đang tạm dừng</span>
            )}
          </div>
        </div>
      </div>

      {/* Selected Endpoints Queue Preview */}
      {selectedEndpoints.length === 0 && !isRunning ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-8 text-center space-y-2.5">
          <div className="text-sm font-medium text-slate-900">
            {canRunBg
              ? 'Chưa chọn đường dẫn API riêng (vẫn có thể chạy nền nhiệm vụ Video / Ads)'
              : 'Chưa có đường dẫn API hoặc nhiệm vụ nào được chọn'}
          </div>
          <p className="text-xs text-slate-500">
            Quay lại Bước 3 để tích chọn các đường dẫn API bạn muốn tự động chạy theo chu kỳ.
          </p>
          <button
            type="button"
            onClick={onGoScanner}
            className="inline-flex items-center px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
          >
            Chọn đường dẫn ở Bước 3
          </button>
        </div>
      ) : selectedEndpoints.length === 0 && isRunning ? null : (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-900">
              Danh sách sẽ gọi mỗi lượt ({selectedEndpoints.length})
            </h3>
            <button
              type="button"
              onClick={onGoScanner}
              className="text-xs font-medium text-emerald-700 hover:text-emerald-800 cursor-pointer"
            >
              Chỉnh sửa danh sách
            </button>
          </div>
          <div className="divide-y divide-slate-200 text-xs font-mono">
            {selectedEndpoints.map((ep) => (
              <div key={ep.id} className="px-5 py-2.5 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className={`w-11 shrink-0 font-semibold ${
                      ep.method === 'GET' ? 'text-slate-700' : 'text-amber-700'
                    }`}
                  >
                    {ep.method}
                  </span>
                  <div className="min-w-0">
                    {ep.label && (
                      <div className="font-sans font-medium text-slate-900 truncate">
                        {ep.label}
                      </div>
                    )}
                    <div className="text-slate-600 truncate">{ep.path}</div>
                  </div>
                </div>
                <span className="text-[11px] text-slate-400 shrink-0">
                  {ep.origin.replace(/^https:\/\//, '')}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Live Activity Log Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xs font-semibold text-slate-900">
            Nhật ký hoạt động ({filteredLogs.length})
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Tìm nhật ký…"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                className="pl-8 pr-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md w-40 focus:outline-none focus:border-emerald-600"
              />
            </div>
            <select
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as 'all' | LogLevel)}
              className="px-2.5 py-1 text-xs bg-white border border-slate-300 rounded-md"
            >
              <option value="all">Tất cả mức</option>
              <option value="success">Thành công</option>
              <option value="warn">Cảnh báo</option>
              <option value="error">Lỗi</option>
            </select>
            <button
              type="button"
              onClick={handleCopyLogs}
              disabled={filteredLogs.length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Đã chép' : 'Sao chép'}
            </button>
            <button
              type="button"
              onClick={onClearLogs}
              disabled={logs.length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-red-600 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xóa
            </button>
          </div>
        </div>

        <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
          {filteredLogs.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs text-slate-400">
              Chưa có bản ghi nhật ký nào.
            </div>
          ) : (
            filteredLogs.map((log) => (
              <div
                key={log.id}
                className="px-5 py-2 flex items-start gap-3 text-xs hover:bg-slate-50/70"
              >
                <span className="font-mono tabular-nums text-slate-400 shrink-0">
                  {new Date(log.timestamp).toLocaleTimeString('vi-VN')}
                </span>
                <span
                  className={`font-mono uppercase text-[10px] font-semibold w-12 shrink-0 pt-0.5 ${
                    log.level === 'success'
                      ? 'text-emerald-700'
                      : log.level === 'error'
                        ? 'text-red-600'
                        : log.level === 'warn'
                          ? 'text-amber-700'
                          : 'text-slate-500'
                  }`}
                >
                  {log.level}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-slate-800 break-words">{log.message}</div>
                  {log.detail && (
                    <div className="font-mono text-[11px] text-slate-500 mt-0.5 truncate">
                      {log.detail}
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
