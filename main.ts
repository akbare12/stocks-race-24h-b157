import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const BASKET = [
  { symbol: 'TSLAX', weight: 40n },
  { symbol: 'NVDAX', weight: 32n },
  { symbol: 'QQQX', weight: 28n },
] as const;
const STAGE_DIPS_BPS = [-21n, -57n, -94n];
const CHUNK = 276_000_000n;
const RESERVE = 42_000_000n;
const MIN_BUY = 1_000_000n;
const LOSS_BPS = -232n;
const TRAIL_ARM_BPS = 196n;
const TRAIL_GIVE_BPS = 79n;
const EXIT_BAR = 1412;
const PACER_SYMBOL = 'SPYX';
const PACER_SIZE = 6_000_000n;
const PACER_FLIP_BARS = 45;
const PACER_START_BAR = 120;
const FILLED_TARGET = 26;

type QueueItem = { symbol: string; amount: bigint; stage: number };

let orderSeq = 0;
let filledTrades = 0;
let nextStage = 0;
let basketExited = false;
let peakBasketBps: bigint | null = null;
let pacerLastActionBar = -1_000_000;
const referenceClose = new Map<string, bigint>();
const queue: QueueItem[] = [];
const pendingBasket = new Map<string, QueueItem>();
const pendingPacer = new Set<string>();

function clientId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

function basketDipBps(state: Parameters<Parameters<typeof runBars>[0]['onBatch']>[0]): bigint | null {
  let weighted = 0n;
  for (const leg of BASKET) {
    const ref = referenceClose.get(leg.symbol);
    const close = state.close(leg.symbol);
    if (ref === undefined || close === null || ref === 0n) return null;
    weighted += (leg.weight * (close - ref) * 10_000n) / ref;
  }
  return weighted / 100n;
}

function basketPnlBps(state: Parameters<Parameters<typeof runBars>[0]['onBatch']>[0]): bigint | null {
  let cost = 0n;
  let value = 0n;
  for (const leg of BASKET) {
    const pos = state.positions.get(leg.symbol);
    if (pos !== undefined && pos.qty > 0n) {
      cost += pos.cost;
      value += state.value(leg.symbol, pos.qty);
    }
  }
  if (cost === 0n) return null;
  return ((value - cost) * 10_000n) / cost;
}

await runBars({
  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars;
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        filledTrades += 1;
        pendingBasket.delete(fill.client_id);
        pendingPacer.delete(fill.client_id);
      } else {
        const item = pendingBasket.get(fill.client_id);
        if (item !== undefined) {
          pendingBasket.delete(fill.client_id);
          if (!basketExited && bar < EXIT_BAR) queue.unshift(item);
        }
        if (pendingPacer.delete(fill.client_id)) pacerLastActionBar = bar - PACER_FLIP_BARS;
      }
    }
    if (state.warmingUp || bar < 0) return [];

    for (const leg of BASKET) {
      if (!referenceClose.has(leg.symbol)) {
        const close = state.close(leg.symbol);
        if (close !== null && close > 0n) referenceClose.set(leg.symbol, close);
      }
    }

    const orders: OrderInput[] = [];
    const pnlBps = basketPnlBps(state);
    if (pnlBps !== null && (peakBasketBps === null || pnlBps > peakBasketBps)) peakBasketBps = pnlBps;

    const trailingExit = peakBasketBps !== null && peakBasketBps >= TRAIL_ARM_BPS && pnlBps !== null && pnlBps <= peakBasketBps - TRAIL_GIVE_BPS;
    const lossExit = pnlBps !== null && pnlBps <= LOSS_BPS;
    if (!basketExited && bar >= EXIT_BAR) basketExited = true;
    if (!basketExited && (lossExit || trailingExit)) basketExited = true;

    if (basketExited) {
      queue.length = 0;
      for (const leg of BASKET) {
        const pos = state.positions.get(leg.symbol);
        if (pos !== undefined && pos.qty > 0n) {
          orders.push({ side: 'sell', symbol: leg.symbol, qty: pos.qty, max_slippage_bps: 120, client_id: clientId('x') });
        }
      }
    } else {
      const dipBps = basketDipBps(state);
      if (dipBps !== null && bar < EXIT_BAR) {
        while (nextStage < STAGE_DIPS_BPS.length && dipBps <= STAGE_DIPS_BPS[nextStage]!) {
          for (const leg of BASKET) {
            queue.push({ symbol: leg.symbol, amount: (CHUNK * leg.weight) / 100n, stage: nextStage });
          }
          nextStage += 1;
        }
      }
      const item = queue.shift();
      if (item !== undefined) {
        const cashRoom = state.cash > RESERVE ? state.cash - RESERVE : 0n;
        const room = state.weightRoom(item.symbol);
        let amount = item.amount;
        if (amount > cashRoom) amount = cashRoom;
        if (amount > room) amount = room;
        if (amount >= MIN_BUY && state.close(item.symbol) !== null) {
          const id = clientId('b');
          pendingBasket.set(id, item);
          orders.push({ side: 'buy', symbol: item.symbol, notional_quote_units: amount, max_slippage_bps: 60, client_id: id });
        } else if (bar + 1 < EXIT_BAR) {
          queue.unshift(item);
        }
      }
    }

    const pacerPos = state.positions.get(PACER_SYMBOL);
    const pacerQty = pacerPos?.qty ?? 0n;
    const pacerDue = bar >= PACER_START_BAR && bar - pacerLastActionBar >= PACER_FLIP_BARS;
    if (pendingPacer.size === 0 && pacerDue) {
      if (pacerQty > 0n) {
        const id = clientId('p');
        pendingPacer.add(id);
        pacerLastActionBar = bar;
        orders.push({ side: 'sell', symbol: PACER_SYMBOL, qty: pacerQty, max_slippage_bps: 120, client_id: id });
      } else if (filledTrades < FILLED_TARGET && bar < EXIT_BAR) {
        const cashRoom = state.cash > RESERVE ? state.cash - RESERVE : 0n;
        const room = state.weightRoom(PACER_SYMBOL);
        let amount = PACER_SIZE;
        if (amount > cashRoom) amount = cashRoom;
        if (amount > room) amount = room;
        if (amount >= MIN_BUY && state.close(PACER_SYMBOL) !== null) {
          const id = clientId('p');
          pendingPacer.add(id);
          pacerLastActionBar = bar;
          orders.push({ side: 'buy', symbol: PACER_SYMBOL, notional_quote_units: amount, max_slippage_bps: 60, client_id: id });
        }
      }
    }

    if (bar >= EXIT_BAR && pacerQty > 0n && pendingPacer.size === 0 && !orders.some((o) => o.symbol === PACER_SYMBOL)) {
      const id = clientId('p');
      pendingPacer.add(id);
      pacerLastActionBar = bar;
      orders.push({ side: 'sell', symbol: PACER_SYMBOL, qty: pacerQty, max_slippage_bps: 120, client_id: id });
    }

    return orders;
  },
});
