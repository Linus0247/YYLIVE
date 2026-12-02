import { useState } from 'react';
import {
  ArrowRight,
  ExternalLink,
  Link2,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { tgGetGameSession } from '../api';
import type { GameSessionData } from '../types';

interface GameSessionViewProps {
  tgToken: string | null;
  botUsername: string;
  appShortName: string;
  onChangeTarget: (bot: string, shortName: string) => void;
  gameSession: GameSessionData | null;
  onSessionReady: (session: GameSessionData) => void;
  onGoConnect: () => void;
  onGoScanner: () => void;
  onLog: (level: 'info' | 'success' | 'warn' | 'error', message: string, detail?: string) => void;
}

export function GameSessionView({
  tgToken,
  botUsername,
  appShortName,
  onChangeTarget,
  gameSession,
  onSessionReady,
  onGoConnect,
  onGoScanner,
  onLog,
}: GameSessionViewProps) {
  const [tab, setTab] = useState<'telegram' | 'manual'>(tgToken ? 'telegram' : 'manual');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manualUrl, setManualUrl] = useState(gameSession?.pageUrl || '');
  const [manualInitData, setManualInitData] = useState(gameSession?.initData || '');

  async function handleFetchSession(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (!tgToken) {
      setError('Cần đăng nhập Telegram ở Bước 1 trước khi tự động lấy phiên.');
      return;
    }

    setError(null);
    setLoading(true);
    onLog('info', `Đang mở Mini App @${botUsername}/${appShortName || '(menu)'}…`);
    try {
      const data = await tgGetGameSession(tgToken, botUsername, appShortName);
      onSessionReady(data);
      onLog(
        'success',
        `Lấy phiên Mini App thành công (${data.pageOrigin}) qua ${data.methodUsed}.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không lấy được phiên game.';
      setError(msg);
      onLog('error', msg);
    } finally {
      setLoading(false);
    }
  }

  function handleApplyManual(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedUrl = manualUrl.trim();
    if (!trimmedUrl) {
      setError('Vui lòng nhập địa chỉ HTTPS của trang Mini App.');
      return;
    }

    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== 'https:') {
        setError('Chỉ hỗ trợ địa chỉ HTTPS công khai.');
        return;
      }

      // Extract tgWebAppData automatically if user pasted the full WebView URL with hash
      let initData = manualInitData.trim();
      if (!initData && parsed.hash) {
        const hashParams = new URLSearchParams(parsed.hash.slice(1));
        initData = hashParams.get('tgWebAppData') || hashParams.get('initData') || '';
      }

      const cleanUrl = new URL(parsed.toString());
      cleanUrl.hash = '';

      let tgUser: GameSessionData['tgUser'] = null;
      let authDate: number | null = null;
      if (initData) {
        const dp = new URLSearchParams(initData);
        const u = dp.get('user');
        if (u) {
          try {
            tgUser = JSON.parse(u);
          } catch {
            tgUser = null;
          }
        }
        const ad = dp.get('auth_date');
        if (ad) {
          const n = Number.parseInt(ad, 10);
          if (Number.isFinite(n)) authDate = n;
        }
      }

      const session: GameSessionData = {
        methodUsed: 'Nhập thủ công',
        botUsername: botUsername || 'manual',
        appShortName: appShortName || 'app',
        pageUrl: cleanUrl.toString(),
        pageOrigin: cleanUrl.origin,
        initData,
        tgUser,
        authDate,
        fetchedAt: Date.now(),
        steps: ['Áp dụng URL trang game và initData do người dùng cung cấp.'],
      };

      onSessionReady(session);
      onLog('success', `Đã thiết lập phiên thủ công cho ${cleanUrl.origin}.`);
      onGoScanner();
    } catch {
      setError('URL không hợp lệ. Ví dụ: https://game.example.com/');
    }
  }

  const botLink = `https://t.me/${botUsername.replace(/^@+/, '') || 'rancutekiemtien_bot'}${
    appShortName ? `/${appShortName}` : ''
  }`;

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="border-b border-slate-200 flex items-center justify-between px-6">
          <div className="flex">
            <button
              type="button"
              onClick={() => {
                setTab('telegram');
                setError(null);
              }}
              className={`px-4 py-3.5 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
                tab === 'telegram'
                  ? 'border-emerald-600 text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              Lấy tự động qua Telegram
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('manual');
                setError(null);
              }}
              className={`px-4 py-3.5 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
                tab === 'manual'
                  ? 'border-emerald-600 text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              Nhập URL / initData thủ công
            </button>
          </div>
          <a
            href={botLink}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden sm:inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-emerald-700"
          >
            Mở trên Telegram
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>

        <div className="p-6">
          {error && (
            <div className="mb-5 px-4 py-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md">
              {error}
            </div>
          )}

          {tab === 'telegram' ? (
            !tgToken ? (
              <div className="py-6 text-center space-y-3">
                <p className="text-sm text-slate-600">
                  Bạn chưa đăng nhập Telegram. Hãy kết nối tài khoản ở Bước 1 để tự động lấy phiên Mini App, hoặc chuyển sang tab Nhập thủ công.
                </p>
                <div className="flex items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={onGoConnect}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
                  >
                    Quay lại Bước 1: Đăng nhập Telegram
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('manual')}
                    className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                  >
                    Nhập URL thủ công
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleFetchSession} className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="bot-username" className="block text-sm font-medium text-slate-700 mb-1.5">
                      Tên bot Telegram
                    </label>
                    <input
                      id="bot-username"
                      type="text"
                      required
                      value={botUsername}
                      onChange={(e) => onChangeTarget(e.target.value, appShortName)}
                      placeholder="rancutekiemtien_bot"
                      className="w-full px-3.5 py-2.5 text-sm font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                    />
                  </div>
                  <div>
                    <label htmlFor="app-short" className="block text-sm font-medium text-slate-700 mb-1.5">
                      Tên ngắn Mini App (short name)
                    </label>
                    <input
                      id="app-short"
                      type="text"
                      value={appShortName}
                      onChange={(e) => onChangeTarget(botUsername, e.target.value)}
                      placeholder="app"
                      className="w-full px-3.5 py-2.5 text-sm font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-3">
                    <button
                      type="submit"
                      disabled={loading || !botUsername.trim()}
                      className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
                    >
                      <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                      {loading ? 'Đang lấy phiên game…' : gameSession ? 'Làm mới phiên game' : 'Lấy phiên game'}
                    </button>
                    {gameSession && (
                      <button
                        type="button"
                        onClick={onGoScanner}
                        className="inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer"
                      >
                        Sang Bước 3: Quét game
                        <ArrowRight className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  <span className="text-xs text-slate-500">
                    Tự thử lần lượt Android WebView · iOS WebView · Menu Button
                  </span>
                </div>
              </form>
            )
          ) : (
            <form onSubmit={handleApplyManual} className="space-y-4">
              <div>
                <label htmlFor="manual-url" className="block text-sm font-medium text-slate-700 mb-1.5">
                  URL trang Mini App (HTTPS)
                </label>
                <div className="relative">
                  <Link2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    id="manual-url"
                    type="url"
                    required
                    placeholder="https://app.example.com/#tgWebAppData=..."
                    value={manualUrl}
                    onChange={(e) => setManualUrl(e.target.value)}
                    className="w-full pl-10 pr-3.5 py-2.5 text-sm font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                  />
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  Nếu dán URL đầy đủ có chứa <span className="font-mono">#tgWebAppData=...</span>, hệ thống sẽ tự tách <span className="font-mono">initData</span>.
                </p>
              </div>
              <div>
                <label htmlFor="manual-init" className="block text-sm font-medium text-slate-700 mb-1.5">
                  Chuỗi initData (tùy chọn nếu đã có trong URL)
                </label>
                <textarea
                  id="manual-init"
                  rows={3}
                  placeholder="query_id=...&user=...&auth_date=...&hash=..."
                  value={manualInitData}
                  onChange={(e) => setManualInitData(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-xs font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                />
              </div>
              <button
                type="submit"
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md transition-colors cursor-pointer"
              >
                Áp dụng & Sang Bước 3: Quét game
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}
        </div>
      </div>

      {gameSession ? (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Thông tin phiên Mini App hiện tại</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Phương thức: {gameSession.methodUsed} · Lấy lúc{' '}
                <span className="font-mono tabular-nums">
                  {new Date(gameSession.fetchedAt).toLocaleTimeString('vi-VN')}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={onGoScanner}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
            >
              Quét API ngay
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-slate-200">
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Origin trang game</div>
              <div className="text-sm font-mono text-slate-900 mt-1 break-all">
                {gameSession.pageOrigin}
              </div>
            </div>
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Người chơi (từ initData)</div>
              <div className="text-sm text-slate-900 mt-1">
                {gameSession.tgUser ? (
                  <>
                    <span className="font-medium">
                      {[gameSession.tgUser.first_name, gameSession.tgUser.last_name]
                        .filter(Boolean)
                        .join(' ') || 'User'}
                    </span>
                    <span className="text-xs font-mono text-slate-500 ml-2">
                      #{gameSession.tgUser.id}
                    </span>
                  </>
                ) : (
                  <span className="text-slate-500">Không có thông tin user trong initData</span>
                )}
              </div>
            </div>
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Trạng thái initData</div>
              <div className="text-sm font-mono tabular-nums mt-1">
                {gameSession.initData ? (
                  <span className="text-emerald-700 font-medium">
                    Hợp lệ ({gameSession.initData.length} ký tự)
                  </span>
                ) : (
                  <span className="text-amber-700 font-medium">Trống (chỉ quét mã nguồn & API công khai)</span>
                )}
              </div>
            </div>
          </div>

          {gameSession.steps.length > 0 && (
            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/70">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-600 mb-2">
                <Terminal className="w-3.5 h-3.5" />
                Nhật ký mở WebView
              </div>
              <div className="space-y-1 font-mono text-xs text-slate-600">
                {gameSession.steps.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-10 text-center">
          <div className="text-sm font-medium text-slate-900">Chưa có phiên Mini App</div>
          <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
            Bấm “Lấy phiên game” ở phía trên để hệ thống trích xuất URL trang game và chuỗi <span className="font-mono">tgWebAppData</span> mới nhất từ bot <span className="font-mono">@{botUsername}</span>.
          </p>
        </div>
      )}
    </div>
  );
}
