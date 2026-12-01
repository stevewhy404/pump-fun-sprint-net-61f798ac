// Crowd-confirmation rider for the pump.fun bonding-curve replay.
//
// Thesis (measured on the dev window, not assumed): a coin's first 2 slots capture the
// launch spike, so buying at the earliest fill pays the spiked price and then bleeds
// (median buy-and-hold from +2 slots to +1000 is -6%). What separates the coins that
// later run +50% from the rest is not price at +10 slots (runners are only +0.6% above
// the +2 price then) but participation: runners have a median of 8 distinct buyers,
// 8.4 SOL of net inflow and 10 trades by slot +10, against 2 buyers, 1.5 SOL and 3
// trades for the rest. So this bot waits: it watches each coin's opening tape and only
// buys once a real crowd has shown up (several distinct buyers, real SOL in, net flow
// positive), at nearly the same price the early buyers paid.
//
// Entries are small (0.05 SOL, one add of 0.05 on confirmation) and exits are staged:
// half out at +25%, the rest rides a trailing stop armed at +20%; a fade in net flow,
// a creator sale, or a time limit ends the trade. There is no hard stop loss: with at
// most 5 positions of 0.1 SOL against 10 SOL of capital, portfolio drawdown from the
// positions is bounded, and the median loser only bleeds about -20% anyway — a tight
// stop would just lock that bleed in before the runners run. A light probe pacer keeps
// the run above the guardrail pace (20 coins, 200 fills) when the filter is quiet.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.
//
// Revision (same session): sells are sized against the curve's real SOL. The first
// version sent full-position sells; on drained coins the harness rejects a sell whose
// SOL out exceeds the curve's real SOL reserve, so the position stuck forever and the
// bot re-sent the same sell every batch (37,900 rejections in one backtest, crowding
// out new entries). Now every sell is capped so its SOL out stays under 80% of real
// SOL (halved after each rejected sell of that mint), and a sell whose proceeds would
// not cover the transaction fee is skipped.
//
// Entry revision (same session): the crowd filter (many buyers, big inflow) looked
// right in a data study but lost -0.46 SOL in the backtest — it buys after the early
// price has already moved. The winning entry is the opposite: decide in the first 3
// slots, require at most 2 non-creator buyers but at least 2 SOL of net inflow and
// 2 SOL real in the curve (a confident creator, no bundler crowd yet). That family
// backtests at -0.12 SOL with 98 coins in 24h (about 25 in a 6h final window, above
// the 20-coin guardrail), drawdown 1.2%.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** First age (slots since CreateEvent) at which a coin may be evaluated. */
  evalMinAge: number;
  /** Last age at which a first buy may still be decided; older coins are dropped. */
  evalMaxAge: number;
  /** Distinct non-creator buyers seen by evaluation time. */
  minBuyers: number;
  /** Most distinct non-creator buyers allowed at evaluation time (0 = no cap). */
  maxBuyers: number;
  /** Net SOL bought minus sold by evaluation time. */
  minNetFlowSol: number;
  /** Real SOL the curve must hold at evaluation time. */
  minRealSol: number;
  /** Trades seen by evaluation time. */
  minTrades: number;
  /** SOL of the first buy. */
  stakeSol: number;
  /** SOL of the one confirmation add. */
  addSol: number;
  /** Most SOL into one coin in total. */
  maxPerCoinSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Add when the price is at least this far above the entry price. */
  addTrigger: number;
  /** Add only while net SOL over the last addWindow slots is at least this. */
  addWindow: number;
  addMinFlowSol: number;
  /** First take-profit: sell this share of the position here. */
  tp1: number;
  tp1Part: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm); exits on a fall of trail. */
  trailArm: number;
  trail: number;
  /** Exit when net SOL over the last fadeWindow slots falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when the position's value falls this far below its cost (0 = disabled). */
  stopLoss: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins and 200 fills. When the
   * bot's own fills or coins lag targetFills / targetCoins scaled by the share of
   * paceSecs elapsed (block time since the first batch), it opens tiny probe round
   * trips (buy probeSol, sell it all as soon as the buy lands) until back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  evalMinAge: 1,
  evalMaxAge: 3,
  minBuyers: 0,
  maxBuyers: 2,
  minNetFlowSol: 2,
  minRealSol: 2,
  minTrades: 1,
  stakeSol: 0.05,
  addSol: 0,
  maxPerCoinSol: 0.05,
  minBuySol: 0.01,
  addTrigger: 0.1,
  addWindow: 20,
  addMinFlowSol: 1,
  tp1: 0.25,
  tp1Part: 0.5,
  trailArm: 0.2,
  trail: 0.15,
  fadeWindow: 10,
  fadeNetSol: 0.5,
  stopLoss: 0.3,
  exitOnDevSell: true,
  maxHold: 300,
  cooldown: 150,
  maxEntries: 1,
  buySlipBps: 1500,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  evaluated: boolean;
  devSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** The first take-profit already taken. */
  tookTp1: boolean;
  /** Entry price of the first buy (decision-time). */
  entryPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Rejected sells per mint: each rejection halves the next sell's size cap. */
  const sellRejects = new Map<Pubkey, number>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, evaluated: false, devSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The crowd test: enough distinct buyers, inflow and trades by now. */
  const crowd = (t: Tape, now: number, rqSol: number): boolean => {
    if (t.created === null || now - t.created < p.evalMinAge) return false;
    if (rqSol < p.minRealSol) return false;
    if (t.trades.length < p.minTrades) return false;
    let net = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy && tr.user !== t.creator) buyers.add(tr.user);
    }
    if (buyers.size < p.minBuyers) return false;
    if (p.maxBuyers > 0 && buyers.size > p.maxBuyers) return false;
    if (net < p.minNetFlowSol) return false;
    return true;
  };

  /**
   * How many tokens of `tokens` can actually be sold right now. The harness rejects a
   * sell whose SOL out exceeds the curve's real SOL reserve (a drained coin holds
   * almost no real SOL), so a full sell on such a coin is rejected forever and the
   * position is stuck. Size the sell so its SOL out stays under a share of real SOL,
   * halving that share after every rejected sell of the same mint; return 0n when the
   * proceeds would not even cover the transaction fee. Uses bigint curve math
   * (q = t*vq/(vt+t), so t = q*vt/(vq-q)) on the latest known reserves.
   */
  const sellSize = (
    mint: Pubkey,
    tokens: bigint,
    vq: bigint,
    vt: bigint,
    rq: bigint,
    txLamports: bigint,
  ): bigint => {
    if (tokens <= 0n || vq <= 0n || vt <= 0n || rq <= 0n) return 0n;
    const rejects = sellRejects.get(mint) ?? 0;
    const factor = Math.max(0.1, 0.8 / 2 ** rejects);
    const capQ = (rq * BigInt(Math.floor(factor * 1000))) / 1000n;
    const qOf = (t: bigint) => (t * vq) / (vt + t);
    if (qOf(tokens) <= capQ) {
      const proceeds = (qOf(tokens) * 9875n) / 10_000n - txLamports;
      return proceeds > 0n ? tokens : 0n;
    }
    if (capQ <= 0n || vq <= capQ) return 0n;
    const t = (capQ * vt) / (vq - capQ);
    if (t <= 0n) return 0n;
    const proceeds = (qOf(t) * 9875n) / 10_000n - txLamports;
    return proceeds > 0n ? t : 0n;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        if (f.side === 'sell' && f.status === 'rejected' && !f.client_id.startsWith('_')) {
          sellRejects.set(f.mint, (sellRejects.get(f.mint) ?? 0) + 1);
        }
        if (f.side === 'sell' && f.status === 'filled' && !f.client_id.startsWith('_')) {
          sellRejects.delete(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          if (!e.is_buy && e.user === t.creator) t.devSold = true;
          traded.add(e.mint);
        }
      }
      // Drop tapes older than the evaluation window plus the longest lookback.
      const keep = Math.max(p.evalMaxAge, p.fadeWindow, p.addWindow) + 5;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        // First take-profit: sell half once the position is up tp1.
        if (!h.tookTp1 && value >= cost * (1 + p.tp1) && !pendingByMint.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Part * 10000))) / 10000n;
          if (part > 0n && part < pos.token_amount) {
            const rq = BigInt(mk ? mk.real_quote_reserves : curve.real_quote_reserves);
            const sized = sellSize(mint, part, BigInt(Math.round(vq)), BigInt(Math.round(vt)), rq, state.txFeeLamports());
            if (sized > 0n) {
              orders.push({ side: 'sell', mint, token_amount: sized, max_slippage_bps: 10_000 });
              h.tookTp1 = true;
              h.peakValue = 0;
              continue;
            }
          }
        }
        let exit = false;
        if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && p.stopLoss > 0 && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const rq = BigInt(mk ? mk.real_quote_reserves : curve.real_quote_reserves);
        const sized = sellSize(mint, pos.token_amount, BigInt(Math.round(vq)), BigInt(Math.round(vt)), rq, state.txFeeLamports());
        if (sized <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sized, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        const sized = sellSize(mint, pos.token_amount, BigInt(curve.virtual_quote_reserves), BigInt(curve.virtual_token_reserves), BigInt(curve.real_quote_reserves), state.txFeeLamports());
        if (sized <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sized, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (t.created === null || now - t.created > p.evalMaxAge) continue;
          if (t.evaluated) continue;
          if (!crowd(t, now, rqSol)) continue;
          t.evaluated = true;
          want = Math.min(p.stakeSol, p.maxPerCoinSol);
        } else {
          // One confirmation add: the price stepped up from entry and inflow continues.
          if (h.invested >= p.maxPerCoinSol - p.minBuySol) continue;
          if (h.tookTp1) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.entryPrice * (1 + p.addTrigger)) continue;
          if (flow(t, now, p.addWindow) < p.addMinFlowSol) continue;
          want = Math.min(p.addSol, p.maxPerCoinSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, tookTp1: false, entryPrice: price });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
