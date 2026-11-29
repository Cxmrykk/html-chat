/**
 * A small least-recently-used cache. Every entry has a weight (1 unless
 * `weigh` says otherwise); once there are more than `maxEntries` entries, or
 * their weights add up to more than `maxWeight`, the entries used longest ago
 * are dropped. An entry heavier than the whole limit is never kept.
 */
export function createLRU({ maxEntries = Infinity, maxWeight = Infinity, weigh = () => 1 } = {}) {
  const entries = new Map();
  let total = 0;

  const trim = () => {
    while (entries.size && (entries.size > maxEntries || total > maxWeight)) {
      const [key, entry] = entries.entries().next().value;
      entries.delete(key);
      total -= entry.weight;
    }
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      // Most recently used goes last.
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },

    has(key) {
      return entries.has(key);
    },

    /** Store `value` under `key`, and hand it back. */
    set(key, value) {
      const old = entries.get(key);
      if (old) {
        entries.delete(key);
        total -= old.weight;
      }
      const weight = weigh(key, value);
      if (weight > maxWeight) return value;
      entries.set(key, { value, weight });
      total += weight;
      trim();
      return value;
    },

    delete(key) {
      const old = entries.get(key);
      if (!old) return;
      entries.delete(key);
      total -= old.weight;
    },

    clear() {
      entries.clear();
      total = 0;
    },
  };
}

/**
 * The weight of a string-to-string entry: its characters. A value that is
 * the key itself costs nothing more, since the two share one string.
 */
export function weighStrings(key, value) {
  const own = typeof key === 'string' ? key.length : 0;
  const extra = typeof value === 'string' && value !== key ? value.length : 0;
  return own + extra + 32;
}
