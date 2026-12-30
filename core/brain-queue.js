// Pure DOM-free per-faction budgeted decision queue.
// Handles event-driven decisions only (never continuous steering, mining ticks, or animation loops).
//
// Features:
// - Per-faction isolation so one huge swarm cannot starve rival factions.
// - Two priority lanes: `high` (player orders, target died, redirects, evac) and `background` (idle jobs).
// - Next-frame overage queue: requests past maxQueued spill into a small bounded overage buffer that
//   drains FIRST on the next frame instead of bouncing immediately.
// - Frame budget with spare-capacity rollover: unused `high` budget rolls into `background`, plus a
//   small `bgFloor` guarantee so sustained combat spikes never completely starve haulers.
// - Lane-specific jittered retry delays when both main and overage buffers are saturated:
//   fast for `high` (0.15-0.4s), relaxed for `background` (1.0-2.0s).

export const DEFAULT_BRAIN_QUEUE_CONFIG = Object.freeze({
  highBudget: 3000,
  bgBudget: 1000,
  bgFloor: 64,
  maxQueuedHigh: 4000,
  maxQueuedBg: 4000,
  overageCapHigh: 500,
  overageCapBg: 500,
  highJitterSec: [0.15, 0.4],
  bgJitterSec: [1.0, 2.0],
});

// Simple FIFO array-backed ring queue using head index compaction to stay O(1) amortized.
function createLane() {
  return { items: [], head: 0 };
}

function laneSize(lane) {
  return lane.items.length - lane.head;
}

function lanePush(lane, item) {
  lane.items.push(item);
}

function laneShift(lane) {
  if (lane.head >= lane.items.length) return undefined;
  const item = lane.items[lane.head++];
  if (lane.head > 64 && lane.head * 2 >= lane.items.length) {
    lane.items = lane.items.slice(lane.head);
    lane.head = 0;
  }
  return item;
}

function laneClear(lane) {
  lane.items.length = 0;
  lane.head = 0;
}

function sampleRange(range, rng) {
  const [lo, hi] = range;
  return lo + rng() * Math.max(0, hi - lo);
}

// Create a scheduler managing isolated 2-lane + overage queues per faction.
export function createBrainScheduler(overrides = {}) {
  const cfg = { ...DEFAULT_BRAIN_QUEUE_CONFIG, ...overrides };
  const rng = typeof overrides.rng === 'function' ? overrides.rng : Math.random;
  const factions = new Map();

  function ensureFaction(factionId) {
    let f = factions.get(factionId);
    if (!f) {
      f = {
        high: createLane(),
        highOverage: createLane(),
        bg: createLane(),
        bgOverage: createLane(),
        pendingHighOverage: createLane(),
        pendingBgOverage: createLane(),
        stats: { accepted: 0, overaged: 0, rejected: 0, processedHigh: 0, processedBg: 0 },
      };
      factions.set(factionId, f);
    }
    return f;
  }

  // Enqueue a decision request for a faction into `high` or `background`.
  // Returns { accepted, overage, retryDelay }.
  function enqueue(factionId, priority, request) {
    const f = ensureFaction(factionId);
    const isHigh = priority === 'high';
    const main = isHigh ? f.high : f.bg;
    const pendingOver = isHigh ? f.pendingHighOverage : f.pendingBgOverage;
    const maxMain = isHigh ? cfg.maxQueuedHigh : cfg.maxQueuedBg;
    const maxOver = isHigh ? cfg.overageCapHigh : cfg.overageCapBg;

    if (laneSize(main) < maxMain) {
      lanePush(main, request);
      f.stats.accepted++;
      return { accepted: true, overage: false, retryDelay: 0 };
    }
    if (laneSize(pendingOver) < maxOver) {
      lanePush(pendingOver, request);
      f.stats.accepted++;
      f.stats.overaged++;
      return { accepted: true, overage: true, retryDelay: 0 };
    }

    f.stats.rejected++;
    const range = isHigh ? cfg.highJitterSec : cfg.bgJitterSec;
    return { accepted: false, overage: false, retryDelay: sampleRange(range, rng) };
  }

  // Pull up to one item from a lane's active overage buffer first, then its main FIFO.
  function popLane(overLane, mainLane) {
    if (laneSize(overLane) > 0) return laneShift(overLane);
    if (laneSize(mainLane) > 0) return laneShift(mainLane);
    return undefined;
  }

  function combinedSize(overLane, mainLane) {
    return laneSize(overLane) + laneSize(mainLane);
  }

  // Promote newly arrived overage items into the front-served overage lanes at frame boundaries.
  function promoteOverage(f) {
    while (laneSize(f.pendingHighOverage) > 0) lanePush(f.highOverage, laneShift(f.pendingHighOverage));
    while (laneSize(f.pendingBgOverage) > 0) lanePush(f.bgOverage, laneShift(f.pendingBgOverage));
  }

  // Drain one faction for a single simulation frame using handler(request, priority).
  // Unused high-lane budget rolls straight into background, and bgFloor prevents starvation.
  function drainFaction(factionId, handler) {
    const f = factions.get(factionId);
    if (!f) return { high: 0, background: 0 };

    let bgDone = 0;
    let highDone = 0;

    // 1. Guaranteed background floor so sustained high spikes never starve workers.
    const bgAvailable = combinedSize(f.bgOverage, f.bg);
    const floorCount = Math.min(cfg.bgFloor, bgAvailable);
    for (let i = 0; i < floorCount; i++) {
      const req = popLane(f.bgOverage, f.bg);
      if (req === undefined) break;
      handler(req, 'background');
      bgDone++;
    }

    // 2. Drain high lane (overage from last frame first, then main FIFO).
    const highCap = Math.max(0, cfg.highBudget);
    for (let i = 0; i < highCap; i++) {
      const req = popLane(f.highOverage, f.high);
      if (req === undefined) break;
      handler(req, 'high');
      highDone++;
    }

    // 3. Drain remaining background budget + any unused high-lane rollover budget.
    const rollover = Math.max(0, highCap - highDone);
    const bgTarget = Math.max(0, cfg.bgBudget - bgDone) + rollover;
    for (let i = 0; i < bgTarget; i++) {
      const req = popLane(f.bgOverage, f.bg);
      if (req === undefined) break;
      handler(req, 'background');
      bgDone++;
    }

    // 4. Promote this frame's overflow items so they get top priority on the next frame.
    promoteOverage(f);

    f.stats.processedHigh += highDone;
    f.stats.processedBg += bgDone;
    return { high: highDone, background: bgDone };
  }

  // Drain all registered factions independently (prevents cross-faction starvation).
  function drainAll(handler) {
    const out = {};
    for (const factionId of factions.keys()) {
      out[factionId] = drainFaction(factionId, (req, prio) => handler(factionId, req, prio));
    }
    return out;
  }

  function getCounts(factionId) {
    const f = factions.get(factionId);
    if (!f) return { high: 0, highOverage: 0, bg: 0, bgOverage: 0 };
    return {
      high: laneSize(f.high),
      highOverage: laneSize(f.highOverage) + laneSize(f.pendingHighOverage),
      bg: laneSize(f.bg),
      bgOverage: laneSize(f.bgOverage) + laneSize(f.pendingBgOverage),
    };
  }

  function getStats(factionId) {
    const f = factions.get(factionId);
    return f ? { ...f.stats } : { accepted: 0, overaged: 0, rejected: 0, processedHigh: 0, processedBg: 0 };
  }

  function clearFaction(factionId) {
    const f = factions.get(factionId);
    if (!f) return;
    laneClear(f.high);
    laneClear(f.highOverage);
    laneClear(f.pendingHighOverage);
    laneClear(f.bg);
    laneClear(f.bgOverage);
    laneClear(f.pendingBgOverage);
  }

  return {
    config: cfg,
    enqueue,
    drainFaction,
    drainAll,
    getCounts,
    getStats,
    clearFaction,
  };
}
