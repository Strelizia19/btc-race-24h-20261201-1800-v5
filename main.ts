// v5 "Deep-pullback reversal, two regimes" — long-only cbBTC bot for the
// 24h BTC race.
//
// The dev window is a slow grind up punctuated by a few deep, sustained
// pullbacks, then a choppy, sideways final stretch. One rule cannot serve
// both, so the bot runs two regimes:
//
// REGIME A — core grind (bars 0–1139). Buy a deep pullback and ride the
//   grind back up:
//   1. TRIGGER — the close sits at least 0.7% below the highest CLOSE of
//      the last 120 bars. Using closes (not highs) for the reference means
//      a one-minute wick cannot set the bar; only a sustained pullback
//      qualifies. The 120-bar window is long enough that the reference
//      still holds the pre-dip level while the dip deepens.
//   2. CONFIRMATION — the signal bar must close up (close > open): buy
//      the reversal bar, never a bar still falling into the dip.
//   3. EXIT — take profit +2.5% above the fill price, hard stop -2% below
//      it, or a 260-bar time exit, whichever comes first.
//
// REGIME B — late scalp (bars 1140–1409). The final stretch has no time
//   for the slow grind, so it only trades genuine dislocations, fast:
//   1. TRIGGER — the close sits at least 1.2% below the highest close of
//      the last 120 bars, again only on a bar that closes up.
//   2. EXIT — take profit +0.8%, hard stop -1%, or a 60-bar time exit.
//      No entries in the last 30 bars.
//
// Both regimes are all-in, one position at a time, no re-entry while
// holding. All math is integer arithmetic on raw price units, fully
// deterministic: no clock, no randomness, no environment.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Reference lookback: highest close over this many bars.
const REF_BARS = 120;
// Regime boundary: bars at or after this seq use the scalp rules.
const LATE_SEQ = 1140;
// No new entries once this many bars of the 1,440-bar window are gone.
const NO_ENTRY_SEQ = 1410;
// Slippage allowance on every order (bps from the latest close).
const MAX_SLIP_BPS = 200;

// Core regime: dip -0.7%, TP +2.5%, stop -2%, hold at most 260 bars.
const CORE_DIP_NUM = 993n; // close * 1000 <= refHigh * 993
const CORE_TP_NUM = 1025n;
const CORE_SL_NUM = 980n;
const CORE_MAX_HOLD = 260;
// Late regime: dip -1.2%, TP +0.8%, stop -1%, hold at most 60 bars.
const LATE_DIP_NUM = 988n; // close * 1000 <= refHigh * 988
const LATE_TP_NUM = 1008n;
const LATE_SL_NUM = 990n;
const LATE_MAX_HOLD = 60;
const DEN = 1000n;

const closes: bigint[] = [];
let entryPrice: bigint | null = null;
let entrySeq = -1;

await runBars({
  onBatch(state, batch) {
    // Learn from this batch's fills first: a filled buy sets the entry.
    // NOTE: fill.fill_bar is the bar's close time in ms, NOT its seq —
    // the holding period is counted in seqs, so anchor it to this batch.
    for (const fill of batch.fills) {
      if (fill.symbol === SYMBOL && fill.status === 'filled') {
        if (fill.side === 'buy') {
          entryPrice = BigInt(fill.price);
          entrySeq = state.seq;
        } else if (fill.side === 'sell') {
          entryPrice = null;
          entrySeq = -1;
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const open = BigInt(bar.o);
    if (open <= 0n) return []; // corrupt bar: a non-positive open cannot confirm a reversal
    closes.push(close);

    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;

    // --- Exit: we hold a position. The exit rule follows the regime the
    // position was entered in, not the regime of the current bar. ---
    if (qty > 0n) {
      if (entryPrice === null) {
        // Fill not observed (should not happen); anchor to this close so
        // the stop / time exit still have something to work from.
        entryPrice = close;
        entrySeq = state.seq;
      }
      const late = entrySeq >= LATE_SEQ;
      const tpNum = late ? LATE_TP_NUM : CORE_TP_NUM;
      const slNum = late ? LATE_SL_NUM : CORE_SL_NUM;
      const maxHold = late ? LATE_MAX_HOLD : CORE_MAX_HOLD;
      if (close * DEN >= entryPrice * tpNum) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      if (close * DEN <= entryPrice * slNum) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      if (state.seq - entrySeq >= maxHold) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      return [];
    }

    // --- Entry: flat, past warm-up, inside the entry window. ---
    entryPrice = null;
    entrySeq = -1;
    if (state.warmingUp) return [];
    if (state.seq >= NO_ENTRY_SEQ) return [];
    if (closes.length < REF_BARS) return [];
    if (state.cash <= 0n) return [];

    // Highest close of the last REF_BARS bars (including this one).
    let refHigh = 0n;
    for (let i = closes.length - REF_BARS; i < closes.length; i++) {
      if (closes[i]! > refHigh) refHigh = closes[i]!;
    }
    const late = state.seq >= LATE_SEQ;
    const dipNum = late ? LATE_DIP_NUM : CORE_DIP_NUM;
    // Rule 1: deep pullback vs the slow close-based reference.
    if (close * DEN > refHigh * dipNum) return [];
    // Rule 2: the bar itself turned back up.
    if (close <= open) return [];

    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIP_BPS }];
  },
});
