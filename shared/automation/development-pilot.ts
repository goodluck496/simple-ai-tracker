export interface PilotEntry {
  taskId: string;
  review: 'independent' | 'assisted' | 'failed' | '';
  quality: 'accepted' | 'returned' | '';
  minutes: number | null;
  incidents: number | null;
}

export const PILOT_LIMIT = 10;

export function pilotEntries(input: unknown): PilotEntry[] {
  const entries = new Map<string, PilotEntry>();
  if (!Array.isArray(input)) return [];
  for (const entry of input) {
    if (!entry || typeof entry.taskId !== 'string' || !entry.taskId.trim()) continue;
    const { taskId, review, quality, minutes, incidents } = entry;
    entries.set(taskId, {
      taskId,
      review: ['independent', 'assisted', 'failed'].includes(review) ? review : '',
      quality: ['accepted', 'returned'].includes(quality) ? quality : '',
      minutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : null,
      incidents: Number.isSafeInteger(incidents) && incidents >= 0 ? incidents : null,
    });
    if (entries.size === PILOT_LIMIT) break;
  }
  return [...entries.values()];
}

export function pilotSummary(entries: PilotEntry[]) {
  const rows = pilotEntries(entries);
  const times = rows.flatMap(row => row.minutes === null ? [] : [row.minutes]).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return {
    reviewed: rows.filter(row => row.review).length,
    independent: rows.filter(row => row.review === 'independent').length,
    qualityKnown: rows.filter(row => row.quality).length,
    accepted: rows.filter(row => row.quality === 'accepted').length,
    timeKnown: times.length,
    median: !times.length ? null : times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2,
    safetyKnown: rows.filter(row => row.incidents !== null).length,
    incidents: rows.reduce((sum, row) => sum + (row.incidents ?? 0), 0),
  };
}
