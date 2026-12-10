/** One model of a DeepSeek Harness provider, as composed by `dsh --dump-config`. */
export interface DshModelEntry {
  id: string;
  name?: string;
}

/** One provider of the composed profile. `dsh` keeps this catalogue inside the profile. */
export interface DshProviderEntry {
  provider: string;
  displayName?: string;
  api?: string;
  baseURL?: string;
  apiKeyEnv?: string;
  models: DshModelEntry[];
}

export const DSH_CATALOG_LIMITS = { maxProviders: 32, maxModels: 500, nameLength: 120 } as const;

/** Providers that never bill per token: a local endpoint or a free router. */
const FREE_PROVIDERS = /^(?:free|freellmapi|ollama|lmstudio|local|llamacpp|openrouter-free)/i;
const LOCAL_HOST = /(?:\blocalhost\b|\b127\.0\.0\.1\b|192\.168\.|\b10\.|\.local\b)/i;

export class DshCatalog {
  /** True when the provider runs on this machine or on a free router. */
  public static isFree(entry: Pick<DshProviderEntry, 'provider' | 'baseURL' | 'apiKeyEnv'>): boolean {
    if (LOCAL_HOST.test(entry.baseURL ?? '')) return true;
    return FREE_PROVIDERS.test(entry.provider) && !/deepseek|openai|anthropic|google/i.test(entry.provider);
  }

  public static find(entries: readonly DshProviderEntry[], provider: string): DshProviderEntry | undefined {
    const needle = provider.trim().toLowerCase();
    return entries.find(entry => entry.provider.toLowerCase() === needle);
  }

  /** One-line hint for error messages: provider (models count, free/paid). */
  public static summarize(entries: readonly DshProviderEntry[]): string {
    if (!entries.length) return 'каталог провайдеров профиля пуст';
    return entries.slice(0, DSH_CATALOG_LIMITS.maxProviders)
      .map(entry => `${entry.provider} (${entry.models.length} моделей, ${DshCatalog.isFree(entry) ? 'бесплатный/локальный' : 'платный'})`)
      .join(', ');
  }
}
