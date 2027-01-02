import { useCallback, useEffect, useState } from 'react';
import type { ApiResponse } from '../types';
import type { GroupSkillPreview } from '../../../src/types/hostedSkill';
import { apiGet } from '../utils/fetchInterceptor';

export interface GroupSkillPreviewState {
  preview?: GroupSkillPreview;
  failed?: boolean;
}

/**
 * Loads the Skills a group serves, only while `open`. The request contacts the
 * member servers, so it must not run for every card on the page. A changed
 * `revision` reloads an open preview.
 */
export const useGroupSkillPreview = (groupId: string, open: boolean, revision: string) => {
  const [state, setState] = useState<GroupSkillPreviewState>({});
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void apiGet<ApiResponse<GroupSkillPreview>>(`/groups/${encodeURIComponent(groupId)}/skills`, {
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      setState(result.success && result.data ? { preview: result.data } : { failed: true });
    });
    return () => {
      controller.abort();
      setState({});
    };
  }, [groupId, open, revision, attempt]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { ...state, retry };
};
