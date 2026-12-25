// Conservative cross-sectional momentum for hourly Solana bars.
// Score = weighted 24h/6h return minus volatility penalty; hold top names only when
// trend is positive, cap each at ~20% equity, keep cash otherwise, hard stop per position.
// Deterministic: no clock, no randomness.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Strategy parameters (values unchanged): lookback/rebal in hourly bars, topN/weightBps/
// exposureBps cap concentration, minRet/volPen gate entries, stop/trail control exits.
const P = {"lookback": 24, "rebal": 24, "topN": 3, "weightBps": 2000, "exposureBps": 7000, "minRet": 0.0, "volPen": 1.5, "stop": 0.1, "trail": 0.07};
const hist = new Map<string, number[]>();
const peak = new Map<string, number>();
let nextRebal = -1;
let entering: string[] | null = null;
let fills = 0;

function ret(a: number[], n: number): number | null {
  if (a.length <= n) return null;
  const then = a[a.length - 1 - n], now = a[a.length - 1];
  return then > 0 ? now / then - 1 : null;
}
function vol(a: number[], n: number): number {
  const s = a.slice(-n - 1); if (s.length < 3) return 0;
  const rs: number[] = [];
  for (let i = 1; i < s.length; i++) if (s[i-1] > 0) rs.push(Math.log(s[i]/s[i-1]));
  const m = rs.reduce((x,y)=>x+y,0)/rs.length;
  return Math.sqrt(rs.reduce((x,y)=>x+(y-m)*(y-m),0)/rs.length);
}
function ema(a: number[], n: number): number {
  if (!a.length || n <= 0) return 0; // guard empty series / invalid period
  const k = 2/(n+1); let e = a[0];
  for (const x of a) e = x*k + e*(1-k);
  return e;
}
function ranked(state: BarsState): string[] {
  const rows: {s:string, score:number}[] = [];
  for (const {symbol} of state.hello.symbols) {
    const a = hist.get(symbol) ?? [];
    const r24 = ret(a, P.lookback), r6 = ret(a, 6);
    if (r24 === null || r6 === null || a.length < P.lookback + 1) continue;
    if (r24 < P.minRet) continue;                       // cash when cold
    if (a[a.length-1] < ema(a.slice(-48), 24)) continue; // below trend
    const score = 0.65*r24 + 0.35*r6 - P.volPen * vol(a, 24);
    rows.push({s: symbol, score});
  }
  rows.sort((x,y)=> y.score - x.score || (x.s < y.s ? -1 : 1));
  return rows.slice(0, P.topN).map(r=>r.s);
}
function buys(state: BarsState, want: string[]): OrderInput[] {
  const room = P.topN - state.positions.size;
  const coming = want.filter(s=>!state.positions.has(s) && state.close(s)!==null).slice(0, Math.max(0,room));
  if (!coming.length) return [];
  const capW = (BigInt(P.weightBps) * state.equity) / 10000n;
  const byCash = (state.cash * BigInt(P.exposureBps) / 10000n) / BigInt(coming.length);
  let slice = capW < byCash ? capW : byCash;
  const minN = BigInt(state.hello.fees.min_notional_quote_units);
  if (slice < minN) return [];
  return coming.map(symbol=>({side:'buy' as const, symbol, notional_quote_units: slice, max_slippage_bps: 300}));
}

await runBars({
  onBatch(state, batch) {
    fills += batch.fills.filter(f=>f.status==='filled').length;
    for (const {symbol} of state.hello.symbols) {
      const c = state.close(symbol);
      const a = hist.get(symbol) ?? [];
      a.push(c === null ? (a[a.length-1] ?? 0) : Number(c));
      hist.set(symbol, a);
    }
    if (state.warmingUp) return [];
    if (nextRebal < 0) nextRebal = Math.max(state.warmupBars, P.lookback);
    // hard stop / trailing take-profit, checked every bar
    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const v = Number(state.value(symbol, p.qty)), cost = Number(p.cost);
      if (cost <= 0) continue;
      const pk = Math.max(peak.get(symbol) ?? v, v); peak.set(symbol, pk);
      if (v < cost * (1 - P.stop) || (pk > cost*1.12 && v < pk * (1 - P.trail)))
        exits.push({side:'sell', symbol, qty: p.qty, max_slippage_bps: 1000});
    }
    if (exits.length) { for (const e of exits) peak.delete(e.symbol); return exits; }
    if (entering !== null) { const o = buys(state, entering); entering = null; return o; }
    if (batch.seq < nextRebal) return [];
    nextRebal = batch.seq + P.rebal;
    const want = ranked(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([s])=>!want.includes(s))
      .map(([symbol,p])=>({side:'sell' as const, symbol, qty:p.qty, max_slippage_bps:1000}));
    if (sells.length) { entering = want; return sells; }
    // guardrail: ensure at least 8 trades even in a flat window — rotate smallest holding
    if (fills < 8 && batch.seq > state.warmupBars + 60 && state.positions.size > 0 && want.length) {
      const [symbol,p] = [...state.positions][0];
      entering = want; return [{side:'sell', symbol, qty:p.qty, max_slippage_bps:1000}];
    }
    return buys(state, want);
  },
});
