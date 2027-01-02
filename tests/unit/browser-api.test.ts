import { describe, expect, it, vi } from 'vitest';

import {
  getDownloadsApi,
  getIdleCallbackApi,
  getSidePanelApi,
} from '../../src/shared/browser-api';
import {
  setActivityPart,
  type ActivityPart,
  type ActivityPartMap,
} from '../../src/services/repository-service';

describe('browser-api helpers (R1)', () => {
  it('returns the sidePanel API when present, undefined when absent', async () => {
    const open = vi.fn(async () => undefined);
    expect(getSidePanelApi({ sidePanel: { open } })?.open).toBe(open);
    expect(getSidePanelApi({})).toBeUndefined();
    await getSidePanelApi({ sidePanel: { open } })?.open({ tabId: 7 });
    expect(open).toHaveBeenCalledWith({ tabId: 7 });
  });

  it('returns the downloads API when present, undefined when absent', async () => {
    const download = vi.fn(async () => 42);
    expect(getDownloadsApi({ downloads: { download } })?.download).toBe(download);
    expect(getDownloadsApi({})).toBeUndefined();
    await expect(
      getDownloadsApi({ downloads: { download } })?.download({
        url: 'blob:x',
        filename: 'a.json',
        saveAs: false,
      }),
    ).resolves.toBe(42);
  });

  it('exposes idle-callback functions only when the host provides them', () => {
    const requestIdleCallback = vi.fn(() => 3);
    const api = getIdleCallbackApi({ requestIdleCallback });
    expect(api.requestIdleCallback).toBe(requestIdleCallback);
    expect(api.cancelIdleCallback).toBeUndefined();
    expect(getIdleCallbackApi({}).requestIdleCallback).toBeUndefined();
  });
});

describe('setActivityPart (R1)', () => {
  it('stores the part under its endpoint key', () => {
    const empty = (endpoint: ActivityPart['endpoint']): ActivityPart => ({
      endpoint,
      data: null,
      truncated: false,
      error: null,
      rateLimit: null,
    });
    const parts = {
      contributors: empty('contributors'),
      commits: empty('commits'),
      releases: empty('releases'),
      issues: empty('issues'),
      pulls: empty('pulls'),
      communityProfile: empty('communityProfile'),
      ci: empty('ci'),
      commitActivity: empty('commitActivity'),
    } as ActivityPartMap;
    const replacement: ActivityPart<'ci'> = {
      endpoint: 'ci',
      data: true,
      truncated: false,
      error: null,
      rateLimit: null,
    };
    setActivityPart(parts, 'ci', replacement);
    expect(parts.ci).toBe(replacement);
    expect(parts.commits.endpoint).toBe('commits');
  });
});
