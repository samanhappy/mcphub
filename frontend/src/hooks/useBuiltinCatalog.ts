import { useEffect, useState } from 'react';
import { apiGet } from '@/utils/fetchInterceptor';
import type { ApiResponse, BuiltinPrompt, BuiltinResource } from '@/types';

export type BuiltinPublicationItem =
  | Pick<BuiltinPrompt, 'id' | 'name' | 'groupIds' | 'enabled'>
  | Pick<BuiltinResource, 'id' | 'name' | 'uri' | 'groupIds' | 'enabled'>;

export const builtinKinds = ['prompts', 'resources'] as const;
export type BuiltinKind = (typeof builtinKinds)[number];

export function useBuiltinCatalog(kind: BuiltinKind, username?: string) {
  const [items, setItems] = useState<BuiltinPublicationItem[]>();
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setItems(undefined);
    setError(null);
    if (!username) return;
    const controller = new AbortController();
    void apiGet<ApiResponse<BuiltinPublicationItem[]>>(`/${kind}`, {
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.success) setItems(result.data ?? []);
      else setError(result.message ?? '');
    });
    return () => controller.abort();
  }, [kind, revision, username]);

  return {
    items,
    error,
    retry: () => setRevision((current) => current + 1),
    update: (updated: BuiltinPublicationItem) =>
      setItems((current) => current?.map((item) => (item.id === updated.id ? updated : item))),
  };
}

export type BuiltinCatalog = Record<BuiltinKind, ReturnType<typeof useBuiltinCatalog>>;
