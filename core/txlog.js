// Tiny, DOM-free transaction ring buffer for auditing economy and entity lifecycle events.

// Create a bounded ring buffer storing recent structured transaction entries.
export function createTxLog(maxEntries = 250) {
  return {
    maxEntries,
    entries: [],
    seq: 0,
  };
}

// Append one timestamped transaction record, evicting the oldest when over maxEntries.
export function recordTx(log, type, detail = '') {
  if (!log) return;
  const seq = ++log.seq;
  const now = new Date();
  const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  log.entries.push({ seq, ts, type, detail });
  if (log.entries.length > log.maxEntries) log.entries.shift();
}

// Clear all recorded entries while preserving sequence numbering.
export function clearTxLog(log) {
  if (!log) return;
  log.entries.length = 0;
}

// Format all entries into a readable, paste-friendly monospace trace.
export function formatTxLog(log) {
  if (!log || log.entries.length === 0) return '(no entries yet)';
  return log.entries
    .map((e) => `#${String(e.seq).padStart(3, '0')} [${e.ts}] ${e.type.padEnd(14)} ${e.detail}`)
    .join('\n');
}
