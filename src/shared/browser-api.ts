// Typed access to extension APIs that WXT's `browser` typing
// does not expose in every context (sidePanel, downloads) and
// to requestIdleCallback, which is not in every TS lib target.
//
// R1 refactor: this is the ONE audited escape hatch. Call sites
// previously repeated `browser as unknown as {...}` five times
// with slightly different shapes; they now share these types.
// Behaviour is unchanged: each helper returns the API object
// when present and undefined when the context lacks it, exactly
// as the inline casts did.

export interface SidePanelApi {
  open: (opts?: { tabId?: number; windowId?: number }) => Promise<void>;
}

export interface DownloadsApi {
  download: (opts: { url: string; filename: string; saveAs?: boolean }) => Promise<number>;
}

export interface IdleCallbackApi {
  requestIdleCallback?: (cb: () => void) => number;
  cancelIdleCallback?: (handle: number) => void;
}

/** The single cast: view an opaque host object as a record so
 *  optional APIs can be read without scattering `as unknown as`
 *  across entrypoints. */
function asRecord(source: unknown): Record<string, unknown> {
  return source as Record<string, unknown>;
}

export function getSidePanelApi(source: unknown = browser): SidePanelApi | undefined {
  return asRecord(source).sidePanel as SidePanelApi | undefined;
}

export function getDownloadsApi(source: unknown = browser): DownloadsApi | undefined {
  return asRecord(source).downloads as DownloadsApi | undefined;
}

export function getIdleCallbackApi(source: unknown = window): IdleCallbackApi {
  return asRecord(source) as IdleCallbackApi;
}
