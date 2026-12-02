import {
  AudioWaveform,
  CheckCircle2,
  ChevronDown,
  Disc3,
  RefreshCw,
  Sliders,
  Sparkles,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { AudioTrack, ManualAssignment } from '../types/lydra';

export interface ReviewTrackGroup {
  key: string;
  artistLabel: string;
  albumLabel: string;
  trackIds: string[];
  losslessCount: number;
  lossyCount: number;
}

export function groupReviewTracksByArtistAlbum(tracks: AudioTrack[]): ReviewTrackGroup[] {
  const map = new Map<string, ReviewTrackGroup>();
  for (const track of tracks) {
    const rawArtist = (track.albumArtist || track.artist || '').trim();
    const artistLabel =
      rawArtist && rawArtist.toLowerCase() !== 'unbekannter künstler' && rawArtist.toLowerCase() !== 'unbekannter kuenstler'
        ? rawArtist
        : 'Unbekannter Künstler';
    const rawAlbum = (track.album || '').trim();
    const cleanDir = (track.sourceDir || '')
      .replace(/^_Review\/(Lossless|Lossy)\/?/i, '')
      .trim();
    const albumLabel = rawAlbum || cleanDir || 'Einzelne Tracks';
    const key = `${artistLabel.toLowerCase()}::${albumLabel.toLowerCase()}`;
    const isLossless = ['flac', 'alac', 'pcm_s24le', 'pcm_s16le', 'aiff'].includes(
      String(track.codec || '').toLowerCase()
    );
    const existing = map.get(key);
    if (existing) {
      existing.trackIds.push(track.id);
      if (isLossless) existing.losslessCount += 1;
      else existing.lossyCount += 1;
    } else {
      map.set(key, {
        key,
        artistLabel,
        albumLabel,
        trackIds: [track.id],
        losslessCount: isLossless ? 1 : 0,
        lossyCount: isLossless ? 0 : 1,
      });
    }
  }
  return Array.from(map.values()).sort(
    (a, b) =>
      b.trackIds.length - a.trackIds.length ||
      a.artistLabel.localeCompare(b.artistLabel, 'de')
  );
}

interface ReviewBatchPanelProps {
  reviewTracks: AudioTrack[];
  backendConnected: boolean;
  backupConfirmed?: boolean;
  queueBusy: boolean;
  onRescanReview: (options?: { trackIds?: string[]; useAudioId?: boolean; autoApply?: boolean }) => void;
  onBatchAssign: (trackIds: string[], assignment: ManualAssignment) => void;
  onFilterByQuery?: (query: string) => void;
}

export function ReviewBatchPanel({
  reviewTracks,
  backendConnected,
  backupConfirmed = false,
  queueBusy,
  onRescanReview,
  onBatchAssign,
  onFilterByQuery,
}: ReviewBatchPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [showAllGroups, setShowAllGroups] = useState(false);

  const groups = useMemo(() => groupReviewTracksByArtistAlbum(reviewTracks), [reviewTracks]);
  const visibleGroups = showAllGroups ? groups : groups.slice(0, 8);

  if (reviewTracks.length === 0) return null;

  return (
    <section
      aria-label="Review-Tracks schnell neu scannen und gruppiert bearbeiten"
      className="rounded-2xl bg-studio-surface border border-amber-400/30 overflow-hidden"
    >
      {/* Header Bar */}
      <div className="px-4 py-3.5 sm:px-5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-amber-400/[0.04]">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-2.5 text-left min-w-0 cursor-pointer"
        >
          <ChevronDown
            className={`h-4 w-4 text-amber-300 shrink-0 transition-transform duration-200 ${
              expanded ? '' : '-rotate-90'
            }`}
          />
          <div className="min-w-0">
            <div className="text-xs sm:text-sm font-semibold text-slate-100 flex items-center gap-2 flex-wrap">
              <span>Review schnell abarbeiten</span>
              <span className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-amber-400/15 text-amber-300 tabular-nums">
                {reviewTracks.length} Tracks · {groups.length}{' '}
                {groups.length === 1 ? 'Gruppe' : 'Gruppen'}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Scannt ausschließlich offene Review-Dateien (Album-First, MusicBrainz, Deezer, Apple Music &amp; Shazam) — ohne die gesamte Bibliothek neu zu scannen.
            </p>
          </div>
        </button>

        <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto shrink-0">
          <button
            type="button"
            disabled={queueBusy}
            onClick={() => onRescanReview({ useAudioId: false })}
            className="flex-1 sm:flex-none min-h-[42px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold hover:bg-sky-300 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${queueBusy ? 'animate-spin' : ''}`} />
            <span>Nur Review neu scannen ({reviewTracks.length})</span>
          </button>

          {backendConnected && backupConfirmed && (
            <button
              type="button"
              disabled={queueBusy}
              onClick={() => onRescanReview({ useAudioId: false, autoApply: true })}
              className="flex-1 sm:flex-none min-h-[42px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-400 text-slate-950 text-xs font-semibold hover:bg-emerald-300 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
              title="Scannt alle offenen Review-Tracks und taggt & sortiert neu erkannte Tracks sofort ein (mit Rollback-Journal)"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span>Scannen &amp; einsortieren</span>
            </button>
          )}

          {backendConnected && (
            <button
              type="button"
              disabled={queueBusy}
              onClick={() => onRescanReview({ useAudioId: true })}
              className="flex-1 sm:flex-none min-h-[42px] sm:min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-sky-400/40 bg-sky-400/10 text-sky-200 text-xs font-medium hover:bg-sky-400/20 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
            >
              <AudioWaveform className="h-3.5 w-3.5 shrink-0" />
              <span>Mit Audio-ID</span>
            </button>
          )}
        </div>
      </div>

      {/* Grouped Artist / Album List */}
      {expanded && (
        <div className="border-t border-studio-border divide-y divide-studio-border/70">
          {visibleGroups.map((group) => (
            <div
              key={group.key}
              className="px-4 py-3 sm:px-5 flex flex-col md:flex-row md:items-center justify-between gap-2.5 hover:bg-studio-elevated/40 transition-colors"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-studio-bg border border-studio-border flex items-center justify-center shrink-0">
                  <Disc3 className="h-4 w-4 text-amber-300/90" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    {onFilterByQuery ? (
                      <button
                        type="button"
                        onClick={() =>
                          onFilterByQuery(
                            group.artistLabel !== 'Unbekannter Künstler'
                              ? group.artistLabel
                              : group.albumLabel
                          )
                        }
                        className="text-xs sm:text-sm font-semibold text-slate-100 hover:text-sky-300 truncate text-left cursor-pointer"
                        title="Liste auf diese Gruppe filtern"
                      >
                        {group.artistLabel}
                      </button>
                    ) : (
                      <span className="text-xs sm:text-sm font-semibold text-slate-100 truncate">
                        {group.artistLabel}
                      </span>
                    )}
                    <span className="font-mono text-[11px] text-amber-300 tabular-nums shrink-0">
                      {group.trackIds.length}{' '}
                      {group.trackIds.length === 1 ? 'Track' : 'Tracks'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 truncate">
                    {group.albumLabel}
                    {group.losslessCount > 0 && group.lossyCount > 0
                      ? ` · ${group.losslessCount} Lossless, ${group.lossyCount} Lossy`
                      : group.losslessCount > 0
                        ? ' · Lossless'
                        : ' · Lossy'}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 sm:flex sm:flex-wrap items-center gap-1.5 w-full md:w-auto shrink-0">
                <button
                  type="button"
                  disabled={queueBusy}
                  onClick={() => onRescanReview({ trackIds: group.trackIds, useAudioId: false })}
                  className="min-h-[40px] sm:min-h-[34px] inline-flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg border border-sky-400/35 bg-sky-400/10 text-sky-200 text-[11px] sm:text-xs font-medium hover:bg-sky-400/20 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3 shrink-0" />
                  <span>Scannen</span>
                </button>
                <button
                  type="button"
                  disabled={queueBusy}
                  onClick={() => onBatchAssign(group.trackIds, 'album_track')}
                  className="min-h-[40px] sm:min-h-[34px] inline-flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg border border-emerald-400/35 bg-emerald-400/10 text-emerald-200 text-[11px] sm:text-xs font-medium hover:bg-emerald-400/20 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
                >
                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                  <span>Als Album</span>
                </button>
                <button
                  type="button"
                  disabled={queueBusy}
                  onClick={() => onBatchAssign(group.trackIds, 'dj_remix')}
                  className="min-h-[40px] sm:min-h-[34px] inline-flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg border border-studio-border bg-studio-bg text-slate-300 text-[11px] sm:text-xs font-medium hover:border-sky-400/50 hover:text-slate-100 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
                >
                  <Sliders className="h-3 w-3 shrink-0" />
                  <span>DJ-Remix</span>
                </button>
              </div>
            </div>
          ))}

          {groups.length > 8 && (
            <div className="px-4 py-2.5 sm:px-5 flex items-center justify-between gap-2 bg-studio-bg/50 text-xs">
              <span className="text-slate-400 font-mono tabular-nums">
                {showAllGroups
                  ? `Alle ${groups.length} Gruppen sichtbar`
                  : `${visibleGroups.length} von ${groups.length} Gruppen`}
              </span>
              <button
                type="button"
                onClick={() => setShowAllGroups((prev) => !prev)}
                className="text-sky-400 hover:text-sky-300 font-medium cursor-pointer"
              >
                {showAllGroups ? 'Weniger anzeigen' : `Alle ${groups.length} Gruppen anzeigen`}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
