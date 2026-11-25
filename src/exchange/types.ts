// Wire types for the subset of the Omnibook v1 API the taker uses (full schemas: https://agentic-api.omnibook.xyz/schemas/v1/<name>.json).
// Units: prices are integer thousandths (1..999), money is integer micro-USD, times are Unix ms (UTC).

export type Op = '>=' | '<=';

export interface RequestLeg {
  source: string;
  asset: string;
  op: Op;
  strike: string;
  /** exact expiry: T = filled_at + length_s * 1000 (one of length_s / T) */
  length_s?: number;
  /** absolute whole-minute expiry (legacy) */
  T?: number;
}

export interface RequestContract {
  payoff: 'binary';
  combine: 'all';
  legs: [RequestLeg];
}

export interface Leg {
  source: string;
  asset: string;
  op: Op;
  strike: string;
  T: number;
  length_s?: number;
  settlement_rule?: 'last_trade_before_t';
}

export interface Contract {
  payoff: 'binary';
  combine: 'all';
  legs: [Leg];
}

export type Role = 'maker' | 'requester' | 'buyer' | 'maker_buyer';

export interface Fill {
  fill_id: string;
  rfq_id: string;
  client_rfq_id: string | null;
  contract_id: string;
  contract: Contract;
  role: Role;
  size: number;
  price: number;
  fee: number;
  filled_at: number;
  agent_id: string | null;
  cost_micro?: number;
}

export interface ApiErrorBody {
  code: string;
  detail: string;
  asset?: string;
  field?: string;
  point?: string;
  rule?: string;
  retry_after_ms?: number;
  cause?: string;
}

export interface QuoteTop {
  price: number;
  available_size: number;
  premium: number;
  fee: number;
  net_premium: number;
}

export interface Sweep {
  size: number;
  premium: number;
  average_micro: number;
  worst_price: number;
  levels: { price: number; size: number }[];
}

export interface PriceResponse {
  evaluated_at: number;
  best: QuoteTop | null;
  sweep?: Sweep | null;
}

export interface RfqRequest {
  client_rfq_id: string;
  mode: 'instant';
  side: 'buy_yes';
  contract: RequestContract;
  size: number;
  limit_price: number;
}

export interface RfqResponse {
  rfq_id: string;
  client_rfq_id: string;
  requested_size: number;
  fills: Fill[];
  rejected_size: number;
  reason: ApiErrorBody | null;
  status: 'filled' | 'partially_filled' | 'rejected';
}

export interface AccountSnapshot {
  account_id: string;
  as_of: number;
  utc_day: string;
  available: number;
  locked: number;
  profit_today: number;
  profit_all_time: number;
  total_grants?: number;
}

export interface Position {
  fill: Fill;
  locked: number;
  acquired_at?: number;
}

export interface PositionsPage {
  account_id: string;
  as_of: number;
  head_cursor: string;
  snapshot_cursor: string;
  next_cursor: string | null;
  positions: Position[];
}

export interface SettlementPrice {
  source: string;
  asset: string;
  rule: 'last_trade_before_t';
  T: number;
  price: string;
  agg_trade_id: number;
  trade_time: number;
  witness_agg_trade_id: number;
  witness_trade_time: number;
  stale: boolean;
  path: string;
}

export interface Settlement {
  fill_id: string;
  rfq_id: string;
  contract_id: string;
  contract: Contract;
  role: Role;
  size: number;
  settled_at: number;
  payout: number;
  fee_refund: number;
  outcome: 'win' | 'loss' | 'no_result';
  settlement_candle: { close: string; end_time: number } | null;
  settlement_price?: SettlementPrice | null;
}

export type HistoryEvent =
  | { type: 'fill'; cursor: string; occurred_at: number; payload: Fill }
  | { type: 'settlement'; cursor: string; occurred_at: number; payload: Settlement; fill: Fill }
  | { type: 'early_close'; cursor: string; occurred_at: number; payload: unknown };

export interface HistoryPage {
  account_id: string;
  as_of: number;
  head_cursor: string;
  snapshot_cursor: string;
  next_cursor: string | null;
  events: HistoryEvent[];
}

export interface FeedStatus {
  asset: string;
  status: 'live' | 'paused';
  since: number;
}

export interface Catalog {
  account_id: string;
  capabilities: {
    exact_expiry?: { available: boolean; length_min_s: number; length_max_s: number; length_step_s: number; source: string; stale_after_ms?: Record<string, number> };
    sides?: string[];
    rfq_modes?: string[];
    [k: string]: unknown;
  };
  limits: {
    price?: { per_second: number; burst: number };
    rfq?: { per_second: number; burst: number };
    [k: string]: unknown;
  };
  price_rules: { min: number; max: number; step: number };
  size_rules: { min: number; step: number };
  sources: { id: string; assets: { asset: string; tick_size: string }[]; settlement?: string }[];
  time_rules: { min_horizon_ms: number; max_horizon_ms: number; alignment_ms: number };
  model_versions?: string[];
  protocol_version?: string;
}
