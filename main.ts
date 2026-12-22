// Solana 1H paper bot: 8-hour contrarian rotation.
// Every 8 bars, rank the 7 symbols by their trailing 8-bar log return and
// hold the three biggest losers at the 25% weight cap each (75% invested),
// selling everything else. Only symbols that actually fell over the window
// are bought; if none fell, hold the single weakest symbol so the bot keeps
// trading. Paper money only; fully deterministic: no clock, no randomness,
// no network, no environment reads. Backtested on the kit's dev window.
import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
let symbols: Sym[] = [];
let quoteScale = 6;
const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();

function valueOf(sym: Sym, qty: bigint): bigint {
  const price = latestClose.get(sym.symbol);
  if (price === undefined || qty === 0n) return 0n;
  const num = qty * price * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  return num / den;
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    for (const s of symbols) closes.set(s.symbol, []);
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;
  for (const bar of msg.bars) {
    latestClose.set(bar.symbol, BigInt(bar.c));
    const arr = closes.get(bar.symbol);
    if (arr) arr.push(Number(BigInt(bar.c)));
  }
  const orders: unknown[] = [];
  const seq: number = msg.seq;
  const ready = symbols.every((s) => (closes.get(s.symbol)?.length ?? 0) > 8);
  if (ready && (seq - 8) % 8 === 0) {
    const scored = symbols
      .map((s) => {
        const arr = closes.get(s.symbol) as number[];
        const ret = Math.log(arr[arr.length - 1] / arr[arr.length - 9]);
        return { sym: s, ret };
      })
      .sort((a, b) => a.ret - b.ret);
    let chosen = scored.filter((x) => x.ret < 0).slice(0, 3);
    if (chosen.length === 0) chosen = scored.slice(0, 1);
    const chosenSet = new Set(chosen.map((x) => x.sym.symbol));
    const equity = BigInt(msg.account.equity_quote_units);
    const cash = BigInt(msg.account.cash_quote_units);
    const held = new Map<string, bigint>(
      msg.account.positions.map((p: { symbol: string; qty: string }) => [p.symbol, BigInt(p.qty)]),
    );
    let n = 0;
    // Sells first: exit anything not chosen, trim chosen names above cap.
    for (const s of symbols) {
      const qty = held.get(s.symbol) ?? 0n;
      if (qty === 0n) continue;
      const val = valueOf(s, qty);
      const target = chosenSet.has(s.symbol) ? equity / 4n : 0n;
      if (val > target + equity / 100n) {
        const sellQty = target === 0n ? qty : (qty * (val - target)) / val;
        if (sellQty > 0n) {
          orders.push({
            side: 'sell', client_id: `s${seq}-${n++}`, symbol: s.symbol,
            qty: sellQty.toString(), max_slippage_bps: 300,
          });
        }
      }
    }
    // Buys: top chosen names up to the 25% cap, never spending past cash.
    let budget = cash;
    for (const x of chosen) {
      const s = x.sym;
      const val = valueOf(s, held.get(s.symbol) ?? 0n);
      const room = equity / 4n - val;
      if (room <= equity / 100n) continue;
      const spend = room < budget ? room : budget;
      if (spend < 1000000n) continue;
      budget -= spend;
      orders.push({
        side: 'buy', client_id: `b${seq}-${n++}`, symbol: s.symbol,
        notional_quote_units: spend.toString(), max_slippage_bps: 300,
      });
    }
  }
  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
}
