import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw, Upload } from 'lucide-react';
import { useBranding } from '@/contexts/BrandingContext';
import { useToast } from '@/contexts/ToastContext';
import BrandLogo from '@/components/ui/BrandLogo';
import {
  resetBrandingAsset,
  uploadBrandingAsset,
  type BrandingAssetKind,
} from '@/services/configService';
import { cn } from '@/utils/cn';

const MAX_BYTES: Record<BrandingAssetKind, number> = {
  logo: 512 * 1024,
  favicon: 256 * 1024,
};

interface BrandingAssetsControlProps {
  disabled?: boolean;
}

export const BrandingAssetsControl: React.FC<BrandingAssetsControlProps> = ({
  disabled = false,
}) => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { logo, favicon, faviconUrl, defaultFaviconUrl, setBrandingAsset } = useBranding();
  const [busyByKind, setBusyByKind] = useState<Record<BrandingAssetKind, boolean>>({
    logo: false,
    favicon: false,
  });
  const [failedFaviconUrl, setFailedFaviconUrl] = useState<string | null>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const faviconInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setFailedFaviconUrl(null);
  }, [faviconUrl]);

  const handleFileChange = async (
    kind: BrandingAssetKind,
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    // Allow re-selecting the same file after a reset or failed validation.
    event.target.value = '';
    if (!file) {
      return;
    }

    if (file.size > MAX_BYTES[kind]) {
      showToast(
        t(
          kind === 'logo'
            ? 'settings.brandingLogoTooLarge'
            : 'settings.brandingFaviconTooLarge',
        ),
        'error',
      );
      return;
    }

    setBusyByKind((prev) => ({ ...prev, [kind]: true }));
    try {
      const result = await uploadBrandingAsset(kind, file);
      if (result.success && result.data) {
        setBrandingAsset(kind, {
          url: result.data.url,
          sha256: result.data.sha256,
          mimeType: result.data.mimeType,
        });
        showToast(
          t(kind === 'logo' ? 'settings.brandingLogoSaved' : 'settings.brandingFaviconSaved'),
          'success',
        );
      } else {
        showToast(
          result.message ||
            result.error ||
            t(
              kind === 'logo'
                ? 'settings.brandingLogoSaveFailed'
                : 'settings.brandingFaviconSaveFailed',
            ),
          'error',
        );
      }
    } catch {
      showToast(
        t(
          kind === 'logo'
            ? 'settings.brandingLogoSaveFailed'
            : 'settings.brandingFaviconSaveFailed',
        ),
        'error',
      );
    } finally {
      setBusyByKind((prev) => ({ ...prev, [kind]: false }));
    }
  };

  const handleReset = async (kind: BrandingAssetKind) => {
    setBusyByKind((prev) => ({ ...prev, [kind]: true }));
    try {
      const result = await resetBrandingAsset(kind);
      if (result.success) {
        setBrandingAsset(kind, null);
        showToast(
          t(kind === 'logo' ? 'settings.brandingLogoReset' : 'settings.brandingFaviconReset'),
          'success',
        );
      } else {
        showToast(
          result.message ||
            result.error ||
            t(
              kind === 'logo'
                ? 'settings.brandingLogoResetFailed'
                : 'settings.brandingFaviconResetFailed',
            ),
          'error',
        );
      }
    } catch {
      showToast(
        t(
          kind === 'logo'
            ? 'settings.brandingLogoResetFailed'
            : 'settings.brandingFaviconResetFailed',
        ),
        'error',
      );
    } finally {
      setBusyByKind((prev) => ({ ...prev, [kind]: false }));
    }
  };

  const renderAssetCard = (kind: BrandingAssetKind) => {
    const isCustom = kind === 'logo' ? Boolean(logo) : Boolean(favicon);
    const isBusy = busyByKind[kind];
    const isDisabled = disabled || isBusy;
    const inputRef = kind === 'logo' ? logoInputRef : faviconInputRef;
    const inputId = `branding-${kind}-input`;
    const accept = kind === 'logo' ? 'image/png,.png' : 'image/png,image/x-icon,.png,.ico';
    const effectiveFaviconPreviewUrl =
      faviconUrl && failedFaviconUrl !== faviconUrl ? faviconUrl : defaultFaviconUrl;

    return (
      <div
        key={kind}
        className="flex flex-col justify-between gap-3 rounded-lg border border-[var(--hub-line)] bg-[var(--hub-bg-2)] p-3.5"
      >
        <div className="flex items-start gap-3">
          <div className="grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-lg border border-[var(--hub-line)] bg-[var(--hub-bg)]">
            {kind === 'logo' ? (
              <BrandLogo variant="auth" />
            ) : (
              <img
                src={effectiveFaviconPreviewUrl}
                alt={t('settings.brandingFaviconLabel')}
                className="h-7 w-7 object-contain"
                onError={() => {
                  if (faviconUrl && failedFaviconUrl !== faviconUrl) {
                    setFailedFaviconUrl(faviconUrl);
                  }
                }}
              />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-[var(--hub-ink)]">
                {t(
                  kind === 'logo'
                    ? 'settings.brandingLogoLabel'
                    : 'settings.brandingFaviconLabel',
                )}
              </span>
              <span
                className={cn(
                  'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                  isCustom
                    ? 'bg-[var(--hub-accent-soft)] text-[var(--hub-accent)]'
                    : 'bg-[var(--hub-bg)] text-[var(--hub-ink-3)] border border-[var(--hub-line)]',
                )}
              >
                {t(isCustom ? 'settings.brandingCustomBadge' : 'settings.brandingDefaultBadge')}
              </span>
            </div>
            <p className="text-[12px] leading-relaxed text-[var(--hub-ink-2)]">
              {t(
                kind === 'logo'
                  ? 'settings.brandingLogoDescription'
                  : 'settings.brandingFaviconDescription',
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <input
            ref={inputRef}
            id={inputId}
            type="file"
            accept={accept}
            disabled={isDisabled}
            onChange={(e) => void handleFileChange(kind, e)}
            className="sr-only"
          />
          <button
            type="button"
            disabled={isDisabled}
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hub-line)] bg-[var(--hub-bg)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--hub-ink)] transition-colors hover:bg-[var(--hub-bg-3)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Upload size={13} aria-hidden="true" />
            {isBusy ? t('common.saving') : t('settings.brandingUpload')}
          </button>
          <button
            type="button"
            disabled={isDisabled || !isCustom}
            onClick={() => void handleReset(kind)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hub-line)] bg-transparent px-2.5 py-1.5 text-[12px] font-medium text-[var(--hub-ink-2)] transition-colors hover:bg-[var(--hub-bg)] hover:text-[var(--hub-ink)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw size={13} aria-hidden="true" />
            {t('settings.brandingReset')}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-2 border-t border-[var(--hub-line)] pt-3">
      <div className="grid gap-3 md:grid-cols-2">
        {renderAssetCard('logo')}
        {renderAssetCard('favicon')}
      </div>
    </div>
  );
};

export default BrandingAssetsControl;
