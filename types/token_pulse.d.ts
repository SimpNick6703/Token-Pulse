declare module 'sidecar_sdk' {
  export interface ResponseOptions {
    contentType?: string;
    status?: number;
    headers?: Record<string, string>;
  }

  export class Response {
    body: string | Buffer | Uint8Array;
    contentType: string;
    status: number;
    headers?: Record<string, string>;
    constructor(body: string | Buffer | Uint8Array, options?: ResponseOptions);
  }

  export class SidecarApp {
    readonly config: {
      projectId?: string;
      conversationId?: string;
    };
    sendMessage(conversationId: string, message: string, options?: { title?: string; projectId?: string }): Record<string, unknown>;
    startConversation(message: string, options?: { model?: string; projectId?: string }): Record<string, unknown>;
    getConversationMetadata(conversationId: string): Record<string, unknown>;
    page(path: string, handler: () => string | Response | Promise<string | Response>): void;
    api(
      path: string,
      handler: (data: Record<string, string | undefined>) => unknown | Response | Promise<unknown | Response>,
      method?: string,
    ): void;
    run(): Promise<import('node:http').Server>;
    close(): Promise<void>;
  }
}

interface SyncMetaState {
  syncing?: boolean;
  lastSyncedAt?: number;
  syncSeq?: number;
  lastDurationMs?: number;
}

interface PricingModelSpec {
  provider?: string;
  input: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  cacheRead?: number;
  output: number;
  contextTier?: {
    threshold: number;
    input: number;
    cacheWrite5m?: number;
    cacheWrite1h?: number;
    cacheRead?: number;
    output: number;
  };
}

interface PricingResponse {
  source?: string;
  sourceUrl?: string;
  verifiedAt?: string;
  fromCache?: boolean;
  modelCount?: number;
  models: Record<string, PricingModelSpec>;
  aliases?: Record<string, string>;
}

interface PricingRefreshResponse {
  ok?: boolean;
  rateLimited?: boolean;
  throttled?: boolean;
  notModified?: boolean;
  retryAfterSec?: number;
  updatedModels?: number;
  verifiedAt?: string;
  error?: string;
}

interface PurgeResponse {
  purgedSessions: number;
  purgedTurns: number;
}

interface TokenTotals {
  turns: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  cacheReadTokens: number;
  totalInput: number;
  outputTokens: number;
  thinkingTokens?: number;
  grandTotal: number;
  cacheHitPct: number;
  costWithCache: number;
  costWithoutCache?: number;
  cacheSavings: number;
  agents?: number;
  unknownModelTurns?: number;
  unknownModelTokens?: number;
  outputOnlyTurns?: number;
  outputOnlyCost?: number;
}

interface ModelSummaryRow {
  model: string;
  turns: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  grandTotal: number;
  cacheHitPct: number;
  costWithCache: number;
  costWithoutCache: number;
  exactRateTurns: number;
  contextCliffTurns: number;
  rateSample?: {
    matchedModel: string;
    rateSource: string;
    input: number;
    cacheWrite5m: number;
    cacheWrite1h: number;
    cacheRead: number;
    output: number;
  } | null;
}

interface ModelTimelineSegment {
  model: string;
  turns: number;
  startTurn: number;
  endTurn: number;
  grandTotal?: number;
  costWithCache?: number;
}

interface SessionAgentNode {
  sessionKey: string;
  conversationId: string;
  role: string;
  title: string;
  status: string;
  telemetryMode: string;
  primaryModel: string;
  turns: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  grandTotal: number;
  cacheHitPct: number;
  costWithCache: number;
}

interface SessionDetail {
  sessionKey: string;
  conversationId: string;
  harness: string;
  harnessLabel: string;
  status: string;
  workspace: string;
  telemetryMode: string;
  modelsUsed: string[];
  modelSwitches: number;
  modelTimeline: ModelTimelineSegment[];
  isFallback: boolean;
  isPinnedInspect: boolean;
  title: string;
  totals: TokenTotals;
  byModel: ModelSummaryRow[];
  agents: SessionAgentNode[];
  concurrent: Array<{
    sessionKey: string;
    harness: string;
    harnessLabel: string;
    conversationId: string;
    title: string;
    turns: number;
    grandTotal: number;
    costWithCache: number;
  }>;
  turnSeries: Array<ChartItem>;
}

interface SessionListRow {
  sessionKey: string;
  harness: string;
  harnessLabel: string;
  conversationId: string;
  title: string;
  role: string;
  parentId: string;
  workspace: string;
  primaryModel: string;
  modelsUsed: string[];
  modelSwitches: number;
  status: string;
  telemetryMode: string;
  turns: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  grandTotal: number;
  cacheHitPct: number;
  costWithCache: number;
  costWithoutCache: number;
  cacheSavings: number;
  lastTsMs: number;
}

interface WindowSummary extends TokenTotals {
  conversations: number;
  planUsd: number;
  proratedPlanUsd: number;
  planWindowDays: number;
  apiValueMultiple: number | null;
  netSavingsVsPlan: number | null;
  projectedMonthlyUsd: number | null;
  byModel: ModelSummaryRow[];
  byHarness: Array<{
    harness: string;
    harnessLabel: string;
    sessions: number;
    turns: number;
    inputTokens: number;
    cacheWriteTokens: number;
    cacheWrite5mTokens: number;
    cacheWrite1hTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    grandTotal: number;
    cacheHitPct: number;
    costWithCache: number;
    costWithoutCache: number;
  }>;
  byWorkspace: Array<{
    workspace: string;
    sessions: number;
    turns: number;
    grandTotal: number;
    cacheHitPct: number;
    costWithCache: number;
  }>;
  dailySeries: Array<ChartItem>;
}

interface TokenSnapshot {
  unchanged?: boolean;
  etag?: string;
  generatedAt?: number;
  convId?: string;
  waitingForFirstTurn?: boolean;
  window?: string;
  tier?: string;
  harness?: string;
  statusFilter?: string;
  workspaceFilter?: string;
  filteredSessionCount?: number;
  planUsd?: number;
  syncStatus?: SyncMetaState;
  harnessCounts?: Record<string, number>;
  statusCounts?: { active: number; deleted: number; archived: number };
  pricingMeta?: {
    source?: string;
    verifiedAt?: string;
    fromCache?: boolean;
    modelCount?: number;
  };
  currentSession: SessionDetail | null;
  windowSummary?: WindowSummary;
  sessions?: SessionListRow[];
}

interface ChartItem {
  label?: string;
  idx?: number;
  model?: string;
  inputTokens: number;
  cacheWriteTokens?: number;
  cacheReadTokens: number;
  outputTokens: number;
  grandTotal?: number;
  cacheHitPct?: number;
  costWithCache?: number;
}

interface TokenPulseNamespace {
  $: (id: string) => HTMLElement;
  el: <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string | number,
  ) => HTMLElementTagNameMap[K];
  svgEl: (tag: string, attrs?: Record<string, string | number>) => SVGElement;
  fmtTokens: (n?: number) => string;
  fmtUsd: (n?: number) => string;
  fmtRate: (n?: number) => string;
  apiFetch: <T = TokenSnapshot>(path: string, options?: RequestInit, timeoutMs?: number) => Promise<T>;
  currentConvId: () => string;
  buildCacheRing: (pct: number, isOutputOnly?: boolean) => SVGElement;
  buildProportionBar: (totals: Partial<TokenTotals>) => HTMLElement;
  renderKpis: (container: HTMLElement | null, totals: TokenTotals, extraLabel?: string) => void;
  renderStackedChart: (box: HTMLElement | null, items: Array<ChartItem>, labelFn?: (item: ChartItem) => string) => void;
  renderRatesTab: (pricingData: PricingResponse | null, searchQuery?: string) => void;
  renderSessionTab: (
    snap: TokenSnapshot,
    callbacks?: {
      onResetInspect?: () => void;
      onInspectSession?: (row: { sessionKey: string }) => void;
      onOpenChat?: (row: { conversationId: string; harness?: string; status?: string }) => void;
      onOpenHistory?: () => void;
    },
  ) => void;
  renderWindowTab: (
    snap: TokenSnapshot,
    callbacks?: { onSelectWorkspace?: (workspace: string) => void },
  ) => void;
  createSessionsTable: (options: { onInspect: (row: SessionListRow) => void }) => {
    render: (sessions: Array<SessionListRow> | undefined, searchQuery: string) => void;
  };
}

interface Window {
  TP?: TokenPulseNamespace;
  sidecar?: {
    fetch?: typeof fetch;
    conversationId?: string;
    ui?: {
      toggleConversation?: (conversationId: string) => void;
    };
  };
}
