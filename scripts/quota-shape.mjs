// Pure part of quota-writer.mjs: turns the usage endpoint's JSON into the hub's quotaFile.
const WINDOW_HOURS = { seven_day: 168, five_hour: 5 };

function windowOf(b, bucket) {
  if (typeof b?.utilization !== 'number') return null;
  return {
    percentLeft: Math.round((100 - b.utilization) * 10) / 10,
    resetsAt: b.resets_at ?? null,
    label: bucket === 'seven_day' ? '7-day' : bucket === 'five_hour' ? '5-hour' : bucket.replace(/_/g, ' '),
    // length of the window in hours, so the board can place "now" inside it (the usage endpoint only gives the reset time)
    ...(WINDOW_HOURS[bucket] ? { windowHours: WINDOW_HOURS[bucket] } : {}),
  };
}

// null when the main bucket has no numeric utilization. fiveHour is added only when the plan reports a 5-hour bucket (and the main bucket is not it).
export function quotaFileOf(usage, bucket = 'seven_day') {
  const q = windowOf(usage?.[bucket], bucket);
  if (!q) return null;
  const five = bucket === 'five_hour' ? null : windowOf(usage?.five_hour, 'five_hour');
  return five ? { ...q, fiveHour: five } : q;
}
