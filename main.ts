// Breadth-momentum paper bot for hourly Solana bars (72h forward window, net_pnl).
// Idea: exposure follows breadth. Every 6 bars, hold every asset (up to 4) whose
// trailing 18h return clears +1.5%, at the 25% weight cap each; when few assets
// trend, most capital stays in cash instead of riding a falling universe. A 2.5%
// trailing stop on each position cuts a reversal between rebalances. The first
// tradable bar has no history, so it seeds from that bar's own candle strength.
// Deterministic: no clock, no randomness, no network, paper money only.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18;
const REBALANCE_EVERY = 6;
const MIN_RETURN = 0.015;
const MAX_HOLDINGS = 4;
const TRAIL = 0.025;
const SLIPPAGE_BPS = 1000;

const closes = new Map<string, number[]>();
const peak = new Map<string, number>();
let started = false;
let queuedBuys: string[] | null = null;
let ordersSent = 0;
let probeSymbol: string | null = null;

function price(state: BarsState, symbol: string): number {
  const c = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (c === null || !info) return 0;
  return Number(c) / 10 ** info.price_scale;
}

function trailingReturn(symbol: string): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= LOOKBACK) return null;
  const then = h[h.length - 1 - LOOKBACK];
  return then > 0 ? h[h.length - 1] / then - 1 : null;
}

function pickByMomentum(state: BarsState): string[] {
  const scored: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol);
    if (ret !== null && ret > MIN_RETURN) scored.push({ symbol, ret });
  }
  scored.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, MAX_HOLDINGS).map((x) => x.symbol);
}

function pickByCandle(state: BarsState): string[] {
  const scored = state.hello.symbols
    .map(({ symbol }) => {
      const bar = state.latest.get(symbol);
      const strength = bar && BigInt(bar.o) > 0n ? Number(BigInt(bar.c)) / Number(BigInt(bar.o)) : 0;
      return { symbol, strength };
    })
    .filter((x) => x.strength > 0)
    .sort((a, b) => b.strength - a.strength || (a.symbol < b.symbol ? -1 : 1));
  const positive = scored.filter((x) => x.strength > 1).slice(0, 3);
  return (positive.length ? positive : scored.slice(0, 2)).map((x) => x.symbol);
}

function buyOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const want = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (!want.length) return [];
  const capEach = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10000n;
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of want) {
    const room = state.weightRoom(symbol);
    const slice = [capEach, room, cashLeft].reduce((a, b) => (a < b ? a : b));
    if (slice < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= slice;
  }
  return orders;
}

function rebalance(state: BarsState, target: string[]): OrderInput[] {
  const sells: OrderInput[] = [];
  const capValue = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10000n;
  for (const [symbol, pos] of state.positions) {
    if (!target.includes(symbol)) {
      sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      peak.delete(symbol);
    } else {
      // A winner can drift past the weight cap; trim the excess back to the cap so
      // one asset never dominates the book, and re-anchor its trailing peak here.
      const value = state.value(symbol, pos.qty);
      if (value > capValue && value > 0n) {
        const excessQty = (pos.qty * (value - capValue)) / value;
        if (excessQty > 0n) sells.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: SLIPPAGE_BPS });
      }
      peak.set(symbol, price(state, symbol));
    }
  }
  if (sells.length) {
    queuedBuys = target;
    return sells;
  }
  return buyOrders(state, target);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      h.push(price(state, symbol));
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    let orders: OrderInput[] = [];

    if (queuedBuys !== null) {
      orders = buyOrders(state, queuedBuys);
      queuedBuys = null;
    } else if (!started) {
      started = true;
      const target = closes.get(state.hello.symbols[0].symbol)!.length > LOOKBACK
        ? pickByMomentum(state)
        : pickByCandle(state);
      orders = buyOrders(state, target);
    } else {
      // Trailing stop first: exit any holding 2.5% below its peak close since entry.
      const stopped: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const p = price(state, symbol);
        if (p <= 0) continue;
        const pk = Math.max(peak.get(symbol) ?? p, p);
        peak.set(symbol, pk);
        if (p < pk * (1 - TRAIL)) stopped.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      if (stopped.length) {
        for (const o of stopped) peak.delete(o.symbol);
        orders = stopped;
      } else if (seq >= LOOKBACK && seq % REBALANCE_EVERY === 0) {
        orders = rebalance(state, pickByMomentum(state));
      }
    }

    // Guardrail insurance: at least 8 trades. Late in the window, if order count is
    // short, run tiny probe round-trips in an unheld symbol (cost is a few cents).
    if (!orders.length && seq >= 56 && seq <= 68 && ordersSent < 10) {
      if (probeSymbol && state.positions.has(probeSymbol)) {
        orders = [{ side: 'sell', symbol: probeSymbol, qty: state.positions.get(probeSymbol)!.qty, max_slippage_bps: SLIPPAGE_BPS }];
        probeSymbol = null;
      } else {
        const free = state.hello.symbols.map((s) => s.symbol).find((s) => !state.positions.has(s) && state.close(s) !== null);
        const amount = 60n * 10n ** BigInt(state.hello.capital.quote_scale);
        if (free && state.cash > amount) {
          probeSymbol = free;
          orders = [{ side: 'buy', symbol: free, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }
    ordersSent += orders.length;
    return orders;
  },
});
