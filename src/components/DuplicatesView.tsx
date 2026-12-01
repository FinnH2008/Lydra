import { Check, Info, Layers } from 'lucide-react';
import { useMemo, useState } from 'react';
import { countCompleteTags } from '../engine/classifierAndPlanner';
import { formatCodecLabel } from '../engine/codecAndSanitizer';
import {
  AudioTrack,
  DuplicateDecision,
  DuplicateGroup,
  DuplicateMatchReason,
  DuplicateTiebreakerReason,
} from '../types/lydra';

interface DuplicatesViewProps {
  duplicateGroups: DuplicateGroup[];
  tracks: AudioTrack[];
  onSelectOriginal: (groupId: string, trackId: string) => void;
  onSetDecision: (groupId: string, decision: DuplicateDecision) => void;
  onConfirmAllRecommendations: () => void;
  onKeepAllDuplicates: () => void;
}

const MATCH_REASON_LABELS: Record<DuplicateMatchReason, string> = {
  mb_recording_id: 'Identische MusicBrainz Recording-ID',
  acoustid_fingerprint: 'Identischer AcoustID-Fingerprint',
  normalized_title_artist_duration: 'Normalisierter Titel + Künstler + Dauer (±2 s)',
};

const TIEBREAKER_LABELS: Record<DuplicateTiebreakerReason, string> = {
  higher_quality: 'Höhere Audioqualität (Lossless / Bit-Tiefe / Sample-Rate)',
  more_complete_tags: 'Tiebreaker 1: Vollständigere Original-Tags',
  larger_file_size: 'Tiebreaker 2: Größere Dateigröße',
  older_mtime: 'Tiebreaker 3: Älteres Änderungsdatum',
};

function formatMb(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function DuplicatesView({
  duplicateGroups,
  tracks,
  onSelectOriginal,
  onSetDecision,
  onConfirmAllRecommendations,
  onKeepAllDuplicates,
}: DuplicatesViewProps) {
  const [visibleGroups, setVisibleGroups] = useState(40);
  const [visibleNotices, setVisibleNotices] = useState(30);
  const trackById = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);
  const actionableGroups = useMemo(
    () => duplicateGroups.filter((g) => g.scope !== 'cross_album_notice'),
    [duplicateGroups]
  );
  const crossAlbumNotices = useMemo(
    () => duplicateGroups.filter((g) => g.scope === 'cross_album_notice'),
    [duplicateGroups]
  );
  const confirmedCount = useMemo(
    () => actionableGroups.filter((g) => g.decision === 'confirmed').length,
    [actionableGroups]
  );
  const unconfirmedCount = useMemo(
    () => actionableGroups.filter((g) => g.decision !== 'confirmed').length,
    [actionableGroups]
  );

  return (
    <div className="space-y-8">
      <div className="bg-studio-surface border border-studio-border rounded-lg p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-slate-100">
            Album-bewusste Track-Duplikate (niemals automatisches Löschen)
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl leading-relaxed">
            Duplikate werden nur innerhalb desselben gematchten Releases, zwischen losen Dateien
            oder bei loser Lossy-Datei gegen ein Lossless-Exemplar gebildet. DJ-Remixes werden nie
            als Duplikat ihres Originals markiert. Bestätigte Duplikate wandern journalisiert nach{' '}
            <span className="font-mono text-slate-200">_Duplikate/{'{Künstler}'}/</span>.
          </p>
          <div className="font-mono text-xs tabular-nums text-slate-400 pt-1">
            {actionableGroups.length} aktive Gruppen ({confirmedCount} bestätigt) ·{' '}
            {crossAlbumNotices.length} Cross-Album-Hinweise
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0 w-full lg:w-auto">
          <button
            type="button"
            onClick={onConfirmAllRecommendations}
            disabled={actionableGroups.length === 0 || unconfirmedCount === 0}
            className={`flex-1 lg:flex-none min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold whitespace-nowrap transition-colors ${
              actionableGroups.length === 0
                ? 'bg-studio-bg text-slate-500 border border-studio-border cursor-not-allowed'
                : unconfirmedCount === 0
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 cursor-default'
                  : 'bg-sky-400 text-slate-950 hover:bg-sky-300'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
            <span>
              {actionableGroups.length === 0
                ? 'Alle Empfehlungen befolgen (0)'
                : unconfirmedCount === 0
                  ? `Alle ${actionableGroups.length} Empfehlungen bestätigt`
                  : `Alle Empfehlungen befolgen (${unconfirmedCount})`}
            </span>
          </button>
          <button
            type="button"
            onClick={onKeepAllDuplicates}
            disabled={actionableGroups.length === 0}
            className={`flex-1 lg:flex-none min-h-[42px] px-3.5 py-2 rounded-md border text-xs font-medium whitespace-nowrap ${
              actionableGroups.length === 0
                ? 'border-studio-border bg-studio-bg text-slate-500 cursor-not-allowed'
                : 'border-studio-border bg-studio-bg text-slate-300 hover:border-slate-500'
            }`}
          >
            Alle behalten
          </button>
        </div>
      </div>

      {/* Section 1: Actionable Duplicate Groups */}
      <section className="space-y-4">
        <h3 className="font-display text-sm font-semibold text-slate-200">
          Aktive Duplikat-Gruppen (Ziel: _Duplikate/)
        </h3>

        {actionableGroups.length === 0 ? (
          <div className="bg-studio-surface border border-studio-border rounded-lg p-8 text-center text-sm text-slate-400">
            Keine verschiebbaren Track-Duplikate gefunden.
          </div>
        ) : (
          <div className="space-y-4">
            {actionableGroups.slice(0, visibleGroups).map((group) => (
              <div
                key={group.id}
                className="bg-studio-surface border border-studio-border rounded-lg overflow-hidden"
              >
                <div className="px-5 py-4 border-b border-studio-border flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-display text-sm font-semibold text-slate-100">
                        {group.canonicalArtist} — {group.title}
                      </span>
                      <span className="text-slate-600">·</span>
                      <span className="text-xs text-slate-400">
                        {MATCH_REASON_LABELS[group.matchReason]}
                      </span>
                    </div>
                    <div className="text-xs text-sky-300">
                      Empfehlungsgrund: {TIEBREAKER_LABELS[group.tiebreakerReason]}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0 w-full sm:w-auto">
                    <button
                      type="button"
                      onClick={() => onSetDecision(group.id, 'confirmed')}
                      className={`flex-1 sm:flex-none min-h-[42px] sm:min-h-0 inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-md text-xs font-medium whitespace-nowrap ${
                        group.decision === 'confirmed'
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                          : 'bg-sky-400 text-slate-950 font-semibold hover:bg-sky-300'
                      }`}
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>
                        {group.decision === 'confirmed' ? 'Bestätigt' : 'Empfehlung bestätigen'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onSetDecision(group.id, 'keep_both')}
                      className={`flex-1 sm:flex-none min-h-[42px] sm:min-h-0 px-3 py-2 sm:py-1.5 rounded-md text-xs font-medium whitespace-nowrap border ${
                        group.decision === 'keep_both'
                          ? 'border-sky-400 bg-sky-400/15 text-sky-300'
                          : 'border-studio-border bg-studio-bg text-slate-300 hover:border-slate-500'
                      }`}
                    >
                      Alle behalten
                    </button>
                  </div>
                </div>

                {/* Mobile Duplicate Candidates */}
                <div className="md:hidden divide-y divide-studio-border">
                  {group.trackIds.map((tid) => {
                    const track = trackById.get(tid);
                    if (!track) return null;
                    const isOriginal = group.selectedOriginalId === tid;
                    const keepAll = group.decision === 'keep_both';
                    const isConfirmedMove = group.decision === 'confirmed';
                    return (
                      <div key={tid} className="p-4 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">
                            {keepAll ? (
                              <span className="text-sky-300">Bleibt im Hauptbaum</span>
                            ) : isOriginal ? (
                              <span className="text-emerald-400">Original (Hauptbaum)</span>
                            ) : isConfirmedMove ? (
                              <span className="text-amber-400">Bestätigt · → _Duplikate/</span>
                            ) : (
                              <span className="text-slate-400">Empfehlung · Unbestätigt</span>
                            )}
                          </span>
                          <span className="font-mono text-slate-400">
                            {formatMb(track.sizeBytes || 0)} · {String(track.mtimeIso || '').slice(0, 10) || '—'}
                          </span>
                        </div>
                        <div className="font-mono tabular-nums text-slate-200">
                          {formatCodecLabel(track.codec, track.extension)} ·{' '}
                          {track.bitDepth ? `${track.bitDepth}b/` : ''}
                          {((track.sampleRateHz || 44100) / 1000).toFixed(1)}k · {track.bitrateKbps || 0} kbps ·{' '}
                          {countCompleteTags(track)}/10 Tags
                        </div>
                        <div className="font-mono text-slate-400 truncate">
                          {track.sourceRelativePath}
                        </div>
                        {!isOriginal && !keepAll && (
                          <button
                            type="button"
                            onClick={() => onSelectOriginal(group.id, tid)}
                            className="w-full min-h-[42px] px-3 py-2 rounded border border-studio-border bg-studio-bg text-slate-200 hover:border-sky-400 hover:text-sky-300 font-medium"
                          >
                            Als Original wählen
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Desktop Duplicate Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full min-w-[820px] table-fixed text-left text-xs">
                    <thead className="bg-studio-sidebar text-slate-400 border-b border-studio-border">
                      <tr>
                        <th className="w-[19%] py-2.5 pl-5 pr-3 font-medium">Rolle</th>
                        <th className="w-[22%] py-2.5 px-3 font-medium">Codec &amp; Qualität</th>
                        <th className="w-[21%] py-2.5 px-3 font-medium">Tags · Größe · Datum</th>
                        <th className="w-[22%] py-2.5 px-3 font-medium">Quellpfad</th>
                        <th className="w-[16%] py-2.5 pl-3 pr-5 font-medium text-right">Auswahl</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-studio-border">
                      {group.trackIds.map((tid) => {
                        const track = trackById.get(tid);
                        if (!track) return null;
                        const isOriginal = group.selectedOriginalId === tid;
                        const keepAll = group.decision === 'keep_both';
                        const isConfirmedMove = group.decision === 'confirmed';
                        return (
                          <tr key={tid} className="hover:bg-slate-800/30">
                            <td className="py-3 pl-5 pr-3 font-medium truncate">
                              {keepAll ? (
                                <span className="text-sky-300">Bleibt im Hauptbaum</span>
                              ) : isOriginal ? (
                                <span className="text-emerald-400">Original (Hauptbaum)</span>
                              ) : isConfirmedMove ? (
                                <span className="text-amber-400">Bestätigt · → _Duplikate/</span>
                              ) : (
                                <span className="text-slate-400">Empfehlung · Unbestätigt</span>
                              )}
                            </td>
                            <td className="py-3 px-3 font-mono tabular-nums text-slate-200 truncate">
                              {formatCodecLabel(track.codec, track.extension)} ·{' '}
                              {track.bitDepth ? `${track.bitDepth}b/` : ''}
                              {((track.sampleRateHz || 44100) / 1000).toFixed(1)}k · {track.bitrateKbps || 0} kbps
                            </td>
                            <td className="py-3 px-3 font-mono tabular-nums text-slate-400 truncate">
                              {countCompleteTags(track)}/10 Tags · {formatMb(track.sizeBytes || 0)} ·{' '}
                              {String(track.mtimeIso || '').slice(0, 10) || '—'}
                            </td>
                            <td
                              className="py-3 px-3 font-mono text-slate-400 truncate"
                              title={track.sourceRelativePath}
                            >
                              {track.sourceRelativePath}
                            </td>
                            <td className="py-3 pl-3 pr-5 text-right whitespace-nowrap">
                              {!isOriginal && !keepAll ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectOriginal(group.id, tid)}
                                  className="px-2.5 py-1 rounded border border-studio-border bg-studio-bg text-slate-200 hover:border-sky-400 hover:text-sky-300"
                                >
                                  Als Original wählen
                                </button>
                              ) : (
                                <span className="text-slate-500">
                                  {group.recommendedOriginalId === tid ? 'Empfohlen' : 'Gewählt'}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
            {actionableGroups.length > visibleGroups && (
              <div className="bg-studio-surface border border-studio-border rounded-lg px-4 py-3 flex items-center justify-between gap-3 text-xs">
                <span className="font-mono text-slate-400">
                  Zeige {visibleGroups} von {actionableGroups.length} Duplikat-Gruppen
                </span>
                <button
                  type="button"
                  onClick={() => setVisibleGroups((n) => n + 40)}
                  className="px-3.5 py-2 rounded-md border border-studio-border bg-studio-bg text-sky-300 font-medium hover:border-sky-400"
                >
                  Weitere 40 laden
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Section 2: Cross-Album Info Notices (NO Move Recommendation!) */}
      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <Layers className="h-4 w-4 text-slate-400" />
          <h3 className="font-display text-sm font-semibold text-slate-200">
            Cross-Album-Hinweise (keine Duplikate, keine Verschiebeempfehlung)
          </h3>
        </div>

        {crossAlbumNotices.length === 0 ? (
          <div className="bg-studio-surface border border-studio-border rounded-lg p-6 text-xs text-slate-400">
            Keine albumübergreifenden Track-Überschneidungen erkannt.
          </div>
        ) : (
          <div className="divide-y divide-studio-border bg-studio-surface border border-studio-border rounded-lg">
            {crossAlbumNotices.slice(0, visibleNotices).map((notice) => (
              <div key={notice.id} className="p-5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                    <Info className="h-4 w-4 text-sky-400 shrink-0" />
                    <span>
                      {notice.canonicalArtist} — {notice.title}
                    </span>
                  </div>
                  <span className="text-xs text-slate-400">{notice.crossAlbumNote}</span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 text-xs">
                  {notice.trackIds.map((tid) => {
                    const t = trackById.get(tid);
                    if (!t) return null;
                    return (
                      <div
                        key={tid}
                        className="bg-studio-bg border border-studio-border rounded-md px-3.5 py-2.5 space-y-0.5"
                      >
                        <div className="text-slate-200 font-medium">
                          Album: {t.matchedRelease?.title ?? t.album} ({t.year})
                        </div>
                        <div className="font-mono text-slate-400 truncate">
                          {formatCodecLabel(t.codec, t.extension)} · {t.bitrateKbps || 0} kbps ·{' '}
                          {t.sourceRelativePath}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            {crossAlbumNotices.length > visibleNotices && (
              <div className="px-5 py-3 bg-studio-sidebar flex items-center justify-between gap-3 text-xs">
                <span className="font-mono text-slate-400">
                  Zeige {visibleNotices} von {crossAlbumNotices.length} Hinweisen
                </span>
                <button
                  type="button"
                  onClick={() => setVisibleNotices((n) => n + 30)}
                  className="text-sky-300 font-medium hover:text-sky-200"
                >
                  Weitere 30 anzeigen
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
