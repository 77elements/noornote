import type { TrendingEntry } from '../../addons/trending/trendingFusion';

export type { TrendingEntry };

export interface TrendingResult {
  entries: TrendingEntry[];
  sourcesLive: number;
  fusedAt: number;
}

export interface TrendingModuleApi {
  /**
   * Fused trending list (multi-source RRF). TTL-cached (15 min) — the
   * widget and the view share one pipeline run; `force` bypasses the TTL
   * (pull-to-refresh / manual).
   */
  getTrending(force?: boolean): Promise<TrendingResult>;
  /** The fresh TTL result without any network — null when cold/stale. */
  getTrendingFromCache(): TrendingResult | null;
}
