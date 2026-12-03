import React from 'react';
import { WifiOff, AlertTriangle } from 'lucide-react';
import type { TagData } from '@/contexts/ScadaContext';
import { formatLastSeen, isTagOffline } from '@/lib/telemetryQuality';
import { useNowTick } from '@/hooks/useTagConnection';

interface OfflineTelemetryBannerProps {
  tags: TagData[];
  stationName: string;
  sensorIds?: string[];
}

/**
 * Displays a clear banner whenever a station or its instruments have stopped
 * sending live telemetry (>15 min stale) so cached values are never mistaken
 * for live plant state.
 */
const OfflineTelemetryBanner: React.FC<OfflineTelemetryBannerProps> = ({
  tags,
  stationName,
  sensorIds,
}) => {
  const now = useNowTick(10_000);

  const monitored = tags.filter((t) => {
    if (t.notInstalled || t.instrumentType === 'pump') return false;
    if (sensorIds && !sensorIds.includes(t.id)) return false;
    return true;
  });

  if (monitored.length === 0) return null;

  const liveTags = monitored.filter((t) => !isTagOffline(t, now));
  if (liveTags.length === monitored.length) return null;

  let latestMs = 0;
  for (const t of monitored) {
    const ms = t.lastDataTime ? new Date(t.lastDataTime).getTime() : 0;
    if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
  }
  const lastSeenText = latestMs > 0 ? formatLastSeen(new Date(latestMs)) : 'Never received';

  if (liveTags.length === 0) {
    return (
      <div
        role="status"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
      >
        <div className="flex items-center gap-2 font-semibold">
          <WifiOff className="h-4 w-4 shrink-0" />
          <span>{stationName} OFFLINE — No live RTU data received</span>
        </div>
        <span className="font-mono text-[11px] text-destructive/90">
          Last data: {lastSeenText} · Cached values hidden
        </span>
      </div>
    );
  }

  return (
    <div
      role="status"
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
    >
      <div className="flex items-center gap-2 font-semibold">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>
          {stationName} Partial Telemetry — {liveTags.length}/{monitored.length} instruments live
        </span>
      </div>
      <span className="font-mono text-[11px]">
        Offline sensors show “--” until RTU reconnects
      </span>
    </div>
  );
};

export default OfflineTelemetryBanner;
