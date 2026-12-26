import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getPublicConfig,
  type BrandingAssetKind,
  type PublicBrandingAsset,
} from '../services/configService';
import { getBasePath } from '../utils/runtime';

interface BrandingContextValue {
  dashboardName: string;
  dashboardTitle: string;
  logo: PublicBrandingAsset | null;
  favicon: PublicBrandingAsset | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  defaultFaviconUrl: string;
  setDashboardName: (name: string) => void;
  setBrandingAsset: (kind: BrandingAssetKind, asset: PublicBrandingAsset | null) => void;
  refreshBranding: () => Promise<void>;
}

const BrandingContext = createContext<BrandingContextValue | null>(null);

let cachedDefaultFaviconUrl: string | null = null;

const getDefaultFaviconUrl = (): string => {
  if (cachedDefaultFaviconUrl) {
    return cachedDefaultFaviconUrl;
  }
  if (typeof document !== 'undefined') {
    const existingHref = document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href;
    if (existingHref) {
      cachedDefaultFaviconUrl = existingHref;
      return existingHref;
    }
  }
  return `${getBasePath()}/favicon.ico`;
};

const syncDocumentFavicon = (asset: PublicBrandingAsset | null): void => {
  if (typeof document === 'undefined' || !document.head) {
    return;
  }

  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }

  if (asset?.url) {
    link.type = asset.mimeType || 'image/png';
    link.href = asset.url;
  } else {
    link.type = 'image/x-icon';
    link.href = getDefaultFaviconUrl();
  }
};

export const BrandingProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation();
  const [dashboardName, setDashboardName] = useState('');
  const [logo, setLogo] = useState<PublicBrandingAsset | null>(null);
  const [favicon, setFavicon] = useState<PublicBrandingAsset | null>(null);
  const [defaultFaviconUrl] = useState<string>(() => getDefaultFaviconUrl());
  const dashboardTitle = dashboardName || t('app.title');

  const refreshBranding = useCallback(async () => {
    const config = await getPublicConfig();
    setDashboardName(config.dashboardName?.trim() || '');
    setLogo(config.branding?.logo ?? null);
    setFavicon(config.branding?.favicon ?? null);
  }, []);

  useEffect(() => {
    let active = true;
    void getPublicConfig().then((config) => {
      if (!active) return;
      setDashboardName(config.dashboardName?.trim() || '');
      setLogo(config.branding?.logo ?? null);
      setFavicon(config.branding?.favicon ?? null);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    document.title = dashboardName || 'MCPHub Dashboard';
  }, [dashboardName]);

  useEffect(() => {
    syncDocumentFavicon(favicon);
  }, [favicon]);

  const setBrandingAsset = useCallback(
    (kind: BrandingAssetKind, asset: PublicBrandingAsset | null) => {
      if (kind === 'logo') {
        setLogo(asset);
      } else {
        setFavicon(asset);
      }
    },
    [],
  );

  return (
    <BrandingContext.Provider
      value={{
        dashboardName,
        dashboardTitle,
        logo,
        favicon,
        logoUrl: logo?.url ?? null,
        faviconUrl: favicon?.url ?? null,
        defaultFaviconUrl,
        setDashboardName,
        setBrandingAsset,
        refreshBranding,
      }}
    >
      {children}
    </BrandingContext.Provider>
  );
};

export const useBranding = () => {
  const context = useContext(BrandingContext);
  if (!context) throw new Error('useBranding must be used within a BrandingProvider');
  return context;
};
