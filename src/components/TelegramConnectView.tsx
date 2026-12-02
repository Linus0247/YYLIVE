import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowRight,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  LogOut,
  Phone,
  QrCode,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import {
  tgQrPoll,
  tgQrStart,
  tgResendCode,
  tgRestoreSession,
  tgSendCode,
  tgVerifyCode,
  tgVerifyPassword,
} from '../api';
import type { TelegramUserSummary } from '../types';

interface TelegramConnectViewProps {
  user: TelegramUserSummary | null;
  exportedSession: string;
  onAuthenticated: (data: {
    token: string;
    user: TelegramUserSummary;
    sessionString?: string;
  }) => void;
  onLogout: () => void;
  onNextStep: () => void;
  onLog: (level: 'info' | 'success' | 'warn' | 'error', message: string, detail?: string) => void;
}

export function TelegramConnectView({
  user,
  exportedSession,
  onAuthenticated,
  onLogout,
  onNextStep,
  onLog,
}: TelegramConnectViewProps) {
  const [mode, setMode] = useState<'qr' | 'phone' | 'restore'>('qr');
  const [step, setStep] = useState<'phone' | 'code' | 'password'>('phone');
  const [pendingToken, setPendingToken] = useState<string>('');
  const [phone, setPhone] = useState('');
  const [normalizedPhone, setNormalizedPhone] = useState('');
  const [deliveryInfo, setDeliveryInfo] = useState<string>('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [restoreInput, setRestoreInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSession, setShowSession] = useState(false);
  const [copied, setCopied] = useState(false);

  // QR Login State
  const [qrToken, setQrToken] = useState<string>('');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [qrLoading, setQrLoading] = useState(false);
  const [qrNeed2fa, setQrNeed2fa] = useState(false);
  const [qrSecondsLeft, setQrSecondsLeft] = useState<number>(0);
  const [resendCooldown, setResendCooldown] = useState<number>(0);
  const qrExpiresRef = useRef<number>(0);
  const qrPollingRef = useRef<boolean>(false);
  const lastQrUrlRef = useRef<string>('');
  const qrTokenRef = useRef<string>('');
  const onLogRef = useRef(onLog);
  const onAuthRef = useRef(onAuthenticated);

  onLogRef.current = onLog;
  onAuthRef.current = onAuthenticated;
  qrTokenRef.current = qrToken;

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const id = window.setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [resendCooldown]);

  const renderQrImage = useCallback(async (loginUrl: string) => {
    if (!loginUrl || lastQrUrlRef.current === loginUrl) return;
    lastQrUrlRef.current = loginUrl;
    const dataUrl = await QRCode.toDataURL(loginUrl, {
      width: 224,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    });
    setQrDataUrl(dataUrl);
  }, []);

  const startNewQr = useCallback(async () => {
    setError(null);
    setQrLoading(true);
    setQrNeed2fa(false);
    try {
      const res = await tgQrStart(qrTokenRef.current || null);
      setQrToken(res.token);
      qrExpiresRef.current = res.expiresAt;
      setQrSecondsLeft(Math.max(1, Math.round((res.expiresAt - Date.now()) / 1000)));
      lastQrUrlRef.current = '';
      await renderQrImage(res.loginUrl);
      onLogRef.current('info', 'Đã tạo mã QR Telegram. Mở app Telegram trên điện thoại để quét.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể tạo mã QR.';
      setError(msg);
      onLogRef.current('error', msg);
    } finally {
      setQrLoading(false);
    }
  }, [renderQrImage]);

  // Auto-generate QR when QR tab is open and user is not logged in
  useEffect(() => {
    if (user || mode !== 'qr' || qrNeed2fa) return;
    if (!qrToken) {
      startNewQr();
    }
  }, [user, mode, qrNeed2fa, qrToken, startNewQr]);

  // Poll QR status every 2 seconds & update countdown
  useEffect(() => {
    if (user || mode !== 'qr' || !qrToken || qrNeed2fa) return;

    const countdownId = window.setInterval(() => {
      const secs = Math.max(0, Math.ceil((qrExpiresRef.current - Date.now()) / 1000));
      setQrSecondsLeft(secs);
    }, 1000);

    const pollId = window.setInterval(async () => {
      if (qrPollingRef.current) return;
      qrPollingRef.current = true;
      try {
        const res = await tgQrPoll(qrToken);
        if (res.status === 'authorized' && res.user) {
          onAuthRef.current({
            token: qrToken,
            user: res.user,
            sessionString: res.sessionString,
          });
          onLogRef.current(
            'success',
            `Đăng nhập Telegram qua mã QR thành công (${res.user.firstName || res.user.phone}).`,
          );
        } else if (res.status === 'need_password') {
          setPendingToken(qrToken);
          setQrNeed2fa(true);
          onLogRef.current('warn', 'Quét mã QR thành công — tài khoản cần nhập mật khẩu 2 bước (2FA).');
        } else if (res.status === 'pending' && res.loginUrl) {
          if (res.expiresAt) {
            qrExpiresRef.current = res.expiresAt;
          }
          await renderQrImage(res.loginUrl);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('hết hạn')) {
          setQrToken('');
        }
      } finally {
        qrPollingRef.current = false;
      }
    }, 2000);

    return () => {
      window.clearInterval(countdownId);
      window.clearInterval(pollId);
    };
  }, [user, mode, qrToken, qrNeed2fa, renderQrImage]);

  async function handleSendCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    onLog('info', 'Đang kết nối tới Telegram để gửi mã xác minh…');
    try {
      const res = await tgSendCode(phone, pendingToken || null);
      setPendingToken(res.token);
      setNormalizedPhone(res.phone);
      setDeliveryInfo(res.deliveryLabel);
      setResendCooldown(Math.min(Math.max(res.timeout || 30, 15), 90));
      setStep('code');
      onLog('success', `Đã gửi yêu cầu mã tới ${res.phone}: ${res.deliveryLabel}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể gửi mã xác minh.';
      setError(msg);
      onLog('error', msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleResendCode() {
    if (!pendingToken || resendCooldown > 0) return;
    setError(null);
    setResending(true);
    onLog('info', 'Đang yêu cầu Telegram gửi lại mã xác minh…');
    try {
      const res = await tgResendCode(pendingToken);
      setDeliveryInfo(res.deliveryLabel);
      setResendCooldown(Math.min(Math.max(res.timeout || 30, 15), 90));
      onLog('success', `Đã gửi lại mã: ${res.deliveryLabel}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể gửi lại mã.';
      setError(msg);
      onLog('error', msg);
    } finally {
      setResending(false);
    }
  }

  async function handleVerifyCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    onLog('info', 'Đang kiểm tra mã xác minh Telegram…');
    try {
      const res = await tgVerifyCode(pendingToken, code);
      if (res.needPassword) {
        setStep('password');
        onLog('warn', 'Tài khoản yêu cầu mật khẩu xác minh 2 bước (2FA).');
      } else if (res.user) {
        onAuthenticated({
          token: pendingToken,
          user: res.user,
          sessionString: res.sessionString,
        });
        onLog('success', `Đăng nhập Telegram thành công (${res.user.firstName || res.user.phone}).`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Mã xác minh không hợp lệ.';
      setError(msg);
      onLog('error', msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyPassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    onLog('info', 'Đang xác thực mật khẩu 2FA…');
    try {
      const res = await tgVerifyPassword(pendingToken, password);
      onAuthenticated({
        token: pendingToken,
        user: res.user,
        sessionString: res.sessionString,
      });
      onLog('success', `Đăng nhập 2FA thành công (${res.user.firstName || res.user.phone}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Mật khẩu 2FA không đúng.';
      setError(msg);
      onLog('error', msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleRestore(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    onLog('info', 'Đang khôi phục phiên Telegram từ chuỗi đã lưu…');
    try {
      const res = await tgRestoreSession(restoreInput);
      onAuthenticated({
        token: res.token,
        user: res.user,
        sessionString: restoreInput.trim(),
      });
      onLog('success', `Khôi phục phiên thành công (${res.user.firstName || res.user.phone}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không khôi phục được phiên Telegram.';
      setError(msg);
      onLog('error', msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleCopySession() {
    if (!exportedSession) return;
    try {
      await navigator.clipboard.writeText(exportedSession);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setShowSession(true);
    }
  }

  if (user) {
    const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ') || 'Tài khoản Telegram';
    return (
      <div className="space-y-6">
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-6 py-5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Đã kết nối tài khoản Telegram</h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Phiên MTProto đang hoạt động trên máy chủ để lấy mã xác thực Mini App và tự động làm mới định kỳ.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onNextStep}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md transition-colors cursor-pointer"
              >
                Sang Bước 2: Lấy phiên game
                <ArrowRight className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={onLogout}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                Ngắt kết nối
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Họ tên</div>
              <div className="text-sm font-semibold text-slate-900 mt-1">{fullName}</div>
            </div>
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Username</div>
              <div className="text-sm font-mono text-slate-900 mt-1">
                {user.username ? `@${user.username}` : '—'}
              </div>
            </div>
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Số điện thoại</div>
              <div className="text-sm font-mono tabular-nums text-slate-900 mt-1">
                {user.phone || '—'}
              </div>
            </div>
            <div className="px-6 py-4">
              <div className="text-xs font-medium text-slate-500">Telegram ID</div>
              <div className="text-sm font-mono tabular-nums text-slate-900 mt-1">{user.id}</div>
            </div>
          </div>
        </div>

        {exportedSession && (
          <div className="bg-white border border-slate-200 rounded-lg p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Chuỗi phiên dự phòng (StringSession)</h3>
                <p className="text-xs text-slate-500 mt-1 max-w-2xl">
                  Để bảo mật, ứng dụng không tự ghi phiên đăng nhập vào bộ nhớ trình duyệt. Nếu muốn lần sau đăng nhập nhanh mà không cần quét QR hay OTP, bạn có thể sao chép chuỗi này cất riêng và dán vào mục Khôi phục phiên.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowSession((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  {showSession ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {showSession ? 'Ẩn chuỗi' : 'Hiện chuỗi'}
                </button>
                <button
                  type="button"
                  onClick={handleCopySession}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-700 border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 rounded-md cursor-pointer"
                >
                  {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Đã sao chép' : 'Sao chép chuỗi'}
                </button>
              </div>
            </div>
            {showSession && (
              <pre className="mt-4 p-3 bg-slate-50 border border-slate-200 rounded-md text-xs font-mono text-slate-700 break-all whitespace-pre-wrap select-all">
                {exportedSession}
              </pre>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="border-b border-slate-200 flex">
          <button
            type="button"
            onClick={() => {
              setMode('qr');
              setError(null);
            }}
            className={`flex-1 px-4 py-3.5 text-xs sm:text-sm font-medium border-b-2 transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 ${
              mode === 'qr'
                ? 'border-emerald-600 text-slate-900 bg-white'
                : 'border-transparent text-slate-500 hover:text-slate-700 bg-slate-50/50'
            }`}
          >
            <QrCode className="w-4 h-4 shrink-0" />
            Quét mã QR
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('phone');
              setError(null);
            }}
            className={`flex-1 px-4 py-3.5 text-xs sm:text-sm font-medium border-b-2 transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 ${
              mode === 'phone'
                ? 'border-emerald-600 text-slate-900 bg-white'
                : 'border-transparent text-slate-500 hover:text-slate-700 bg-slate-50/50'
            }`}
          >
            <Phone className="w-4 h-4 shrink-0" />
            Số điện thoại (OTP)
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('restore');
              setError(null);
            }}
            className={`flex-1 px-4 py-3.5 text-xs sm:text-sm font-medium border-b-2 transition-colors cursor-pointer ${
              mode === 'restore'
                ? 'border-emerald-600 text-slate-900 bg-white'
                : 'border-transparent text-slate-500 hover:text-slate-700 bg-slate-50/50'
            }`}
          >
            Khôi phục phiên
          </button>
        </div>

        <div className="p-6">
          {error && (
            <div className="mb-5 px-4 py-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md">
              {error}
            </div>
          )}

          {mode === 'qr' && (
            qrNeed2fa ? (
              <form onSubmit={handleVerifyPassword} className="space-y-4">
                <div className="text-sm text-slate-700">
                  Quét mã QR thành công. Tài khoản của bạn đang bật xác minh 2 bước (Cloud Password).
                </div>
                <div>
                  <label htmlFor="qr-2fa" className="block text-sm font-medium text-slate-700 mb-1.5">
                    Mật khẩu 2FA
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      id="qr-2fa"
                      type="password"
                      required
                      autoFocus
                      placeholder="Nhập mật khẩu 2 bước"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full pl-10 pr-3.5 py-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    type="submit"
                    disabled={loading || !password}
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md cursor-pointer"
                  >
                    {loading ? 'Đang xác thực…' : 'Hoàn tất đăng nhập'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setQrNeed2fa(false);
                      setPassword('');
                      startNewQr();
                    }}
                    className="px-3 py-2 text-sm text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Tạo mã QR khác
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex flex-col sm:flex-row items-center sm:items-start gap-6">
                <div className="shrink-0 flex flex-col items-center">
                  <div className="w-56 h-56 bg-white border border-slate-200 rounded-lg flex items-center justify-center p-2">
                    {qrLoading || !qrDataUrl ? (
                      <div className="text-xs text-slate-400 text-center px-4">
                        Đang tạo mã QR từ Telegram…
                      </div>
                    ) : (
                      <img
                        src={qrDataUrl}
                        alt="Mã QR đăng nhập Telegram"
                        className="w-full h-full object-contain"
                      />
                    )}
                  </div>
                  <div className="mt-2.5 flex items-center gap-3 text-xs text-slate-500">
                    <span className="font-mono tabular-nums">
                      {qrSecondsLeft > 0 ? `Tự làm mới sau ${qrSecondsLeft}s` : 'Đang đồng bộ…'}
                    </span>
                    <button
                      type="button"
                      onClick={startNewQr}
                      disabled={qrLoading}
                      className="inline-flex items-center gap-1 font-medium text-emerald-700 hover:text-emerald-800 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${qrLoading ? 'animate-spin' : ''}`} />
                      Tạo mã mới
                    </button>
                  </div>
                </div>

                <div className="space-y-3 text-sm text-slate-600 flex-1">
                  <div className="font-semibold text-slate-900">
                    Đăng nhập nhanh không cần chờ mã OTP
                  </div>
                  <ol className="list-decimal list-inside space-y-2 text-xs leading-relaxed text-slate-600">
                    <li>Mở ứng dụng <strong className="text-slate-800">Telegram</strong> trên điện thoại.</li>
                    <li>
                      Vào <strong className="text-slate-800">Cài đặt (Settings)</strong> →{' '}
                      <strong className="text-slate-800">Thiết bị (Devices)</strong> →{' '}
                      <strong className="text-slate-800">Liên kết thiết bị (Link Desktop Device)</strong>.
                    </li>
                    <li>Hướng camera quét mã QR bên trái và bấm xác nhận.</li>
                  </ol>
                  <p className="text-xs text-slate-500 pt-1">
                    Cách này bỏ qua hoàn toàn tình trạng Telegram không gửi mã SMS/OTP khi đăng nhập từ máy chủ đám mây.
                  </p>
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={onNextStep}
                      className="text-xs font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      Đã có sẵn URL / initData? Bỏ qua bước này →
                    </button>
                  </div>
                </div>
              </div>
            )
          )}

          {mode === 'phone' && (
            <>
              {step === 'phone' && (
                <form onSubmit={handleSendCode} className="space-y-4">
                  <div>
                    <label htmlFor="tg-phone" className="block text-sm font-medium text-slate-700 mb-1.5">
                      Số điện thoại Telegram
                    </label>
                    <div className="relative">
                      <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        id="tg-phone"
                        type="tel"
                        required
                        autoComplete="tel"
                        placeholder="0912345678 hoặc +84912345678"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        className="w-full pl-10 pr-3.5 py-2.5 text-sm font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                      />
                    </div>
                    <p className="text-xs text-slate-500 mt-1.5">
                      Tự chuyển đầu số <span className="font-mono">0xxx</span> sang <span className="font-mono">+84xxx</span>. Nếu Telegram không gửi mã về máy, hãy ưu tiên dùng tab <button type="button" onClick={() => setMode('qr')} className="text-emerald-700 font-medium hover:underline cursor-pointer">Quét mã QR</button>.
                    </p>
                  </div>

                  <div className="pt-2 flex items-center justify-between gap-3">
                    <button
                      type="submit"
                      disabled={loading || !phone.trim()}
                      className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
                    >
                      {loading ? 'Đang gửi mã…' : 'Gửi mã xác minh'}
                      <ArrowRight className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={onNextStep}
                      className="text-xs font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      Đã có URL / initData? Bỏ qua
                    </button>
                  </div>
                </form>
              )}

              {step === 'code' && (
                <form onSubmit={handleVerifyCode} className="space-y-4">
                  <div className="px-4 py-3 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-700 space-y-1">
                    <div>
                      Số điện thoại: <span className="font-mono font-semibold text-slate-900">{normalizedPhone}</span>
                    </div>
                    <div>{deliveryInfo}</div>
                  </div>
                  <div>
                    <label htmlFor="tg-code" className="block text-sm font-medium text-slate-700 mb-1.5">
                      Mã xác minh (5 chữ số)
                    </label>
                    <input
                      id="tg-code"
                      type="text"
                      inputMode="numeric"
                      required
                      autoFocus
                      placeholder="12345"
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      className="w-full px-3.5 py-2.5 text-base font-mono tracking-widest tabular-nums text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                    />
                  </div>
                  <div className="pt-2 flex flex-wrap items-center gap-3">
                    <button
                      type="submit"
                      disabled={loading || !code.trim()}
                      className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
                    >
                      {loading ? 'Đang kiểm tra…' : 'Xác nhận mã'}
                    </button>
                    <button
                      type="button"
                      disabled={resending || resendCooldown > 0}
                      onClick={handleResendCode}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${resending ? 'animate-spin' : ''}`} />
                      {resending
                        ? 'Đang gửi lại…'
                        : resendCooldown > 0
                          ? `Gửi lại sau ${resendCooldown}s`
                          : 'Gửi lại mã'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setStep('phone');
                        setCode('');
                        setError(null);
                      }}
                      className="px-2 py-2 text-xs font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
                    >
                      Đổi số
                    </button>
                  </div>
                  <div className="pt-2 border-t border-slate-200 text-xs text-slate-500">
                    Vẫn chưa thấy mã gửi về?{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setMode('qr');
                        setError(null);
                      }}
                      className="text-emerald-700 font-semibold hover:underline cursor-pointer"
                    >
                      Chuyển sang Quét mã QR để đăng nhập ngay
                    </button>
                  </div>
                </form>
              )}

              {step === 'password' && (
                <form onSubmit={handleVerifyPassword} className="space-y-4">
                  <div className="text-sm text-slate-600">
                    Tài khoản <span className="font-mono font-medium text-slate-900">{normalizedPhone}</span> đang bật xác minh 2 bước (Cloud Password).
                  </div>
                  <div>
                    <label htmlFor="tg-2fa" className="block text-sm font-medium text-slate-700 mb-1.5">
                      Mật khẩu 2FA
                    </label>
                    <div className="relative">
                      <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        id="tg-2fa"
                        type="password"
                        required
                        autoFocus
                        placeholder="Nhập mật khẩu 2 bước"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="w-full pl-10 pr-3.5 py-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                      />
                    </div>
                  </div>
                  <div className="pt-2 flex items-center gap-3">
                    <button
                      type="submit"
                      disabled={loading || !password}
                      className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
                    >
                      {loading ? 'Đang xác thực…' : 'Hoàn tất đăng nhập'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setStep('phone');
                        setPassword('');
                        setError(null);
                      }}
                      className="px-3 py-2 text-sm font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                    >
                      Làm lại
                    </button>
                  </div>
                </form>
              )}
            </>
          )}

          {mode === 'restore' && (
            <form onSubmit={handleRestore} className="space-y-4">
              <div>
                <label htmlFor="tg-restore" className="block text-sm font-medium text-slate-700 mb-1.5">
                  Chuỗi StringSession Telegram
                </label>
                <textarea
                  id="tg-restore"
                  rows={4}
                  required
                  placeholder="Dán chuỗi phiên đã sao chép từ lần đăng nhập trước…"
                  value={restoreInput}
                  onChange={(e) => setRestoreInput(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-xs font-mono text-slate-900 bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                />
              </div>
              <button
                type="submit"
                disabled={loading || restoreInput.trim().length < 20}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
              >
                {loading ? 'Đang khôi phục…' : 'Khôi phục kết nối'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}
        </div>
      </div>

      <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <div className="flex items-center gap-2 text-slate-900">
          <ShieldCheck className="w-5 h-5 text-emerald-600" />
          <h3 className="text-sm font-semibold">Vì sao nên dùng Quét mã QR?</h3>
        </div>
        <div className="space-y-3 text-sm text-slate-600 leading-relaxed">
          <p>
            Khi gửi mã OTP từ máy chủ đám mây, Telegram thường chuyển kênh sang SMS hoặc hạn chế gửi thông báo về app nếu bạn vừa đăng nhập gần đây.
          </p>
          <p>
            Đăng nhập bằng <strong className="text-slate-900">Quét mã QR</strong> xác nhận trực tiếp từ ứng dụng Telegram trên điện thoại của bạn trong 2 giây — không cần chờ OTP hay SMS, đồng thời vẫn sử dụng đầy đủ máy chủ proxy phía sau để quét API game không bị chặn CORS.
          </p>
          <div className="pt-2 border-t border-slate-200 text-xs text-slate-500 space-y-1.5">
            <div>1. Quét mã QR bằng Telegram (hoặc đăng nhập OTP / chuỗi phiên).</div>
            <div>2. Lấy phiên <span className="font-mono">@rancutekiemtien_bot/app</span> tự động.</div>
            <div>3. Quét sâu HTML + JS + API qua máy chủ không lỗi CORS.</div>
            <div>4. Xem JSON thật, chọn endpoint và chạy tự động theo chu kỳ.</div>
          </div>
        </div>
      </div>
    </div>
  );
}
