import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Download, RefreshCw, ShieldCheck, ShieldOff } from 'lucide-react';
import {
  disableTotp,
  enableTotp,
  getTotpStatus,
  regenerateRecoveryCodes,
  setupTotp,
  type TotpStatus,
} from '../services/totpService';
import { generateQrSvg } from '../utils/qrCode';

type ActiveAction = 'none' | 'setup' | 'verify' | 'regenerate' | 'disable';

export default function TwoFactorPage() {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<TotpStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<ActiveAction>('none');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Setup state
  const [currentPassword, setCurrentPassword] = useState('');
  const [setupSecret, setSetupSecret] = useState('');
  const [otpauthUri, setOtpauthUri] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [useRecoveryToDisable, setUseRecoveryToDisable] = useState(false);

  // One-time recovery codes display
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [codesCopied, setCodesCopied] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await getTotpStatus();
      if (!result.success || !result.data) {
        throw new Error(result.message || t('twoFactor.loadFailed'));
      }
      setStatus(result.data);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('twoFactor.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const qrDataUrl = useMemo(() => {
    if (!otpauthUri) return '';
    try {
      const svg = generateQrSvg(otpauthUri);
      return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    } catch {
      return '';
    }
  }, [otpauthUri]);

  const resetForms = () => {
    setAction('none');
    setCurrentPassword('');
    setSetupSecret('');
    setOtpauthUri('');
    setSetupToken('');
    setCode('');
    setRecoveryCode('');
    setUseRecoveryToDisable(false);
  };

  const handleStartSetup = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await setupTotp(currentPassword);
      if (!result.success || !result.setupToken || !result.secret || !result.otpauthUri) {
        setError(
          result.code === 'totp_password_invalid'
            ? t('twoFactor.invalidPassword')
            : result.message || t('twoFactor.setupFailed'),
        );
        return;
      }
      setSetupSecret(result.secret);
      setOtpauthUri(result.otpauthUri);
      setSetupToken(result.setupToken);
      setCurrentPassword('');
      setCode('');
      setAction('verify');
    } finally {
      setBusy(false);
    }
  };

  const handleEnable = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await enableTotp(setupToken, code.trim());
      if (!result.success || !result.recoveryCodes) {
        setError(
          result.code === 'totp_code_invalid'
            ? t('twoFactor.invalidCode')
            : result.message || t('twoFactor.enableFailed'),
        );
        return;
      }
      setRecoveryCodes(result.recoveryCodes);
      setCodesCopied(false);
      resetForms();
      setNotice(t('twoFactor.enabledNotice'));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerate = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await regenerateRecoveryCodes(currentPassword, code.trim());
      if (!result.success || !result.recoveryCodes) {
        if (result.code === 'totp_password_invalid') setError(t('twoFactor.invalidPassword'));
        else if (result.code === 'totp_locked') setError(t('twoFactor.lockedError'));
        else if (result.code === 'totp_code_invalid') setError(t('twoFactor.invalidCode'));
        else setError(result.message || t('twoFactor.regenerateFailed'));
        return;
      }
      setRecoveryCodes(result.recoveryCodes);
      setCodesCopied(false);
      resetForms();
      setNotice(t('twoFactor.regeneratedNotice'));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await disableTotp({
        currentPassword,
        ...(useRecoveryToDisable
          ? { recoveryCode: recoveryCode.trim() }
          : { code: code.trim() }),
      });
      if (!result.success) {
        if (result.code === 'totp_password_invalid') setError(t('twoFactor.invalidPassword'));
        else if (result.code === 'totp_locked') setError(t('twoFactor.lockedError'));
        else if (result.code === 'totp_code_invalid') setError(t('twoFactor.invalidCode'));
        else setError(result.message || t('twoFactor.disableFailed'));
        return;
      }
      setRecoveryCodes(null);
      resetForms();
      setNotice(t('twoFactor.disabledNotice'));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const copyRecoveryCodes = async () => {
    if (!recoveryCodes) return;
    await navigator.clipboard.writeText(recoveryCodes.join('\n'));
    setCodesCopied(true);
  };

  const downloadRecoveryCodes = () => {
    if (!recoveryCodes) return;
    const blob = new Blob([`${recoveryCodes.join('\n')}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'mcphub-recovery-codes.txt';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const copySecret = async () => {
    if (!setupSecret) return;
    await navigator.clipboard.writeText(setupSecret);
    setSecretCopied(true);
    setTimeout(() => setSecretCopied(false), 2000);
  };

  const formatDate = (value: string | null) =>
    value ? new Date(value).toLocaleString(i18n.language) : t('twoFactor.never');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{t('twoFactor.title')}</h1>
          <p className="text-sm text-[var(--hub-ink-3)] mt-2">{t('twoFactor.description')}</p>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-green-700 dark:text-green-400">
          {notice}
        </p>
      )}

      {recoveryCodes && (
        <div className="hub-card p-5 space-y-4 border-amber-500/40">
          <div>
            <h2 className="text-base font-semibold">{t('twoFactor.recoveryCodesTitle')}</h2>
            <p className="text-xs text-[var(--hub-ink-3)] mt-1">
              {t('twoFactor.recoveryCodesWarning')}
            </p>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg-2)] p-3 font-mono text-xs">
            {recoveryCodes.map((rc) => (
              <div key={rc} className="text-center py-1 select-all">
                {rc}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="hub-btn" onClick={() => void copyRecoveryCodes()}>
              {codesCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {codesCopied ? t('common.copied') : t('twoFactor.copyCodes')}
            </button>
            <button type="button" className="hub-btn" onClick={downloadRecoveryCodes}>
              <Download className="h-3.5 w-3.5" />
              {t('twoFactor.downloadCodes')}
            </button>
            <button
              type="button"
              className="hub-btn primary ms-auto"
              onClick={() => setRecoveryCodes(null)}
            >
              {t('twoFactor.savedCodesConfirm')}
            </button>
          </div>
        </div>
      )}

      {!loading && status && !status.available && (
        <div className="hub-card p-4 text-sm">{t('twoFactor.unavailable')}</div>
      )}

      {!loading && status && status.available && (
        <div className="hub-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="grid h-9 w-9 place-items-center rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg-2)]">
                {status.enabled ? (
                  <ShieldCheck className="h-4 w-4 text-green-600" />
                ) : (
                  <ShieldOff className="h-4 w-4 text-[var(--hub-ink-3)]" />
                )}
              </span>
              <div>
                <div className="text-sm font-medium">
                  {status.enabled ? t('twoFactor.statusEnabled') : t('twoFactor.statusDisabled')}
                </div>
                {status.enabled && (
                  <div className="text-xs text-[var(--hub-ink-3)] mt-0.5">
                    {t('twoFactor.recoveryRemaining', { count: status.recoveryCodesRemaining })}
                    {' · '}
                    {t('twoFactor.lastUsed', { date: formatDate(status.lastUsedAt) })}
                  </div>
                )}
              </div>
            </div>

            {action === 'none' && (
              <div className="flex flex-wrap items-center gap-2">
                {!status.enabled ? (
                  <button
                    type="button"
                    className="hub-btn primary"
                    onClick={() => {
                      setError('');
                      setNotice('');
                      setAction('setup');
                    }}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {t('twoFactor.enableAction')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="hub-btn"
                      onClick={() => {
                        setError('');
                        setNotice('');
                        setAction('regenerate');
                      }}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t('twoFactor.regenerateAction')}
                    </button>
                    <button
                      type="button"
                      className="hub-btn danger"
                      onClick={() => {
                        setError('');
                        setNotice('');
                        setAction('disable');
                      }}
                    >
                      <ShieldOff className="h-3.5 w-3.5" />
                      {t('twoFactor.disableAction')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {action === 'setup' && (
            <form onSubmit={(e) => void handleStartSetup(e)} className="border-t border-[var(--hub-line)] pt-4 space-y-3">
              <p className="text-xs text-[var(--hub-ink-3)]">{t('twoFactor.reauthPrompt')}</p>
              <div>
                <label htmlFor="totp-setup-password" className="hub-sect block mb-1.5">
                  {t('auth.currentPassword')}
                </label>
                <input
                  id="totp-setup-password"
                  type="password"
                  autoComplete="current-password"
                  required
                  className="hub-input max-w-sm"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                />
              </div>
              <div className="flex items-center gap-2">
                <button type="submit" disabled={busy} className="hub-btn primary">
                  {t('twoFactor.continue')}
                </button>
                <button type="button" disabled={busy} className="hub-btn" onClick={resetForms}>
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          )}

          {action === 'verify' && (
            <form onSubmit={(e) => void handleEnable(e)} className="border-t border-[var(--hub-line)] pt-4 space-y-4">
              <p className="text-sm">{t('twoFactor.scanPrompt')}</p>
              <div className="flex flex-col sm:flex-row items-start gap-5">
                {qrDataUrl && (
                  <img
                    src={qrDataUrl}
                    alt={t('twoFactor.qrAlt')}
                    className="h-44 w-44 rounded-lg border border-[var(--hub-line)] bg-white p-2"
                  />
                )}
                <div className="space-y-3 flex-1">
                  <div>
                    <div className="hub-sect mb-1">{t('twoFactor.manualSecretLabel')}</div>
                    <div className="flex items-center gap-2">
                      <code className="rounded bg-[var(--hub-bg-2)] px-2.5 py-1.5 font-mono text-xs select-all break-all">
                        {setupSecret}
                      </code>
                      <button type="button" className="hub-btn" onClick={() => void copySecret()}>
                        {secretCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                  <div>
                    <label htmlFor="totp-verify-code" className="hub-sect block mb-1.5">
                      {t('twoFactor.verificationCodeLabel')}
                    </label>
                    <input
                      id="totp-verify-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="\d{6}"
                      maxLength={6}
                      required
                      placeholder="123456"
                      className="hub-input max-w-[180px] font-mono tracking-widest"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    />
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button type="submit" disabled={busy || code.length !== 6} className="hub-btn primary">
                  {t('twoFactor.verifyAndEnable')}
                </button>
                <button type="button" disabled={busy} className="hub-btn" onClick={resetForms}>
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          )}

          {action === 'regenerate' && (
            <form onSubmit={(e) => void handleRegenerate(e)} className="border-t border-[var(--hub-line)] pt-4 space-y-3">
              <p className="text-xs text-[var(--hub-ink-3)]">{t('twoFactor.regeneratePrompt')}</p>
              <div className="grid gap-3 sm:grid-cols-2 max-w-xl">
                <div>
                  <label htmlFor="totp-regen-password" className="hub-sect block mb-1.5">
                    {t('auth.currentPassword')}
                  </label>
                  <input
                    id="totp-regen-password"
                    type="password"
                    autoComplete="current-password"
                    required
                    className="hub-input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="totp-regen-code" className="hub-sect block mb-1.5">
                    {t('twoFactor.verificationCodeLabel')}
                  </label>
                  <input
                    id="totp-regen-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    placeholder="123456"
                    className="hub-input font-mono tracking-widest"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button type="submit" disabled={busy} className="hub-btn primary">
                  {t('twoFactor.regenerateAction')}
                </button>
                <button type="button" disabled={busy} className="hub-btn" onClick={resetForms}>
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          )}

          {action === 'disable' && (
            <form onSubmit={(e) => void handleDisable(e)} className="border-t border-[var(--hub-line)] pt-4 space-y-3">
              <p className="text-xs text-[var(--hub-ink-3)]">{t('twoFactor.disablePrompt')}</p>
              <div className="grid gap-3 sm:grid-cols-2 max-w-xl">
                <div>
                  <label htmlFor="totp-disable-password" className="hub-sect block mb-1.5">
                    {t('auth.currentPassword')}
                  </label>
                  <input
                    id="totp-disable-password"
                    type="password"
                    autoComplete="current-password"
                    required
                    className="hub-input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="totp-disable-factor" className="hub-sect block mb-1.5">
                    {useRecoveryToDisable
                      ? t('twoFactor.recoveryCodeLabel')
                      : t('twoFactor.verificationCodeLabel')}
                  </label>
                  {useRecoveryToDisable ? (
                    <input
                      id="totp-disable-factor"
                      type="text"
                      autoComplete="off"
                      required
                      placeholder="XXXX-XXXX"
                      className="hub-input font-mono uppercase"
                      value={recoveryCode}
                      onChange={(e) => setRecoveryCode(e.target.value)}
                    />
                  ) : (
                    <input
                      id="totp-disable-factor"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      required
                      placeholder="123456"
                      className="hub-input font-mono tracking-widest"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    />
                  )}
                </div>
              </div>
              <button
                type="button"
                className="text-xs text-[var(--hub-ink-3)] underline hover:text-[var(--hub-ink)]"
                onClick={() => {
                  setUseRecoveryToDisable((prev) => !prev);
                  setCode('');
                  setRecoveryCode('');
                }}
              >
                {useRecoveryToDisable
                  ? t('twoFactor.useAuthenticatorInstead')
                  : t('twoFactor.useRecoveryInstead')}
              </button>
              <div className="flex items-center gap-2">
                <button type="submit" disabled={busy} className="hub-btn danger">
                  {t('twoFactor.disableAction')}
                </button>
                <button type="button" disabled={busy} className="hub-btn" onClick={resetForms}>
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
