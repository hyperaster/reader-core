import { useState, type FormEvent } from 'react';
import { api, type User } from '../../api/client';
import { Button, Field } from '../endfield';
import type { ThemeMode } from '../../hooks/useTheme';

interface AndroidServerBridge {
  getServerUrl?: () => string;
  setServerUrl?: (url: string) => string | boolean | void;
  openServerSetup?: () => void;
}

interface AuthGateProps {
  setupRequired: boolean;
  version: string;
  theme: ThemeMode;
  onSuccess: (user: User) => void;
}

export function AuthGate({ setupRequired, version, theme, onSuccess }: AuthGateProps) {
  const bridge =
    typeof window !== 'undefined'
      ? (window as Window & { __EF_ANDROID_BRIDGE__?: AndroidServerBridge }).__EF_ANDROID_BRIDGE__
      : undefined;
  const hasServerBridge = Boolean(bridge?.setServerUrl || bridge?.openServerSetup);

  const [serverUrl, setServerUrl] = useState(() => {
    try {
      return bridge?.getServerUrl?.() || '';
    } catch {
      return '';
    }
  });
  const [username, setUsername] = useState(setupRequired ? 'admin' : '');
  const [password, setPassword] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSwitchServer = () => {
    setErr('');
    if (bridge?.setServerUrl) {
      try {
        const res = bridge.setServerUrl(serverUrl.trim());
        if (res === false) {
          setErr('服务器地址切换失败，请检查地址格式');
        } else if (typeof res === 'string' && res.trim()) {
          setErr(res.trim());
        }
      } catch (e2) {
        setErr(e2 instanceof Error ? e2.message : String(e2));
      }
      return;
    }
    bridge?.openServerSetup?.();
  };

  const iconSrc =
    theme === 'light' ? `/icons/icon-light-256.png?v=${version}` : `/icons/icon-dark-256.png?v=${version}`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!username.trim()) {
      setErr('请输入账号名');
      return;
    }
    if (password.length < 6) {
      setErr('密码至少需要 6 位');
      return;
    }
    if (setupRequired && password !== confirmPw) {
      setErr('两次输入的密码不一致');
      return;
    }
    setLoading(true);
    try {
      const res = setupRequired
        ? await api.setup(username.trim(), password)
        : await api.login(username.trim(), password);
      onSuccess(res.user);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-[var(--bg)] text-[var(--text)] relative grid place-items-center p-4">
      <div className="ef-bg-grid" aria-hidden="true" />
      <div className="ef-anim-modal relative z-[1] w-full max-w-[430px] bg-[var(--surface)] border border-[var(--border-strong)] border-t-4 border-t-[var(--accent-ui)] shadow-[var(--card-shadow)]">
        <div className="px-5 py-4 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] flex items-center gap-3.5">
          <img src={iconSrc} alt="READER HUB" className="w-[46px] h-[46px] border border-white/20 shrink-0" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-extrabold text-[15px] tracking-[0.06em]">READER HUB</span>
              <span className="ef-mono text-[10.5px] px-1.5 py-[1px] bg-[#f3c704] text-[#181a1f] font-extrabold">
                V{version}
              </span>
            </div>
            <div className="ef-mono text-[10px] tracking-[0.1em] opacity-75">
              {setupRequired ? 'FIRST-BOOT // 终端初始化' : 'ACCESS GATE // 身份认证'}
            </div>
          </div>
        </div>

        <form onSubmit={submit} className="p-5 flex flex-col gap-3.5">
          {hasServerBridge && (
            <div className="pb-3.5 border-b border-[var(--border)] flex flex-col gap-1.5">
              <label className="text-[12.5px] font-bold text-[var(--text)]">服务器地址</label>
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <Field
                    aria-label="服务器地址"
                    value={serverUrl}
                    onChange={e => setServerUrl(e.target.value)}
                  />
                </div>
                <Button type="button" variant="outline" onClick={handleSwitchServer} className="shrink-0">
                  切换连接
                </Button>
              </div>
              <span className="text-[11.5px] text-[var(--text-3)]">填写自托管服务端完整访问地址。</span>
            </div>
          )}
          <div className="text-[12.5px] text-[var(--text-2)] leading-relaxed">
            {setupRequired
              ? '首次启动需创建管理员账号，创建后可配置本地漫画与文书书库，并支持多账号普通用户管理。'
              : '请输入账号密码登录 READER HUB，所有书架、书签与阅读进度按账号独立隔离保存。'}
          </div>
          <Field
            label={setupRequired ? '管理员账号' : '登录账号'}
            allowAutofill
            value={username}
            onChange={e => setUsername(e.target.value)}
            autoComplete="username"
            autoFocus
            required
          />
          <Field
            label={setupRequired ? '管理员密码' : '登录密码'}
            passwordToggle
            allowAutofill
            value={password}
            onChange={e => setPassword(e.target.value)}
            autoComplete={setupRequired ? 'new-password' : 'current-password'}
            hint="密码长度至少为 6 位。"
            minLength={6}
            required
          />
          {setupRequired && (
            <Field
              label="确认密码"
              passwordToggle
              allowAutofill
              value={confirmPw}
              onChange={e => setConfirmPw(e.target.value)}
              autoComplete="new-password"
              minLength={6}
              required
            />
          )}
          {err && (
            <div className="px-3 py-2 bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)] text-[12px] font-bold">
              {err}
            </div>
          )}
          <Button type="submit" variant="accent" disabled={loading} className="w-full mt-1">
            {loading ? '提交中...' : setupRequired ? 'INITIALIZE // 完成初始化' : 'LOGIN // 登录系统'}
          </Button>
        </form>
      </div>
    </div>
  );
}
