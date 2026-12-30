import { useBranding } from '@/contexts/BrandingContext';
import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { BookOpen, AlertCircle, KeyRound } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { getToken } from '../services/authService';
import { getPublicConfig } from '../services/configService';
import { createBetterAuthClient, startOidcLogin } from '../services/betterAuthClient';
import { passkeysSupported } from '../services/passkeyService';
import { getAppRootPath, getBasePath } from '../utils/runtime';
import ThemeSwitch from '@/components/ui/ThemeSwitch';
import LanguageSwitch from '@/components/ui/LanguageSwitch';
import GitHubIcon from '@/components/icons/GitHubIcon';
import DefaultPasswordWarningModal from '@/components/ui/DefaultPasswordWarningModal';
import BrandLogo from '@/components/ui/BrandLogo';

type SocialProvider = 'google' | 'github' | 'oidc';
type AlternativeSignIn = SocialProvider | 'passkey';

const sanitizeReturnUrl = (value: string | null): string | null => {
  if (!value) return null;
  try {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const url = new URL(value, origin);
    if (url.origin !== origin) return null;
    const relativePath = `${url.pathname}${url.search}${url.hash}`;
    return relativePath || '/';
  } catch {
    if (value.startsWith('/') && !value.startsWith('//')) return value;
    return null;
  }
};

const LoginPage: React.FC = () => {
  const { t } = useTranslation();
  const { dashboardTitle } = useBranding();
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [socialLoading, setSocialLoading] = useState<AlternativeSignIn | null>(null);
  const [socialError, setSocialError] = useState<string | null>(null);
  const [betterAuthBasePath, setBetterAuthBasePath] = useState<string | undefined>(undefined);
  // Set from the public config: only SSO sign-in is offered
  const [passwordLoginDisabled, setPasswordLoginDisabled] = useState(false);
  const [socialProviders, setSocialProviders] = useState({
    google: false,
    github: false,
    oidc: false,
  });
  const [oidcEmailClaim, setOidcEmailClaim] = useState('email');
  const [oidcProviderId, setOidcProviderId] = useState<string>('oidc');
  const [showDefaultPasswordWarning, setShowDefaultPasswordWarning] = useState(false);
  const [twoFactorToken, setTwoFactorToken] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const { login, loginWithTotp, loginWithPasskey, register, auth } = useAuth();
  const [passkeySupport] = useState(passkeysSupported);
  const location = useLocation();
  const navigate = useNavigate();
  const returnUrl = useMemo(() => {
    const params = new URLSearchParams(location.search);
    return sanitizeReturnUrl(params.get('returnUrl'));
  }, [location.search]);

  const isServerUnavailableError = useCallback((message?: string) => {
    if (!message) return false;
    const normalized = message.toLowerCase();
    return (
      normalized.includes('failed to fetch') ||
      normalized.includes('networkerror') ||
      normalized.includes('network error') ||
      normalized.includes('connection refused') ||
      normalized.includes('unable to connect') ||
      normalized.includes('fetch error') ||
      normalized.includes('econnrefused') ||
      normalized.includes('http 500') ||
      normalized.includes('internal server error') ||
      normalized.includes('proxy error')
    );
  }, []);

  const buildRedirectTarget = useCallback(() => {
    if (!returnUrl) return '/';
    const basePath = getBasePath();
    const authorizePaths = basePath
      ? ['/oauth/authorize', `${basePath}/oauth/authorize`]
      : ['/oauth/authorize'];
    const returnPath = returnUrl.split(/[?#]/, 1)[0];
    const normalizedReturnPath =
      returnPath.length > 1 && returnPath.endsWith('/') ? returnPath.slice(0, -1) : returnPath;
    if (!authorizePaths.includes(normalizedReturnPath)) return returnUrl;
    const token = getToken();
    if (!token) return returnUrl;
    try {
      const origin = window.location.origin;
      const url = new URL(returnUrl, origin);
      url.searchParams.set('token', token);
      return `${url.pathname}${url.search}${url.hash}`;
    } catch {
      const separator = returnUrl.includes('?') ? '&' : '?';
      return `${returnUrl}${separator}token=${encodeURIComponent(token)}`;
    }
  }, [returnUrl]);

  const redirectAfterLogin = useCallback(() => {
    if (returnUrl) {
      window.location.assign(buildRedirectTarget());
    } else {
      navigate('/');
    }
  }, [buildRedirectTarget, navigate, returnUrl]);

  useEffect(() => {
    if (!auth.loading && auth.isAuthenticated) redirectAfterLogin();
  }, [auth.isAuthenticated, auth.loading, redirectAfterLogin]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const errorCode = params.get('error');
    if (errorCode) {
      if (
        errorCode === 'unable_to_get_user_info' &&
        params.has('oidc') &&
        oidcEmailClaim !== 'email'
      ) {
        setSocialError(t('auth.oidcClaimError', { claim: oidcEmailClaim }));
        return;
      }
      const i18nKey = `auth.error.${errorCode}`;
      const translated = t(i18nKey);
      setSocialError(translated !== i18nKey ? translated : t('auth.socialLoginFailed'));
    }
  }, [location.search, t, oidcEmailClaim]);

  useEffect(() => {
    const loadAuthProviders = async () => {
      const publicConfig = await getPublicConfig();
      setAllowRegistration(publicConfig.allowRegistration === true);
      const betterAuth = publicConfig.betterAuth;
      if (!betterAuth?.enabled) {
        setSocialProviders({ google: false, github: false, oidc: false });
        return;
      }
      setBetterAuthBasePath(betterAuth.basePath);
      setPasswordLoginDisabled(betterAuth.disablePasswordLogin === true);
      setOidcEmailClaim(betterAuth.providers?.oidc?.emailClaim || 'email');
      setOidcProviderId(betterAuth.providers?.oidc?.providerId || 'oidc');
      setSocialProviders({
        google: betterAuth.providers?.google?.enabled === true,
        github: betterAuth.providers?.github?.enabled === true,
        oidc: betterAuth.providers?.oidc?.enabled === true,
      });
    };
    loadAuthProviders();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSocialError(null);
    setLoading(true);
    try {
      if (!username || !password) {
        setError(t('auth.emptyFields'));
        setLoading(false);
        return;
      }
      if (registering) {
        if (password !== confirmPassword) {
          setError(t('auth.passwordsNotMatch'));
          return;
        }
        if (await register(username, password)) redirectAfterLogin();
        return;
      }
      const result = await login(username, password);
      if (result.requiresTwoFactor && result.twoFactorToken) {
        setTwoFactorToken(result.twoFactorToken);
        setTotpCode('');
        setRecoveryCode('');
        setUseRecoveryCode(false);
      } else if (result.success) {
        if (result.isUsingDefaultPassword) setShowDefaultPasswordWarning(true);
        else redirectAfterLogin();
      } else {
        const message = result.message;
        setError(
          isServerUnavailableError(message) ? t('auth.serverUnavailable') : t('auth.loginFailed'),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : undefined;
      setError(
        isServerUnavailableError(message) ? t('auth.serverUnavailable') : t('auth.loginError'),
      );
    } finally {
      setLoading(false);
    }
  };

  const handleSocialLogin = async (provider: SocialProvider) => {
    setSocialError(null);
    setSocialLoading(provider);
    try {
      if (provider === 'oidc') {
        await startOidcLogin({
          providerId: oidcProviderId,
          callbackURL: returnUrl || getAppRootPath(),
          errorCallbackURL: `${getBasePath()}/login${oidcEmailClaim === 'email' ? '' : '?oidc=1'}`,
          basePathOverride: betterAuthBasePath,
        });
        return;
      }

      const client = createBetterAuthClient(betterAuthBasePath);
      await client.signIn.social({
        provider,
        callbackURL: returnUrl || getAppRootPath(),
        errorCallbackURL: `${getBasePath()}/login`,
      });
    } catch (err) {
      console.error('Social login error:', err);
      setSocialError(t('auth.socialLoginFailed'));
      setSocialLoading(null);
    }
  };

  const handlePasskeyLogin = async () => {
    setError(null);
    setSocialError(null);
    setSocialLoading('passkey');
    try {
      const result = await loginWithPasskey();
      if (result.success) {
        redirectAfterLogin();
        return;
      }
      if (result.error === 'cancelled') setSocialError(t('auth.passkeyCancelled'));
      else if (result.error === 'insecureContext') setSocialError(t('passkeys.insecureContext'));
      else if (result.error || result.code === 'passkey_login_failed' || !result.message) {
        setSocialError(t('auth.passkeyLoginFailed'));
      } else if (isServerUnavailableError(result.message)) {
        setSocialError(t('auth.serverUnavailable'));
      } else {
        // For example a rate limit, or SSO-only sign-in switched on after the page loaded
        setSocialError(result.message);
      }
    } catch {
      setSocialError(t('auth.passkeyLoginFailed'));
    } finally {
      setSocialLoading(null);
    }
  };

  const handleTwoFactorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!twoFactorToken) return;
    setError(null);
    setSocialError(null);
    setLoading(true);
    try {
      const result = await loginWithTotp({
        twoFactorToken,
        ...(useRecoveryCode ? { recoveryCode: recoveryCode.trim() } : { code: totpCode.trim() }),
      });
      if (result.success) {
        if (result.isUsingDefaultPassword) setShowDefaultPasswordWarning(true);
        else redirectAfterLogin();
        return;
      }
      if (result.code === 'totp_locked') {
        setError(t('twoFactor.lockedError'));
      } else if (result.code === 'totp_challenge_invalid') {
        setTwoFactorToken(null);
        setError(t('twoFactor.challengeExpired'));
      } else {
        setError(
          isServerUnavailableError(result.message)
            ? t('auth.serverUnavailable')
            : t('twoFactor.invalidCode'),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : undefined;
      setError(
        isServerUnavailableError(message) ? t('auth.serverUnavailable') : t('twoFactor.invalidCode'),
      );
    } finally {
      setLoading(false);
    }
  };

  const formError = error || (registering ? auth.error : null);
  // Passkeys belong to local accounts, so they follow the password sign-in policy.
  const showPasskey = passkeySupport && !passwordLoginDisabled && !registering;
  const showAlternatives =
    showPasskey || socialProviders.google || socialProviders.github || socialProviders.oidc;

  const handleCloseWarning = () => {
    setShowDefaultPasswordWarning(false);
    redirectAfterLogin();
  };

  return (
    <div
      className="relative min-h-screen w-full overflow-hidden"
      style={{ background: 'var(--hub-bg)', color: 'var(--hub-ink)' }}
    >
      {/* Top-end controls (top-right in LTR, top-left in RTL) */}
      <div className="absolute top-3 end-4 z-20 flex items-center gap-1">
        <a
          href="https://github.com/samanhappy/mcphub"
          target="_blank"
          rel="noopener noreferrer"
          className="hub-icon-btn"
          aria-label={t('header.github')}
        >
          <GitHubIcon className="h-4 w-4" />
        </a>
        <a
          href="https://docs.mcphub.app"
          target="_blank"
          rel="noopener noreferrer"
          className="hub-icon-btn"
          aria-label={t('header.documentation')}
        >
          <BookOpen className="h-4 w-4" />
        </a>
        <ThemeSwitch />
        <LanguageSwitch />
      </div>

      {/* Subtle grid pattern (kept low-key, hair-line) */}
      <div className="pointer-events-none absolute inset-0 -z-10">
        <svg
          className="h-full w-full"
          style={{ opacity: 0.5 }}
          xmlns="http://www.w3.org/2000/svg"
        >
          <defs>
            <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
              <path
                d="M 32 0 L 0 0 0 32"
                fill="none"
                stroke="var(--hub-line-2)"
                strokeWidth="0.5"
              />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
        </svg>
      </div>

      <div className="relative mx-auto flex min-h-screen w-full max-w-md items-center justify-center px-6">
        <div className="w-full space-y-8">
          {/* Brand */}
          <div className="flex flex-col items-center gap-3">
            <div className="relative">
              <BrandLogo variant="auth" />
              <span
                className="absolute"
                style={{
                  right: -2,
                  bottom: -2,
                  width: 8,
                  height: 8,
                  borderRadius: 50,
                  background: 'var(--hub-ok)',
                  boxShadow: '0 0 0 3px var(--hub-bg)',
                }}
              />
            </div>
            <div className="text-center">
              <h1
                style={{
                  fontSize: 20,
                  fontWeight: 600,
                  letterSpacing: '-0.02em',
                  color: 'var(--hub-ink)',
                }}
              >
                {dashboardTitle}
              </h1>
              <p className="hub-sub" style={{ marginTop: 4 }}>
                {t('auth.slogan')}
              </p>
            </div>
          </div>

          {/* Login card */}
          <div
            className="hub-card"
            style={{
              padding: '22px 22px 20px',
              boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
            }}
          >
            {!passwordLoginDisabled && twoFactorToken && (
              <form className="space-y-3" onSubmit={handleTwoFactorSubmit}>
                <div className="space-y-1">
                  <div className="text-sm font-medium">{t('twoFactor.loginTitle')}</div>
                  <p className="hub-sub">
                    {useRecoveryCode
                      ? t('twoFactor.loginRecoveryPrompt')
                      : t('twoFactor.loginCodePrompt')}
                  </p>
                </div>

                <div>
                  <label htmlFor="two-factor-code" className="hub-sect block" style={{ marginBottom: 6 }}>
                    {useRecoveryCode
                      ? t('twoFactor.recoveryCodeLabel')
                      : t('twoFactor.verificationCodeLabel')}
                  </label>
                  {useRecoveryCode ? (
                    <input
                      id="two-factor-code"
                      name="recoveryCode"
                      type="text"
                      autoComplete="off"
                      required
                      autoFocus
                      className="hub-input font-mono uppercase"
                      placeholder="XXXX-XXXX"
                      value={recoveryCode}
                      onChange={(e) => setRecoveryCode(e.target.value)}
                    />
                  ) : (
                    <input
                      id="two-factor-code"
                      name="totpCode"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      required
                      autoFocus
                      className="hub-input font-mono tracking-widest"
                      placeholder="123456"
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    />
                  )}
                </div>

                {formError && (
                  <div
                    role="alert"
                    className="flex items-center gap-2"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid oklch(0.85 0.1 25)',
                      background: 'oklch(0.97 0.03 25)',
                      color: 'oklch(0.4 0.18 25)',
                      fontSize: 12.5,
                    }}
                  >
                    <AlertCircle size={13} className="flex-shrink-0" />
                    <span>{formError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="hub-btn primary w-full justify-center"
                  style={{ height: 34 }}
                >
                  {loading ? t('common.loading') : t('twoFactor.verifyAction')}
                </button>

                <div className="flex items-center justify-between pt-1 text-xs">
                  <button
                    type="button"
                    className="text-[var(--hub-ink-3)] underline hover:text-[var(--hub-ink)]"
                    onClick={() => {
                      setUseRecoveryCode((prev) => !prev);
                      setError(null);
                    }}
                  >
                    {useRecoveryCode
                      ? t('twoFactor.useAuthenticatorInstead')
                      : t('twoFactor.useRecoveryInstead')}
                  </button>
                  <button
                    type="button"
                    className="text-[var(--hub-ink-3)] hover:text-[var(--hub-ink)]"
                    onClick={() => {
                      setTwoFactorToken(null);
                      setTotpCode('');
                      setRecoveryCode('');
                      setError(null);
                    }}
                  >
                    {t('common.back')}
                  </button>
                </div>
              </form>
            )}

            {!passwordLoginDisabled && !twoFactorToken && (
              <form className="space-y-3" onSubmit={handleSubmit}>
                <div>
                  <label
                    htmlFor="username"
                    className="hub-sect block"
                    style={{ marginBottom: 6 }}
                  >
                    {t('auth.username')}
                  </label>
                  <input
                    id="username"
                    name="username"
                    type="text"
                    autoComplete="username"
                    required
                    className="hub-input"
                    placeholder={t('auth.username')}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </div>
                <div>
                  <label
                    htmlFor="password"
                    className="hub-sect block"
                    style={{ marginBottom: 6 }}
                  >
                    {t('auth.password')}
                  </label>
                  <input
                    id="password"
                    name="password"
                    type="password"
                    autoComplete={registering ? 'new-password' : 'current-password'}
                    minLength={registering ? 8 : undefined}
                    required
                    className="hub-input"
                    placeholder={t('auth.password')}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </div>

                {registering && (
                  <div>
                    <p className="hub-sub mb-3">{t('auth.passwordStrengthHint')}</p>
                    <label htmlFor="confirmPassword" className="hub-sect block mb-1.5">
                      {t('auth.confirmPassword')}
                    </label>
                    <input
                      id="confirmPassword"
                      name="confirmPassword"
                      type="password"
                      autoComplete="new-password"
                      required
                      className="hub-input"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                    />
                  </div>
                )}

                {formError && (
                  <div role="alert"
                    className="flex items-center gap-2"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid oklch(0.85 0.1 25)',
                      background: 'oklch(0.97 0.03 25)',
                      color: 'oklch(0.4 0.18 25)',
                      fontSize: 12.5,
                    }}
                  >
                    <AlertCircle size={13} className="flex-shrink-0" />
                    <span>{formError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="hub-btn primary w-full justify-center"
                  style={{ height: 34 }}
                >
                  {loading
                    ? t('common.loading')
                    : t(registering ? 'auth.createAccount' : 'auth.login')}
                </button>
                {allowRegistration && (
                  <button
                    type="button"
                    disabled={loading}
                    className="hub-btn w-full justify-center"
                    onClick={() => {
                      setRegistering(!registering);
                      setError(null);
                      setPassword('');
                      setConfirmPassword('');
                    }}
                  >
                    {t(registering ? 'auth.backToLogin' : 'auth.createAccount')}
                  </button>
                )}
              </form>
            )}

            {showAlternatives && (
              <div className={passwordLoginDisabled ? 'space-y-3' : 'mt-5 space-y-3'}>
                {!passwordLoginDisabled && twoFactorToken && (
              <form className="space-y-3" onSubmit={handleTwoFactorSubmit}>
                <div className="space-y-1">
                  <div className="text-sm font-medium">{t('twoFactor.loginTitle')}</div>
                  <p className="hub-sub">
                    {useRecoveryCode
                      ? t('twoFactor.loginRecoveryPrompt')
                      : t('twoFactor.loginCodePrompt')}
                  </p>
                </div>

                <div>
                  <label htmlFor="two-factor-code" className="hub-sect block" style={{ marginBottom: 6 }}>
                    {useRecoveryCode
                      ? t('twoFactor.recoveryCodeLabel')
                      : t('twoFactor.verificationCodeLabel')}
                  </label>
                  {useRecoveryCode ? (
                    <input
                      id="two-factor-code"
                      name="recoveryCode"
                      type="text"
                      autoComplete="off"
                      required
                      autoFocus
                      className="hub-input font-mono uppercase"
                      placeholder="XXXX-XXXX"
                      value={recoveryCode}
                      onChange={(e) => setRecoveryCode(e.target.value)}
                    />
                  ) : (
                    <input
                      id="two-factor-code"
                      name="totpCode"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      required
                      autoFocus
                      className="hub-input font-mono tracking-widest"
                      placeholder="123456"
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    />
                  )}
                </div>

                {formError && (
                  <div
                    role="alert"
                    className="flex items-center gap-2"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid oklch(0.85 0.1 25)',
                      background: 'oklch(0.97 0.03 25)',
                      color: 'oklch(0.4 0.18 25)',
                      fontSize: 12.5,
                    }}
                  >
                    <AlertCircle size={13} className="flex-shrink-0" />
                    <span>{formError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="hub-btn primary w-full justify-center"
                  style={{ height: 34 }}
                >
                  {loading ? t('common.loading') : t('twoFactor.verifyAction')}
                </button>

                <div className="flex items-center justify-between pt-1 text-xs">
                  <button
                    type="button"
                    className="text-[var(--hub-ink-3)] underline hover:text-[var(--hub-ink)]"
                    onClick={() => {
                      setUseRecoveryCode((prev) => !prev);
                      setError(null);
                    }}
                  >
                    {useRecoveryCode
                      ? t('twoFactor.useAuthenticatorInstead')
                      : t('twoFactor.useRecoveryInstead')}
                  </button>
                  <button
                    type="button"
                    className="text-[var(--hub-ink-3)] hover:text-[var(--hub-ink)]"
                    onClick={() => {
                      setTwoFactorToken(null);
                      setTotpCode('');
                      setRecoveryCode('');
                      setError(null);
                    }}
                  >
                    {t('common.back')}
                  </button>
                </div>
              </form>
            )}

            {!passwordLoginDisabled && !twoFactorToken && (
                  <div className="flex items-center gap-3">
                    <div className="h-px flex-1" style={{ background: 'var(--hub-line)' }} />
                    <span
                      className="hub-sect"
                      style={{ textTransform: 'uppercase', letterSpacing: '0.08em' }}
                    >
                      {t('auth.orContinue')}
                    </span>
                    <div className="h-px flex-1" style={{ background: 'var(--hub-line)' }} />
                  </div>
                )}

                {socialError && (
                  <div
                    role="alert"
                    className="flex items-center gap-2"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid oklch(0.85 0.1 25)',
                      background: 'oklch(0.97 0.03 25)',
                      color: 'oklch(0.4 0.18 25)',
                      fontSize: 12.5,
                    }}
                  >
                    <AlertCircle size={13} className="flex-shrink-0" />
                    <span>{socialError}</span>
                  </div>
                )}

                <div className="space-y-2">
                  {showPasskey && (
                    <button
                      type="button"
                      onClick={handlePasskeyLogin}
                      disabled={socialLoading !== null || loading}
                      className="hub-btn w-full justify-center"
                      style={{ height: 34 }}
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      {socialLoading === 'passkey'
                        ? t('auth.loggingIn')
                        : t('auth.loginWithPasskey')}
                    </button>
                  )}
                  {socialProviders.google && (
                    <button
                      type="button"
                      onClick={() => handleSocialLogin('google')}
                      disabled={socialLoading !== null}
                      className="hub-btn w-full justify-center"
                      style={{ height: 34 }}
                    >
                      {socialLoading === 'google'
                        ? t('auth.loggingIn')
                        : t('auth.loginWithGoogle')}
                    </button>
                  )}
                  {socialProviders.github && (
                    <button
                      type="button"
                      onClick={() => handleSocialLogin('github')}
                      disabled={socialLoading !== null}
                      className="hub-btn w-full justify-center"
                      style={{
                        height: 34,
                        background: 'var(--hub-ink)',
                        color: 'var(--hub-bg)',
                        borderColor: 'var(--hub-ink)',
                      }}
                    >
                      <GitHubIcon className="h-3.5 w-3.5" />
                      {socialLoading === 'github'
                        ? t('auth.loggingIn')
                        : t('auth.loginWithGithub')}
                    </button>
                  )}
                  {socialProviders.oidc && (
                    <button
                      type="button"
                      onClick={() => handleSocialLogin('oidc')}
                      disabled={socialLoading !== null}
                      className="hub-btn w-full justify-center"
                      style={{ height: 34 }}
                    >
                      {socialLoading === 'oidc'
                        ? t('auth.loggingIn')
                        : t('auth.loginWithOIDC')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          <p
            className="text-center hub-mono"
            style={{ fontSize: 11, color: 'var(--hub-ink-3)' }}
          >
            v{import.meta.env.PACKAGE_VERSION}
          </p>
        </div>
      </div>

      <DefaultPasswordWarningModal
        isOpen={showDefaultPasswordWarning}
        onClose={handleCloseWarning}
      />
    </div>
  );
};

export default LoginPage;
