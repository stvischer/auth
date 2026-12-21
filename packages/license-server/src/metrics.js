// Minimal in-process metrics, exposed at GET /metrics in Prometheus text format.

export function createMetrics() {
  /** @type {Map<string, number>} */
  const counters = new Map();
  /** @type {Map<string, { count: number, sum: number }>} */
  const summaries = new Map();
  /** @type {Map<string, number>} */
  const gauges = new Map();

  const key = (name, labels) =>
    labels && Object.keys(labels).length
      ? `${name}{${Object.entries(labels)
          .map(([k, v]) => `${k}="${String(v).replace(/["\\\n]/g, '_')}"`)
          .join(',')}}`
      : name;

  return {
    inc(name, labels, by = 1) {
      const k = key(name, labels);
      counters.set(k, (counters.get(k) ?? 0) + by);
    },
    set(name, labels, value) {
      gauges.set(key(name, labels), value);
    },
    observe(name, value, labels) {
      const k = key(name, labels);
      const s = summaries.get(k) ?? { count: 0, sum: 0 };
      s.count += 1;
      s.sum += value;
      summaries.set(k, s);
    },
    get(name, labels) {
      const k = key(name, labels);
      return counters.get(k) ?? gauges.get(k);
    },
    render() {
      const lines = [];
      for (const [k, v] of counters) lines.push(`license_${k} ${v}`);
      for (const [k, v] of gauges) lines.push(`license_${k} ${v}`);
      for (const [k, s] of summaries) {
        const brace = k.indexOf('{');
        const name = brace === -1 ? k : k.slice(0, brace);
        const labels = brace === -1 ? '' : k.slice(brace);
        lines.push(`license_${name}_count${labels} ${s.count}`, `license_${name}_sum${labels} ${s.sum}`);
      }
      return `${lines.join('\n')}\n`;
    },
  };
}
