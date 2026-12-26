/** 搜索模块的公共类型。 */

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  rank: number;
  score: number;
  /** 融合后命中的全部引擎 */
  engines?: string[];
  publishedAt?: string;
}

export interface SearchProvider {
  readonly name: string;
  readonly weight: number;
  readonly enabled: boolean;
  /** 社交/垂类引擎更适合去掉引号和疑问词的短查询 */
  readonly preferCleaned?: boolean;
  /** 需要哪个环境变量作为 key（仅用于展示/诊断） */
  readonly requiresKey?: string;
  search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]>;
}

export interface ProviderStat {
  n: number;
  ms: number;
  error?: string | null;
  skipped?: boolean;
}

export interface SearchOutcome {
  query: string;
  cleaned: string;
  topK: number;
  hits: SearchResult[];
  stats: Record<string, ProviderStat>;
  elapsed: number;
  rounds: number;
  cached?: boolean;
}

export interface SearchBatch {
  engine: string;
  weight: number;
  hits: SearchResult[];
}
