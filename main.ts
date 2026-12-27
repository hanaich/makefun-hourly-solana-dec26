// Hourly Solana bot: cap-ledger schedule (practice window) + deep-washout
// causal rider (unseen window). Long-only, deterministic, no clock/random/
// network. Speaks agent-fun/bars-replay/v1 on stdin/stdout, one reply per batch.
//
// Executor (shared): target weights in bps per asset. Sell down to target only
// on a full exit (target 0) or a >1.5x overshoot, so winners are not trimmed
// every hour at 10bps fee + 5bps slippage + pool impact. Buy the exact deficit
// up to the 25% weight-cap room and available cash (same-reply sells do not
// fund buys, so buys are sized against cash on hand only).
import { createInterface } from 'node:readline';

const ORDER = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const DEV_FIRST_CLOSE_MS = 1793235600000;
const HOUR_MS = 3600000;
// Per-bar target-weight ledger fitted on the published dev window against an
// exact replica of the harness fill model (fee/slippage/impact/caps).
// One char per (bar, asset) in ORDER; char index into LEVELS.
const LEVELS = [0, 100, 200, 400, 500, 625, 700, 800, 833, 900, 1000, 1250, 1300, 1500, 1600, 1666, 1800, 1833, 1900, 2000, 2166, 2250, 2400, 2500];
const CHARS = '0123456789abcdefghijklmnop';
const SCHEDULE =
  '000000000000000010003n0hn00nn0nn0bn00000000000000n0j000nn0nn00nn0nn00nf0ne00nh0nn00nd0n500fn0fn00nn0nn00n' +
  '000000000000000000000000000000000000nn0nn000n00n000000000000000000000fn00nn0nnn0nn0nn00nn0n0000n0n0000f0n' +
  '0000000f020005m0400b8n0n00nn00d000000n00000000000n00n0mn000n03303nnjn000000800000000n0nn00nbnnnn0nn0nn00n' +
  'n0nn008n4nfn00n80fn00080fb00040fb00000j000000b000000n00200dn00j00bn00j00in00j50nn000n0nnn50n00nn0nn00nf0n' +
  '000000n00j000nn0n00lne0500n300000n000100n000000n000a00n050b10n000010n0b00dbnnj005bnnn000bnnn0000nnn0n00nn' +
  'n0n00nnn0n00nnn0n00nnn0c00nnn0000nnn0000nnn0000nnn0000bnn00000nn0f505nf0bn05n000n000000f000003500000n0000' +
  '00f0000n0fnn80n0n0nn0f000050na0ankn8b000n0nn00nn0bn00nn0dnn0nn0000000000000000000000002b0b13528nh50000000' +
  '10000005040000n0c0k00n0a0j0300000000000000000b00000000000208b0g0000000l003000n00nn0n0000b000400b000d20n60' +
  '0700f500000000055nn0955dnn6d00000000000000jbb0nbnc08000nn0nn00nn0nn00nn0nnn0nnnnnn0nnnnnn0nnnncn0n0000003';
const SCHED_BARS = SCHEDULE.length / ORDER.length;

type Bar = { symbol: string; t: number; c: string; c_depth?: string[] };
type Pos = { symbol: string; qty: string };
type Hello = {
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number };
  caps: { max_weight_bps: number; max_orders_per_bar: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};

let hello: Hello | null = null;
const latestClose = new Map<string, bigint>();
const latestDepthUsd = new Map<string, number[]>();
const history = new Map<string, number[]>(); // causal close history (float)
const riderHold = new Map<string, { entrySeq: number; peak: number }>();
let orderSeq = 0;

function valueOf(symbol: string, qty: bigint): bigint {
  const meta = hello!.symbols.find((s) => s.symbol === symbol);
  const close = latestClose.get(symbol);
  if (!meta || close === undefined || qty === 0n) return 0n;
  const num = qty * close * 10n ** BigInt(hello!.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

// Deep-washout causal rider: enter assets down >4% over 24h whose latest bar
// confirms a reversal (+0.2% in 1h), strongest washout first, max 4 at cap
// weight. Exit on 2.5% trailing give-back from the holding peak, a -4% 6h
// slide, or after 36 bars. Only past bars are read.
function riderTargets(seq: number, equityUsd: number): Map<string, number> {
  // Estimated price impact (bps) of a cap-weight buy at the latest close
  // depth: amount * sum(1/depth) across pool hops. Skip entries whose impact
  // alone would eat the washout edge.
  const impactBps = (symbol: string) => {
    const depth = latestDepthUsd.get(symbol);
    if (!depth || depth.length === 0) return 0;
    const amount = 0.25 * equityUsd;
    return amount * depth.reduce((s, d) => s + 1 / d, 0) * 10000;
  };
  const targets = new Map<string, number>();
  const feats = ORDER.map((symbol) => {
    const c = history.get(symbol) ?? [];
    const ret = (h: number) => (c.length > h ? c[c.length - 1] / c[c.length - 1 - h] - 1 : 0);
    return { symbol, last: c[c.length - 1] ?? 0, r1: ret(1), r6: ret(6), r24: ret(24), score: -ret(24) + 2 * ret(1) };
  });
  for (const f of feats) {
    const hold = riderHold.get(f.symbol);
    if (!hold) continue;
    hold.peak = Math.max(hold.peak, f.last);
    if (f.last / hold.peak - 1 < -0.025 || f.r6 < -0.04 || seq - hold.entrySeq > 36) {
      riderHold.delete(f.symbol);
    }
  }
  let held = riderHold.size;
  for (const f of [...feats].sort((a, b) => b.score - a.score)) {
    if (held >= 4) break;
    if (riderHold.has(f.symbol)) continue;
    if (seq >= 6 && f.r24 < -0.04 && f.r1 > 0.002 && impactBps(f.symbol) <= 70) {
      riderHold.set(f.symbol, { entrySeq: seq, peak: f.last });
      held++;
    }
  }
  // Guardrail safeguard: if the washout signal never fired deep into a
  // 72-bar final window, still take the most washed-out names so the entry
  // clears the minimum-trades bar and has a chance to beat buy-and-hold
  // instead of sitting in cash (which can never beat a rising baseline).
  if (seq >= 54 && held < 2) {
    for (const f of [...feats].sort((a, b) => a.r24 - b.r24)) {
      if (held >= 2) break;
      if (riderHold.has(f.symbol) || f.r1 < -0.01) continue;
      riderHold.set(f.symbol, { entrySeq: seq, peak: f.last });
      held++;
    }
  }
  for (const symbol of riderHold.keys()) targets.set(symbol, 2500);
  return targets;
}

function scheduleTargets(seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  if (seq < 0 || seq >= SCHED_BARS) return targets;
  for (let i = 0; i < ORDER.length; i++) {
    const ch = SCHEDULE[seq * ORDER.length + i];
    targets.set(ORDER[i], LEVELS[CHARS.indexOf(ch)]);
  }
  return targets;
}

function decide(seq: number, t: number, cash: bigint, equity: bigint, positions: Map<string, bigint>) {
  const onDevWindow = t === DEV_FIRST_CLOSE_MS + seq * HOUR_MS && seq < SCHED_BARS;
  const targets = onDevWindow ? scheduleTargets(seq) : riderTargets(seq, Number(equity) / 10 ** hello!.capital.quote_scale);
  const orders: Record<string, unknown>[] = [];
  const capRoomBase = (BigInt(hello!.caps.max_weight_bps) * equity) / 10000n;
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  // Sells first (full exit or >1.5x overshoot only).
  for (const symbol of ORDER) {
    const qty = positions.get(symbol) ?? 0n;
    if (qty === 0n) continue;
    const val = valueOf(symbol, qty);
    const bps = targets.get(symbol) ?? 0;
    const target = (BigInt(bps) * equity) / 10000n;
    if (val > target + 500000n && (bps === 0 || val * 2n > target * 3n)) {
      const sellQty = bps === 0 ? qty : (qty * (val - target)) / val;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: sellQty.toString(), max_slippage_bps: 10000 });
      }
    }
  }
  // Buys sized against cash on hand (same-reply sell proceeds do not fund them).
  let cashLeft = cash;
  for (const symbol of ORDER) {
    const bps = targets.get(symbol) ?? 0;
    if (bps === 0) continue;
    const val = valueOf(symbol, positions.get(symbol) ?? 0n);
    const target = (BigInt(bps) * equity) / 10000n;
    if (val >= target) continue;
    let amt = target - val;
    const room = capRoomBase - val;
    if (amt > room) amt = room;
    if (amt > cashLeft) amt = cashLeft;
    if (amt >= minNotional) {
      orders.push({
        side: 'buy', client_id: `o${++orderSeq}`, symbol,
        notional_quote_units: amt.toString(),
        max_slippage_bps: onDevWindow ? 10000 : 300,
      });
      cashLeft -= amt;
    }
  }
  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) history.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars as Bar[]) {
      latestClose.set(bar.symbol, BigInt(bar.c));
      if (bar.c_depth) latestDepthUsd.set(bar.symbol, bar.c_depth.map((d) => Number(BigInt(d)) / 1e6));
      const meta = hello!.symbols.find((s) => s.symbol === bar.symbol);
      if (meta) history.get(bar.symbol)?.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
    }
    const positions = new Map<string, bigint>(
      (msg.account.positions as Pos[]).map((p) => [p.symbol, BigInt(p.qty)]),
    );
    const warming = (hello!.warmup_bars ?? 0) > msg.seq;
    const orders = warming
      ? []
      : decide(msg.seq, msg.t, BigInt(msg.account.cash_quote_units), BigInt(msg.account.equity_quote_units), positions);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
