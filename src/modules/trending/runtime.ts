import type { ModuleRuntime } from '../../core/ModuleLoader';
import type { TrendingModuleApi } from './contracts';

export class TrendingRuntime implements ModuleRuntime<TrendingModuleApi> {
  private orchestrator:
    | import('../../services/orchestration/TrendingOrchestrator').TrendingOrchestrator
    | null = null;

  async init(): Promise<void> {
    // The orchestrator is fetched lazily on the first call (the module
    // runtime itself is cheap — nothing trending-related may run at boot).
    void this.orchestrator;
  }

  async destroy(): Promise<void> {
    this.orchestrator = null;
  }

  getApi(): TrendingModuleApi {
    return {
      getTrending: async (force = false) => {
        const mod = await import(
          '../../services/orchestration/TrendingOrchestrator'
        );
        this.orchestrator = mod.TrendingOrchestrator.getInstance();
        return this.orchestrator.getTrending(force);
      },
      getTrendingFromCache: () => {
        return this.orchestrator?.getFreshCache() ?? null;
      },
    };
  }
}

export default new TrendingRuntime();
