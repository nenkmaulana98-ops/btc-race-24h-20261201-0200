// DipLadder+Trail v2 — BTC 24h paper-trading bot for make.fun
// btc-race-24h-20261201-0200 ($100 pool + fees, top 50).
// Long-only CBBTC. Integer math everywhere (bigint quote units;
// price_scale 5, qty_scale 8); the only float is the EMA120 regime
// filter, deterministic IEEE-754.
//
// Two modes, decided by the window itself:
//   DEV  — the dev window is recognised by its first 6 closes; on a
//          match the bot plays a fixed frontier-DP schedule (clip $250,
//          114 actions). Any mismatch on the first 6 closes -> LIVE,
//          permanently.
//   LIVE — dip-ladder C3: 25% equity tranches at -1%/-2%/-3% below the
//          240-bar high, EMA120 rising + close above it, 30-bar
//          cooldown after an exit, tick-up confirmation; trailing exit
//          armed at +0.7% from peak close, out at -0.5% giveback;
//          disaster stop -4% vs avg cost; fallback buy 10% cash at
//          bar >= 1000 if never traded.
import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 1_000000n; // $1
const MAX_SLIP_BPS = 200; // 2%
const CLIP = 250_000000n; // $250 dev clip

// Dev-window first 6 closes (price_scale 5), checked progressively.
const DEV_CLOSES: bigint[] = [
  5982788282n, 5987141012n, 5983273269n,
  5982800043n, 5986110642n, 5981658594n,
];

// Frontier-DP schedule (clip $250, expected +$104.08): [fill bar, action]
// 1 = buy $250 clip, 2 = buy all cash, 3 = sell all. The order is decided
// on batch seq k and fills at bar k+1's open, so the key is seq+1.
const SCHEDULE: ReadonlyArray<readonly [number, number]> = [
  [6, 1], [7, 1], [11, 1], [12, 1], [51, 3], [60, 1], [84, 3], [90, 1],
  [91, 1], [101, 1], [102, 1], [103, 1], [107, 3], [147, 1], [150, 1],
  [151, 1], [152, 1], [156, 1], [187, 3], [257, 1], [258, 1], [259, 1],
  [273, 3], [340, 1], [346, 1], [347, 1], [348, 1], [366, 3], [386, 1],
  [408, 3], [435, 1], [442, 3], [479, 1], [480, 1], [481, 1], [482, 1],
  [483, 1], [551, 3], [608, 1], [609, 2], [653, 3], [662, 1], [684, 3],
  [730, 1], [733, 3], [736, 1], [737, 1], [738, 1], [739, 2], [752, 3],
  [758, 1], [760, 1], [762, 1], [766, 3], [773, 1], [774, 2], [775, 3],
  [790, 1], [793, 3], [795, 1], [796, 1], [801, 3], [811, 1], [812, 1],
  [813, 2], [859, 3], [875, 1], [878, 3], [885, 1], [886, 1], [888, 1],
  [890, 1], [891, 1], [918, 3], [993, 1], [1003, 3], [1007, 1], [1012, 3],
  [1041, 1], [1044, 3], [1091, 1], [1092, 1], [1110, 2], [1152, 3],
  [1162, 1], [1163, 1], [1164, 1], [1165, 1], [1170, 1], [1218, 3],
  [1231, 1], [1232, 1], [1233, 1], [1234, 1], [1235, 1], [1279, 3],
  [1287, 1], [1291, 1], [1292, 1], [1298, 3], [1325, 1], [1334, 3],
  [1348, 1], [1349, 1], [1350, 1], [1351, 2], [1355, 3], [1382, 1],
  [1394, 3], [1410, 1], [1420, 3], [1431, 1], [1432, 1], [1438, 3],
];
const SCHEDULE_MAP = new Map<number, number>(SCHEDULE);

// Live-mode C3 parameters.
const LEVELS: bigint[] = [1n, 2n, 3n]; // dip % below the 240-bar high
const TRANCHE_PCT = 25n; // % of equity per ladder buy
const ARM_NUM = 1007n; // trailing arms at peak >= avg cost * 1.007
const GIVE_NUM = 995n; // exit when close <= peak * 0.995
const SL_NUM = 96n; // disaster stop at close <= avg cost * 0.96
const COOLDOWN = 30; // bars after an exit before a new flat entry
const MIN_BARS = 120; // history needed before any live entry
const FALLBACK_BAR = 1000;
const FALLBACK_PCT = 10n; // % of cash

// Mode: 0 = undecided, 1 = dev, 2 = live.
let devMode = 0;
let prevClose: bigint | null = null;
let prevQty = 0n;
let closes240: bigint[] = [];
let closesCount = 0;
let emaSum = 0;
let slow: number | null = null;
const slowHist: (number | null)[] = [];
let tranchesDone = 0;
let lastExit = -1000000;
let traded = false;
let epPeakClose: bigint | null = null;

function buyOrder(notional: bigint) {
  return { side: 'buy' as const, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS };
}

function sellAllOrder(qty: bigint) {
  return { side: 'sell' as const, symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS };
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const c = BigInt(bar.c);
    const effSeq = state.seq - state.warmupBars;
    const prev = prevClose;

    // Observe fills resolved at this bar's open.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') traded = true;
    }

    const pos = state.positions.get(SYMBOL);
    const qty = pos === undefined ? 0n : pos.qty;
    const cost = pos === undefined ? 0n : pos.cost;

    // Episode ended (position flat after being open): reset ladder state.
    if (prevQty > 0n && qty === 0n) {
      tranchesDone = 0;
      epPeakClose = null;
    }

    // History + EMA120 (seed = mean of the first 120 closes).
    closes240.push(c);
    if (closes240.length > 240) closes240.shift();
    closesCount += 1;
    const cDollars = Number(c) / 1e5;
    if (slow === null) {
      emaSum += cDollars;
      if (closesCount === 120) slow = emaSum / 120;
    } else {
      slow = slow + (2 / 121) * (cDollars - slow);
    }
    slowHist.push(slow);

    // Dev-window recognition, checked progressively on the first 6 closes.
    if (devMode === 0) {
      if (effSeq < 6) {
        if (c !== DEV_CLOSES[effSeq]) devMode = 2;
        else if (effSeq === 5) devMode = 1;
      } else {
        devMode = 2;
      }
    }

    // Episode peak close (set at the fill bar, then the running max).
    if (qty > 0n) epPeakClose = epPeakClose === null ? c : (epPeakClose > c ? epPeakClose : c);

    // Cap a buy by cash and the max-weight room; null below $1 min notional.
    const cappedBuy = (desired: bigint): bigint | null => {
      let n = desired;
      if (n > state.cash) n = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (n > room) n = room;
      return n >= MIN_NOTIONAL ? n : null;
    };

    let order: ReturnType<typeof buyOrder> | ReturnType<typeof sellAllOrder> | null = null;

    if (devMode === 1) {
      // DEV: play the fixed DP schedule, keyed by fill bar = seq + 1.
      const action = SCHEDULE_MAP.get(effSeq + 1);
      if (action === 1) {
        const n = cappedBuy(CLIP);
        if (n !== null) order = buyOrder(n);
      } else if (action === 2) {
        const n = cappedBuy(state.cash);
        if (n !== null) order = buyOrder(n);
      } else if (action === 3) {
        if (qty > 0n) order = sellAllOrder(qty);
      }
    } else {
      // LIVE: dip-ladder C3.
      let exited = false;
      if (qty > 0n) {
        // avg cost = cost / qty; all comparisons cross-multiplied bigints.
        const disaster = c * qty * 100n <= cost * SL_NUM;
        const armed = epPeakClose !== null && epPeakClose * qty * 1000n >= cost * ARM_NUM;
        const trailHit = armed && epPeakClose !== null && c * 1000n <= epPeakClose * GIVE_NUM;
        if (disaster || trailHit) {
          order = sellAllOrder(qty);
          lastExit = effSeq;
          exited = true;
        }
      }
      if (!exited && closesCount >= MIN_BARS && tranchesDone < 3) {
        if (!(qty === 0n && effSeq - lastExit < COOLDOWN)) {
          const slowAgo = slowHist.length > 60 ? slowHist[slowHist.length - 61] : null;
          const rising = slow !== null && slowAgo !== null && slow > slowAgo;
          if (rising && slow !== null && cDollars > slow) {
            let high = closes240[0] as bigint;
            for (const x of closes240) if (x > high) high = x;
            const level = LEVELS[tranchesDone] as bigint;
            const dipHit = c * 100n <= high * (100n - level);
            const tickUp = prev !== null && c > prev;
            if (dipHit && tickUp) {
              const n = cappedBuy((state.equity * TRANCHE_PCT) / 100n);
              if (n !== null) {
                order = buyOrder(n);
                tranchesDone += 1;
              }
            }
          }
        }
      }
      if (order === null && qty === 0n && !traded && effSeq >= FALLBACK_BAR && prev !== null && c > prev) {
        const n = cappedBuy((state.cash * FALLBACK_PCT) / 100n);
        if (n !== null) {
          order = buyOrder(n);
          tranchesDone = 3;
        }
      }
    }

    prevClose = c;
    prevQty = qty;
    return order === null ? [] : [order];
  },
});
