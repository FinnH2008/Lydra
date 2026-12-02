import {
  AlertTriangle,
  AudioWaveform,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Disc3,
  Film,
  FolderInput,
  FolderKanban,
  FolderOpen,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Trash2,
} from 'lucide-react';
import { ChangeEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatSpeedReverbLabel,
  isSlowedOrReverbTrack,
  NextModeAction,
} from '../engine/classifierAndPlanner';
import { formatCodecLabel } from '../engine/codecAndSanitizer';
import { formatEta } from '../engine/eta';
import {
  AnalysisReport,
  AudioTrack,
  BackgroundQueueState,
  CompanionFile,
  EvaluatedTrackPlan,
  InboxStatus,
  LeftoverFile,
  ManualAssignment,
  PipelineConfig,
  RollbackJournal,
  SqliteCacheState,
} from '../types/lydra';
import { NewMusicInboxCard } from './NewMusicInboxCard';
import { ReviewBatchPanel } from './ReviewBatchPanel';
import { NavSectionId } from './Sidebar';

export type LibraryFilterId =
  | 'all'
  | 'lossless'
  | 'lossy_high'
  | 'lossy_low'
  | 'dj_remix'
  | 'slowed_reverb'
  | 'review'
  | 'lookup_failed'
  | 'conflicts';

interface LibraryViewProps {
  tracks: AudioTrack[];
  trackPlans: Map<string, EvaluatedTrackPlan>;
  companions: CompanionFile[];
  leftovers: LeftoverFile[];
  report: AnalysisReport;
  config: PipelineConfig;
  mode1Completed: boolean;
  mode2Completed: boolean;
  mode3Completed: boolean;
  nextAction: NextModeAction;
  queue: BackgroundQueueState;
  journal: RollbackJournal;
  cache: SqliteCacheState;
  backendConnected: boolean;
  backendUrl: string;
  backendChecking: boolean;
  musicDirExists: boolean | null;
  inboxStatus: InboxStatus | null;
  inboxBusy: boolean;
  importingFiles: boolean;
  importProgressLabel: string;
  activeSourceLabel: string | null;
  searchQuery: string;
  activeFilter: LibraryFilterId;
  onBackendUrlChange: (url: string) => void;
  onCheckBackend: () => void;
  onStartBackendScan: () => void;
  onToggleInbox: (enabled: boolean) => void;
  onTriggerInboxProcess: () => void;
  onImportLocalFiles: (files: FileList) => void;
  onClearLoadedLibrary: () => void;
  onSearchChange: (q: string) => void;
  onFilterChange: (f: LibraryFilterId) => void;
  onSelectTrack: (trackId: string) => void;
  onNavigateSection: (section: NavSectionId) => void;
  onToggleKeepReviewInPlace: (keep: boolean) => void;
  onPauseQueue: () => void;
  onResumeQueue: () => void;
  onResumeInterrupted: () => void;
  onRollbackJournal: () => void;
  onRetryFailedLookups: (options?: { trackIds?: string[]; includeUnmatched?: boolean }) => void;
  onRetagWithAudioId: (options: { scope: 'review' | 'all' | 'selected'; trackIds?: string[] }) => void;
  onRescanReviewOnly: (options?: { trackIds?: string[]; useAudioId?: boolean; autoApply?: boolean }) => void;
  onBatchReviewAssign: (trackIds: string[], assignment: ManualAssignment) => void;
  albumBundleProposalCount?: number;
  completeAlbumCount?: number;
  onOpenAlbumBundler?: () => void;
  onTriggerPendingReRun: () => void;
  onRescanBackend: () => void;
  onCleanupEmptyDirs: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

function formatShortCodec(codec: string, extension: string): string {
  const c = (codec || '').toUpperCase();
  if (c.includes('FLAC')) return 'FLAC';
  if (c.includes('ALAC')) return 'ALAC';
  if (c.includes('WAV')) return 'WAV';
  if (c.includes('AIFF')) return 'AIFF';
  if (c.includes('OPUS')) return 'OPUS';
  if (c.includes('AAC')) return 'AAC';
  if (c.includes('OGG')) return 'OGG';
  if (c.includes('MP3')) return 'MP3';
  const ext = (extension || '').replace(/^\./, '').toUpperCase();
  return ext || 'AUDIO';
}

export function LibraryView({
  tracks,
  trackPlans,
  companions,
  leftovers,
  report,
  config,
  mode1Completed,
  mode2Completed,
  mode3Completed,
  nextAction,
  queue,
  journal,
  cache,
  backendConnected,
  backendUrl,
  backendChecking,
  musicDirExists,
  inboxStatus,
  inboxBusy,
  importingFiles,
  importProgressLabel,
  activeSourceLabel,
  searchQuery,
  activeFilter,
  onBackendUrlChange,
  onCheckBackend,
  onStartBackendScan,
  onToggleInbox,
  onTriggerInboxProcess,
  onImportLocalFiles,
  onClearLoadedLibrary,
  onSearchChange,
  onFilterChange,
  onSelectTrack,
  onNavigateSection,
  onToggleKeepReviewInPlace,
  onPauseQueue,
  onResumeQueue,
  onResumeInterrupted,
  onRollbackJournal,
  onRetryFailedLookups,
  onRetagWithAudioId,
  onRescanReviewOnly,
  onBatchReviewAssign,
  albumBundleProposalCount = 0,
  completeAlbumCount = 0,
  onOpenAlbumBundler,
  onTriggerPendingReRun,
  onRescanBackend,
  onCleanupEmptyDirs,
}: LibraryViewProps) {
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const [visibleCount, setVisibleCount] = useState(50);
  const [visibleCompanionsCount, setVisibleCompanionsCount] = useState(30);
  const [visibleLeftoversCount, setVisibleLeftoversCount] = useState(30);
  const [companionsOpen, setCompanionsOpen] = useState(false);
  const [leftoversOpen, setLeftoversOpen] = useState(false);

  useEffect(() => {
    setVisibleCount(50);
  }, [activeFilter, searchQuery]);

  const hasCrashRecovery =
    journal.state === 'interrupted' ||
    (cache.interruptedAnalyzeCheckpoint !== null &&
      queue.status !== 'running' &&
      queue.status !== 'paused');

  const pendingReRunTracks = useMemo(
    () => tracks.filter((t) => t.pendingReRunTagAndMove),
    [tracks]
  );

  const handleFileSelection = (e: ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files;
    if (selected && selected.length > 0) {
      onImportLocalFiles(selected);
    }
    e.target.value = '';
  };

  const lookupFailedTracks = useMemo(
    () => tracks.filter((t) => Boolean(t.lookupError)),
    [tracks]
  );

  const unmatchedTracks = useMemo(
    () => tracks.filter((t) => !t.matchedRelease && !t.mbRecordingId),
    [tracks]
  );

  const slowedReverbCount = useMemo(
    () => tracks.filter((t) => isSlowedOrReverbTrack(t)).length,
    [tracks]
  );

  const reviewTracks = useMemo(
    () =>
      tracks.filter((t) => {
        const p = trackPlans.get(t.id);
        return (
          p?.classification === 'review_low_confidence' ||
          p?.classification === 'review_no_release_match'
        );
      }),
    [tracks, trackPlans]
  );

  const reviewTotalCount = report.reviewLosslessCount + report.reviewLossyCount;
  const lossyTotalCount = report.lossyHighCount + report.lossyLowCount;

  const filteredTracks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tracks.filter((track) => {
      const plan = trackPlans.get(track.id);
      if (!plan) return false;

      if (activeFilter === 'lossless' && plan.codecQuality !== 'lossless') return false;
      if (activeFilter === 'lossy_high' && plan.codecQuality !== 'lossy_high') return false;
      if (activeFilter === 'lossy_low' && plan.codecQuality !== 'lossy_low') return false;
      if (activeFilter === 'dj_remix' && plan.classification !== 'dj_remix') return false;
      if (activeFilter === 'slowed_reverb' && !isSlowedOrReverbTrack(track)) return false;
      if (
        activeFilter === 'review' &&
        plan.classification !== 'review_low_confidence' &&
        plan.classification !== 'review_no_release_match'
      ) {
        return false;
      }
      if (activeFilter === 'lookup_failed' && !track.lookupError) {
        return false;
      }
      if (
        activeFilter === 'conflicts' &&
        !plan.hasOpenArtistConflict &&
        plan.collision === 'none' &&
        !track.spectralWarningOnly &&
        !track.detachedFromAlbum &&
        !track.lookupError
      ) {
        return false;
      }

      if (!q) return true;
      return (
        String(track.title ?? '').toLowerCase().includes(q) ||
        String(track.artist ?? '').toLowerCase().includes(q) ||
        String(plan.resolvedAlbumArtist ?? '').toLowerCase().includes(q) ||
        String(track.album ?? '').toLowerCase().includes(q) ||
        String(track.fileName ?? '').toLowerCase().includes(q) ||
        String(track.sourceDir ?? '').toLowerCase().includes(q) ||
        String(track.codec ?? '').toLowerCase().includes(q) ||
        String(track.camelotKey ?? '').toLowerCase().includes(q) ||
        String(plan.targetRelativePath ?? '').toLowerCase().includes(q) ||
        String(track.lookupError ?? '').toLowerCase().includes(q) ||
        String(formatSpeedReverbLabel(track) ?? '').toLowerCase().includes(q)
      );
    });
  }, [tracks, trackPlans, activeFilter, searchQuery]);

  const visibleTracks = useMemo(
    () => filteredTracks.slice(0, visibleCount),
    [filteredTracks, visibleCount]
  );

  const filterButtons: Array<{ id: LibraryFilterId; label: string; count: number; warn?: boolean }> = [
    { id: 'all', label: 'Alle', count: report.totalAudioTracks },
    { id: 'lossless', label: 'Lossless', count: report.losslessCount },
    { id: 'lossy_high', label: 'Lossy', count: report.lossyHighCount },
    ...(report.lossyLowCount > 0
      ? [{ id: 'lossy_low' as LibraryFilterId, label: 'Low-Quality', count: report.lossyLowCount }]
      : []),
    ...(report.djRemixCount > 0
      ? [{ id: 'dj_remix' as LibraryFilterId, label: 'DJ-Remixes', count: report.djRemixCount }]
      : []),
    ...(slowedReverbCount > 0
      ? [{ id: 'slowed_reverb' as LibraryFilterId, label: 'Slowed / Reverb', count: slowedReverbCount }]
      : []),
    {
      id: 'review',
      label: 'Review',
      count: reviewTotalCount,
      warn: reviewTotalCount > 0,
    },
    ...(lookupFailedTracks.length > 0
      ? [
          {
            id: 'lookup_failed' as LibraryFilterId,
            label: 'Abruf offen',
            count: lookupFailedTracks.length,
            warn: true,
          },
        ]
      : []),
    {
      id: 'conflicts',
      label: 'Hinweise',
      count:
        report.skippedInMode2ArtistConflictCount +
        report.pathCollisionCount +
        report.fakeFlacWarningCount +
        report.detachedForeignTrackCount +
        lookupFailedTracks.length,
    },
  ];

  const skippedMode2Tracks = useMemo(
    () => tracks.filter((t) => trackPlans.get(t.id)?.hasOpenArtistConflict),
    [tracks, trackPlans]
  );
  const journalEntries = journal.entries ?? [];
  const journalRemovedDirs = journal.removedEmptyDirs ?? [];
  const queueErrors = queue.errors ?? [];
  const queueBusy = queue.status === 'running' || queue.status === 'paused';
  const queueProgressPct =
    queue.totalCount > 0 ? Math.min(100, Math.round((queue.processedCount / queue.totalCount) * 100)) : 0;

  const canRollback =
    backendConnected &&
    journalEntries.some((e) => e.status === 'done') &&
    journal.state !== 'rolled_back' &&
    queue.status !== 'running';

  const workflowSteps = [
    {
      num: 1,
      label: 'Analyse',
      done: mode1Completed,
      active: !mode1Completed && (tracks.length > 0 || backendConnected),
      status: mode1Completed
        ? 'Fertig'
        : queue.activeMode === 'analyze' && queue.status === 'running'
          ? 'Läuft'
          : tracks.length > 0 || backendConnected
            ? 'Bereit'
            : 'Wartet',
    },
    {
      num: 2,
      label: 'Taggen',
      done: mode2Completed,
      active: mode1Completed && !mode2Completed && backendConnected,
      status: mode2Completed
        ? 'Fertig'
        : !backendConnected && mode1Completed
          ? 'Docker nötig'
          : mode1Completed
            ? 'Bereit'
            : 'Gesperrt',
    },
    {
      num: 3,
      label: 'Sortieren',
      done: mode3Completed,
      active:
        mode2Completed &&
        !mode3Completed &&
        backendConnected &&
        report.openArtistConflictCount === 0 &&
        report.pathCollisionCount === 0,
      status: mode3Completed
        ? pendingReRunTracks.length > 0
          ? `${pendingReRunTracks.length} neu`
          : 'Fertig'
        : !backendConnected
          ? 'Docker nötig'
          : !mode2Completed
            ? 'Wartet'
            : report.openArtistConflictCount > 0
              ? `${report.openArtistConflictCount} Konflikte`
              : report.pathCollisionCount > 0
                ? `${report.pathCollisionCount} Kollisionen`
                : 'Bereit',
    },
  ];

  return (
    <div className="space-y-5">
      {/* Hidden native inputs for real local folder & audio file import */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        onChange={handleFileSelection}
        aria-label="Lokalen Musikordner auswählen"
        className="sr-only"
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept=".flac,.mp3,.m4a,.mp4,.ogg,.oga,.opus,.wav,.aiff,.aif,.wma,.jpg,.jpeg,.png,.webp,.cue,.log,.m3u,.m3u8,.pdf,.txt,.nfo,.lrc"
        onChange={handleFileSelection}
        aria-label="Einzelne Audiodateien auswählen"
        className="sr-only"
      />

      {/* Crash-Recovery Banner (only shown on real interrupted journal / SQLite checkpoint) */}
      {hasCrashRecovery && (
        <section
          aria-label="Crash-Recovery"
          className="bg-studio-surface border border-red-500/40 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-red-400">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Abgebrochener Lauf erkannt</span>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              {journal.state === 'interrupted'
                ? `Das Journal (${journalEntries.filter((e) => e.status === 'done').length} fertig, ${journalEntries.filter((e) => e.status === 'pending').length} offen) wurde unterbrochen. Du kannst fortsetzen oder vollständig zurückrollen.`
                : `Ein vorheriger Analyse-Lauf wurde bei Checkpoint #${cache.interruptedAnalyzeCheckpoint} unterbrochen.`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onResumeInterrupted}
              className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold hover:bg-sky-300 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5" />
              <span>Fortsetzen</span>
            </button>
            {journal.state === 'interrupted' && (
              <button
                type="button"
                onClick={onRollbackJournal}
                className="inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] rounded-xl border border-studio-border bg-studio-bg text-slate-200 text-xs font-medium hover:border-red-400 hover:text-red-300 whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Zurückrollen</span>
              </button>
            )}
          </div>
        </section>
      )}

      {/* 1. Sleek 3-Step Workflow Rail (compact, zero prose clutter) */}
      <section
        aria-label="Betriebsmodi"
        className="bg-studio-surface border border-studio-border rounded-2xl px-4 py-3.5 sm:px-5"
      >
        <div className="grid grid-cols-3 gap-2 sm:gap-4">
          {workflowSteps.map((step) => (
            <div key={step.num} className="flex items-center gap-2.5 min-w-0">
              <div
                className={`h-7 w-7 rounded-full flex items-center justify-center text-xs font-mono font-semibold shrink-0 ${
                  step.done
                    ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                    : step.active
                      ? 'bg-sky-400/15 text-sky-300 border border-sky-400/40'
                      : 'bg-studio-bg text-slate-500 border border-studio-border'
                }`}
              >
                {step.done ? <Check className="h-3.5 w-3.5" /> : step.num}
              </div>
              <div className="min-w-0">
                <div className="text-xs sm:text-sm font-medium text-slate-100 truncate">
                  {step.label}
                </div>
                <div
                  className={`text-[11px] font-mono truncate ${
                    step.done
                      ? 'text-emerald-400'
                      : step.active
                        ? 'text-sky-400'
                        : 'text-slate-500'
                  }`}
                >
                  {step.status}
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Contextual Blocker Notice (only if next step is actually blocked) */}
        {!nextAction.enabled &&
          nextAction.blockReason &&
          nextAction.mode !== 'done' &&
          tracks.length > 0 &&
          !queueBusy && (
            <div className="mt-3.5 pt-3 border-t border-studio-border flex flex-wrap items-center justify-between gap-2.5 text-xs">
              <div className="flex items-center gap-2 text-amber-300 min-w-0">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{nextAction.blockReason}</span>
              </div>
              {report.openArtistConflictCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigateSection('artists')}
                  className="px-3 py-1.5 min-h-[36px] rounded-lg border border-amber-500/35 bg-amber-500/10 text-amber-200 font-medium hover:bg-amber-500/15 whitespace-nowrap"
                >
                  Künstler-Check öffnen →
                </button>
              )}
            </div>
          )}

        {/* Contextual Pending Re-Run Callout (only when repaired tracks are waiting to be written & moved) */}
        {pendingReRunTracks.length > 0 && backendConnected && !queueBusy && (
          <div className="mt-3.5 pt-3 border-t border-studio-border flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>
                <strong className="text-emerald-200">
                  {pendingReRunTracks.length === 1
                    ? '1 Track'
                    : `${pendingReRunTracks.length} Tracks`}
                </strong>{' '}
                {pendingReRunTracks.length === 1
                  ? 'wurde neu erkannt und ist bereit zum Schreiben & Einsortieren.'
                  : 'wurden neu erkannt und sind bereit zum Schreiben & Einsortieren.'}
              </span>
            </div>
            <button
              type="button"
              onClick={onTriggerPendingReRun}
              className="min-h-[40px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl border border-emerald-400/45 bg-emerald-400/12 text-emerald-200 font-semibold hover:bg-emerald-400/20 whitespace-nowrap shrink-0 transition-colors"
            >
              <Play className="h-3.5 w-3.5" />
              <span>Geänderte schreiben &amp; sortieren ({pendingReRunTracks.length})</span>
            </button>
          </div>
        )}
      </section>

      {/* 2. Background Queue Progress Card (compact 1-row summary when completed cleanly) */}
      {queue.status !== 'idle' &&
        (queue.status === 'completed' && queueErrors.length === 0 ? (
          <section
            aria-label="Hintergrund-Queue"
            className="bg-studio-surface border border-studio-border rounded-2xl px-4 py-3 sm:px-5 flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <div className="flex items-center gap-2 text-slate-200">
              <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
              <span className="font-medium">
                {queue.activeMode === 'analyze'
                  ? 'Modus 1: Analyse'
                  : queue.activeMode === 'rescan_review'
                    ? 'Schneller Review-Scan'
                    : queue.activeMode === 'retry_failed'
                      ? 'MusicBrainz-Nachprüfung'
                      : queue.activeMode === 'retag_audio_id'
                        ? 'Nach-Taggen mit Musik-ID'
                        : queue.activeMode === 'tag'
                          ? 'Modus 2: Taggen & Cover'
                          : queue.activeMode === 'move'
                            ? 'Modus 3: Verschieben'
                            : 'Gezielter Re-Run'}
              </span>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="font-mono text-emerald-400">Abgeschlossen</span>
            </div>
            <span className="font-mono tabular-nums text-slate-400">
              {queue.processedCount} / {queue.totalCount} Tracks
            </span>
          </section>
        ) : (
          <section
            aria-label="Hintergrund-Queue"
            className="bg-studio-surface border border-studio-border rounded-2xl p-4 sm:p-5 space-y-3"
          >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-100">
                <span>
                  {queue.activeMode === 'analyze'
                    ? 'Modus 1: Analyse'
                    : queue.activeMode === 'rescan_review'
                      ? 'Schneller Review-Scan'
                      : queue.activeMode === 'retry_failed'
                        ? 'MusicBrainz-Nachprüfung'
                        : queue.activeMode === 'retag_audio_id'
                          ? 'Nach-Taggen mit Musik-ID'
                          : queue.activeMode === 'tag'
                            ? 'Modus 2: Taggen & Cover'
                            : queue.activeMode === 'move'
                              ? 'Modus 3: Verschieben'
                              : 'Gezielter Re-Run'}
                </span>
                <span className="text-slate-600" aria-hidden="true">
                  ·
                </span>
                <span
                  className={`text-xs font-mono ${
                    queue.status === 'completed'
                      ? 'text-emerald-400'
                      : queue.status === 'paused'
                        ? 'text-amber-400'
                        : queue.status === 'error'
                          ? 'text-red-400'
                          : 'text-sky-400'
                  }`}
                >
                  {queue.status === 'running'
                    ? `${queueProgressPct} %`
                    : queue.status === 'paused'
                      ? 'Pausiert'
                      : queue.status === 'completed'
                        ? 'Abgeschlossen'
                        : 'Fehler'}
                </span>
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {queue.processedCount} / {queue.totalCount} Tracks
                {queue.status === 'running'
                  ? queue.etaSeconds > 0
                    ? ` · ca. ${formatEta(queue.etaSeconds)}`
                    : ' · Zeit wird berechnet …'
                  : ''}
                {queue.errorCount > 0 ? ` · ${queue.errorCount} Hinweise` : ''}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {queue.status === 'running' && (
                <button
                  type="button"
                  onClick={onPauseQueue}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-xl border border-studio-border bg-studio-bg text-xs font-medium text-slate-200 hover:border-amber-400"
                >
                  <Pause className="h-3.5 w-3.5" />
                  <span>Pause</span>
                </button>
              )}
              {queue.status === 'paused' && (
                <button
                  type="button"
                  onClick={onResumeQueue}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold hover:bg-sky-300"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>Fortsetzen</span>
                </button>
              )}
            </div>
          </div>

          <div className="w-full h-2 bg-studio-bg rounded-full overflow-hidden">
            <div
              className={`h-full transition-transform duration-200 origin-left ${
                queue.status === 'completed'
                  ? 'bg-emerald-500'
                  : queue.status === 'paused'
                    ? 'bg-amber-500'
                    : queue.status === 'error'
                      ? 'bg-red-500'
                      : 'bg-sky-400'
              }`}
              style={{
                transform: `scaleX(${
                  queue.totalCount > 0 ? Math.min(1, queue.processedCount / queue.totalCount) : 0
                })`,
              }}
            />
          </div>

          {queue.currentTrackLabel && queue.status !== 'completed' && (
            <div className="text-xs text-slate-400 truncate font-mono">
              {queue.currentTrackLabel}
            </div>
          )}

          {queueErrors.length > 0 && (
            <div className="pt-2.5 border-t border-studio-border space-y-1">
              {queueErrors.slice(-4).map((err) => (
                <div key={err.id} className="text-xs text-amber-300/90 flex items-start gap-2 min-w-0">
                  <span className="font-mono text-amber-400 shrink-0">[{err.stage}]</span>
                  <span className="truncate">
                    {err.trackLabel}: {err.message}
                  </span>
                </div>
              ))}
            </div>
          )}
          </section>
        ))}

      {/* 2b. Drop-Ordner "New Musik" Auto-Import Status */}
      {backendConnected && (
        <NewMusicInboxCard
          inboxStatus={inboxStatus}
          inboxBusy={inboxBusy}
          onToggleInbox={onToggleInbox}
          onTriggerInboxProcess={onTriggerInboxProcess}
        />
      )}

      {/* 3. Empty State OR Unified Overview + Unified Toolbar + Clean Track List */}
      {tracks.length === 0 ? (
        backendConnected ? (
          <section
            aria-label="Container bereit — Analyse manuell starten"
            className="bg-studio-surface border border-studio-border rounded-2xl p-6 space-y-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2.5 text-slate-100">
                  <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0" />
                  <h2 className="font-display text-lg font-semibold">
                    Lydra ist bereit
                  </h2>
                </div>
                <p className="text-sm text-slate-400 leading-relaxed max-w-2xl">
                  Dein Musikordner ist verbunden und es wurden noch keine Dateien verändert. Starte
                  Modus 1 (rein lesend), um alle Tracks zu analysieren.
                </p>
              </div>
              <span className="font-mono text-xs text-emerald-400">Backend online</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t border-b border-studio-border py-4 text-xs">
              <div className="space-y-1">
                <div className="text-slate-500">Musikordner</div>
                <div className="font-mono text-slate-100 break-all">
                  {config.containerMusicDir}
                </div>
                <div
                  className={`font-mono ${
                    musicDirExists === false ? 'text-red-400' : 'text-emerald-400'
                  }`}
                >
                  {musicDirExists === false ? 'Nicht gefunden' : 'Erkannt & lesbar'}
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-slate-500">Erkennungs-Dienste</div>
                <div className="text-slate-200">
                  {config.shazamioAvailable ? 'ShazamIO Musik-ID · ' : ''}MusicBrainz · Cover Art ·
                  LRCLIB
                </div>
                <div className="font-mono text-slate-400">
                  AcoustID: {config.acoustidKeyConfigured ? 'aktiv' : 'optional'} · Discogs:{' '}
                  {config.discogsTokenConfigured ? 'aktiv' : 'optional'}
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-slate-500">Sicherheitsmodus</div>
                <div className="text-slate-200">Modus 1 ist 100 % Read-Only</div>
                <div className="font-mono text-slate-400">Config: {config.configDir}</div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onStartBackendScan}
                disabled={queue.status === 'running' || musicDirExists === false}
                className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[44px] rounded-xl bg-sky-400 text-slate-950 text-sm font-semibold hover:bg-sky-300 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <Play className="h-4 w-4" />
                <span>
                  {queue.status === 'running'
                    ? 'Scan läuft …'
                    : 'Bibliothek jetzt scannen & analysieren'}
                </span>
              </button>
              <button
                type="button"
                onClick={onCheckBackend}
                disabled={backendChecking}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[44px] rounded-xl border border-studio-border bg-studio-bg text-slate-200 text-xs font-medium hover:border-sky-400 whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${backendChecking ? 'animate-spin' : ''}`} />
                <span>{backendChecking ? 'Prüfe …' : 'Status neu prüfen'}</span>
              </button>
            </div>
          </section>
        ) : (
          <section
            aria-label="Produktionsdaten laden"
            className="grid grid-cols-1 lg:grid-cols-2 gap-5"
          >
            <div className="bg-studio-surface border border-studio-border rounded-2xl p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center gap-2.5 text-slate-100">
                  <FolderInput className="h-5 w-5 text-sky-400 shrink-0" />
                  <h2 className="font-display text-base font-semibold">
                    Lokalen Musikordner analysieren
                  </h2>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Wähle deinen Musikordner oder einzelne Dateien aus. Lydra liest Codec,
                  Bitrate, Tags, Cover und Begleitdateien direkt lokal ein — rein lesend, ohne
                  Upload.
                </p>
              </div>

              {importingFiles ? (
                <div className="bg-studio-bg border border-studio-border rounded-xl p-3.5 text-xs font-mono text-sky-300">
                  Lese Dateien ein: {importProgressLabel}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => folderInputRef.current?.click()}
                    className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[42px] rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold hover:bg-sky-300 whitespace-nowrap"
                  >
                    <FolderOpen className="h-4 w-4" />
                    <span>Musikordner wählen</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => filesInputRef.current?.click()}
                    className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[42px] rounded-xl border border-studio-border bg-studio-bg text-slate-200 text-xs font-medium hover:border-sky-400 whitespace-nowrap"
                  >
                    <span>Einzelne Dateien wählen</span>
                  </button>
                </div>
              )}
            </div>

            <div className="bg-studio-surface border border-studio-border rounded-2xl p-6 flex flex-col justify-between gap-5">
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 text-slate-100">
                    <Server className="h-5 w-5 text-sky-400 shrink-0" />
                    <h2 className="font-display text-base font-semibold">
                      Docker-Backend verbinden
                    </h2>
                  </div>
                  <span className="font-mono text-xs text-slate-500">Nicht verbunden</span>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Für direktes Taggen, Verschieben und Musik-ID läuft das Dashboard im
                  FastAPI-Docker-Container auf deinem Homeserver.
                </p>

                <div className="space-y-1.5">
                  <label htmlFor="backend-url-input" className="block text-xs text-slate-400">
                    Backend-URL (leer lassen im Container)
                  </label>
                  <input
                    id="backend-url-input"
                    type="url"
                    value={backendUrl}
                    onChange={(e) => onBackendUrlChange(e.target.value)}
                    placeholder="z. B. http://192.168.1.10:7070"
                    className="w-full min-h-[42px] rounded-xl bg-studio-bg border border-studio-border px-3.5 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={onCheckBackend}
                  disabled={backendChecking}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[42px] rounded-xl border border-studio-border bg-studio-bg text-slate-200 text-xs font-medium hover:border-sky-400 whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${backendChecking ? 'animate-spin' : ''}`} />
                  <span>{backendChecking ? 'Prüfe …' : 'Verbindung prüfen'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onNavigateSection('docker')}
                  className="inline-flex items-center gap-1.5 px-3 py-2.5 min-h-[42px] rounded-xl text-xs font-medium text-sky-400 hover:text-sky-300 whitespace-nowrap"
                >
                  <span>Docker-Export →</span>
                </button>
              </div>
            </div>
          </section>
        )
      ) : (
        <>
          {/* Unified Overview Card: 4 Clean KPI Metrics + 1 Single Consolidated Action Bar */}
          <section
            aria-label="Bibliotheks-Übersicht und Werkzeuge"
            className="bg-studio-surface border border-studio-border rounded-2xl overflow-hidden"
          >
            {/* 4-Column Compact KPI Strip (2x2 on mobile, 4x1 on desktop) */}
            <div className="grid grid-cols-2 lg:grid-cols-4 divide-x divide-y lg:divide-y-0 divide-studio-border">
              <button
                type="button"
                onClick={() => onFilterChange('all')}
                className="p-4 sm:p-5 text-left hover:bg-studio-elevated/70 transition-colors"
              >
                <div className="text-xs text-slate-400">Bibliothek</div>
                <div className="mt-1 font-display text-2xl font-bold tabular-nums text-slate-50">
                  {report.totalAudioTracks.toLocaleString('de-DE')}
                </div>
                <div className="mt-1 text-xs font-mono tabular-nums text-slate-400 truncate">
                  <span className="text-emerald-400">{report.losslessCount}</span> Lossless ·{' '}
                  {lossyTotalCount} Lossy
                </div>
              </button>

              <button
                type="button"
                onClick={() => onFilterChange('review')}
                className="p-4 sm:p-5 text-left hover:bg-studio-elevated/70 transition-colors"
              >
                <div className="text-xs text-slate-400">In Review</div>
                <div
                  className={`mt-1 font-display text-2xl font-bold tabular-nums ${
                    reviewTotalCount > 0 ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                >
                  {reviewTotalCount.toLocaleString('de-DE')}
                </div>
                <div className="mt-1 text-xs font-mono tabular-nums text-slate-400 truncate">
                  {report.reviewLosslessCount} Lossless · {report.reviewLossyCount} Lossy
                </div>
              </button>

              <button
                type="button"
                onClick={() => onNavigateSection('duplicates')}
                className="p-4 sm:p-5 text-left hover:bg-studio-elevated/70 transition-colors"
              >
                <div className="text-xs text-slate-400">Duplikate</div>
                <div className="mt-1 font-display text-2xl font-bold tabular-nums text-slate-50">
                  {report.duplicateGroupCount.toLocaleString('de-DE')}
                </div>
                <div className="mt-1 text-xs text-slate-400 truncate">
                  {report.duplicateMoveCount > 0
                    ? `${report.duplicateMoveCount} → _Duplikate`
                    : 'Keine offenen Duplikate'}
                </div>
              </button>

              <button
                type="button"
                onClick={() => onNavigateSection('artists')}
                className="p-4 sm:p-5 text-left hover:bg-studio-elevated/70 transition-colors"
              >
                <div className="text-xs text-slate-400">Künstler-Check</div>
                <div
                  className={`mt-1 font-display text-2xl font-bold tabular-nums ${
                    report.openArtistConflictCount > 0 ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                >
                  {report.openArtistConflictCount}
                </div>
                <div className="mt-1 text-xs text-slate-400 truncate">
                  {report.openArtistConflictCount === 0
                    ? `0 Konflikte · ${report.mixedAlbumCount} gemischt`
                    : `Offene Konflikte prüfen →`}
                </div>
              </button>
            </div>

            {/* Single Unified Action & Musik-ID Toolbar (replaces the old duplicated boxes!) */}
            <div className="px-4 py-3.5 sm:px-5 border-t border-studio-border bg-studio-sidebar/60 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-400 min-w-0">
                  <span className="font-mono text-slate-200 truncate">
                    {activeSourceLabel || config.hostMusicDir}
                  </span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    {backendConnected
                      ? config.shazamioAvailable
                        ? 'Musik-ID (ShazamIO) bereit'
                        : 'Docker-Backend verbunden'
                      : 'Lokaler Browser-Scan (Read-Only)'}
                  </span>
                </div>

                {mode1Completed && (
                  <label className="inline-flex items-center gap-2 text-xs text-slate-400 hover:text-slate-200 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={config.keepReviewTracksInPlace}
                      onChange={(e) => onToggleKeepReviewInPlace(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-600 bg-studio-bg accent-sky-400"
                    />
                    <span>Review am Ursprungsort belassen</span>
                  </label>
                )}
              </div>

              {/* Clean, non-duplicated Action Buttons */}
              <div className="flex flex-wrap items-center gap-2">
                {onOpenAlbumBundler && tracks.length > 0 && (
                  <button
                    type="button"
                    onClick={onOpenAlbumBundler}
                    className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-xl border border-emerald-400/45 bg-emerald-400/12 text-emerald-200 text-xs font-semibold hover:bg-emerald-400/20 whitespace-nowrap transition-colors cursor-pointer"
                    title="Zerrissene Alben bündeln, vollständige Alben prüfen & eigene Alben erstellen"
                  >
                    <FolderKanban className="h-3.5 w-3.5 shrink-0" />
                    <span>Alben bündeln</span>
                    {(albumBundleProposalCount > 0 || completeAlbumCount > 0) && (
                      <span className="font-mono text-[11px] px-1.5 py-0.5 rounded-md bg-emerald-400/20 text-emerald-100 tabular-nums">
                        {albumBundleProposalCount > 0
                          ? `${albumBundleProposalCount} offen`
                          : `${completeAlbumCount} voll`}
                      </span>
                    )}
                  </button>
                )}

                {reviewTotalCount > 0 && (
                  <button
                    type="button"
                    onClick={() => onRescanReviewOnly({ useAudioId: false })}
                    disabled={queueBusy}
                    className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold hover:bg-sky-300 disabled:opacity-50 whitespace-nowrap transition-colors cursor-pointer"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${queueBusy ? 'animate-spin' : ''}`} />
                    <span>Nur Review neu scannen ({reviewTotalCount})</span>
                  </button>
                )}

                {backendConnected ? (
                  <>
                    {reviewTotalCount > 0 && (
                      <button
                        type="button"
                        onClick={() => onRetagWithAudioId({ scope: 'review' })}
                        disabled={queueBusy}
                        className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-xl border border-sky-400/45 bg-sky-400/12 text-sky-200 text-xs font-semibold hover:bg-sky-400/20 disabled:opacity-50 whitespace-nowrap transition-colors"
                      >
                        <AudioWaveform className="h-3.5 w-3.5 shrink-0" />
                        <span>_Review mit Musik-ID ({reviewTotalCount})</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onRetagWithAudioId({ scope: 'all' })}
                      disabled={queueBusy}
                      className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-xl border border-studio-border bg-studio-surface text-slate-200 text-xs font-medium hover:border-sky-400/60 disabled:opacity-50 whitespace-nowrap transition-colors"
                    >
                      <AudioWaveform className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                      <span>Alle per Musik-ID ({tracks.length})</span>
                    </button>

                    {lookupFailedTracks.length > 0 && !queueBusy && (
                      <button
                        type="button"
                        onClick={() => onRetryFailedLookups({ includeUnmatched: false })}
                        className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-amber-500/40 bg-amber-500/10 text-amber-200 text-xs font-medium hover:bg-amber-500/20 whitespace-nowrap transition-colors"
                      >
                        <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                        <span>Fehlgeschlagene ({lookupFailedTracks.length})</span>
                      </button>
                    )}

                    {lookupFailedTracks.length === 0 &&
                      unmatchedTracks.length > 0 &&
                      mode1Completed &&
                      !queueBusy && (
                        <button
                          type="button"
                          onClick={() => onRetryFailedLookups({ includeUnmatched: true })}
                          className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-studio-border bg-studio-surface text-slate-300 text-xs font-medium hover:border-amber-400/60 whitespace-nowrap transition-colors"
                        >
                          <RefreshCw className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                          <span>Ohne Treffer ({unmatchedTracks.length})</span>
                        </button>
                      )}

                    <div className="hidden lg:block flex-1" />

                    <button
                      type="button"
                      onClick={onCleanupEmptyDirs}
                      disabled={queueBusy}
                      className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-studio-border bg-studio-surface text-slate-300 text-xs font-medium hover:border-slate-500 hover:text-slate-100 disabled:opacity-50 whitespace-nowrap transition-colors"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Alt-Ordner aufräumen</span>
                    </button>

                    <button
                      type="button"
                      onClick={onRescanBackend}
                      disabled={queueBusy}
                      className="flex-1 sm:flex-none min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-studio-border bg-studio-surface text-slate-300 text-xs font-medium hover:border-slate-500 hover:text-slate-100 disabled:opacity-50 whitespace-nowrap transition-colors"
                    >
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                      <span>Neu scannen</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => folderInputRef.current?.click()}
                      className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-studio-border bg-studio-surface text-slate-200 text-xs font-medium hover:border-sky-400 whitespace-nowrap"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>Ordner wechseln</span>
                    </button>
                    <button
                      type="button"
                      onClick={onClearLoadedLibrary}
                      className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-studio-border bg-studio-surface text-slate-400 text-xs font-medium hover:text-red-300 hover:border-red-400/50 whitespace-nowrap"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Leeren</span>
                    </button>
                  </>
                )}
              </div>

              {skippedMode2Tracks.length > 0 && !mode2Completed && (
                <div className="pt-2.5 border-t border-studio-border flex flex-wrap items-center justify-between gap-2 text-xs text-amber-300">
                  <span>
                    {skippedMode2Tracks.length} Track(s) mit offenem Künstlerkonflikt werden beim
                    Taggen übersprungen.
                  </span>
                  <button
                    type="button"
                    onClick={() => onNavigateSection('artists')}
                    className="text-sky-400 hover:text-sky-300 font-medium whitespace-nowrap"
                  >
                    Jetzt klären →
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* 4. Search & Segmented Filter Row */}
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div className="relative w-full xl:w-80 shrink-0">
              <Search className="h-4 w-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="Suche nach Titel, Künstler, Album, Pfad …"
                aria-label="Bibliothek durchsuchen"
                className="w-full min-h-[44px] rounded-xl bg-studio-surface border border-studio-border pl-10 pr-3.5 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 transition-colors"
              />
            </div>

            <div
              role="group"
              aria-label="Bibliotheksfilter"
              className="flex flex-nowrap overflow-x-auto no-scrollbar sm:flex-wrap items-center gap-1 bg-studio-surface border border-studio-border rounded-xl p-1 max-w-full"
            >
              {filterButtons.map((btn) => {
                const active = activeFilter === btn.id;
                return (
                  <button
                    key={btn.id}
                    type="button"
                    onClick={() => onFilterChange(btn.id)}
                    className={`px-3 py-2 sm:px-3 sm:py-1.5 min-h-[36px] sm:min-h-0 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                      active
                        ? btn.warn
                          ? 'bg-amber-400/18 text-amber-300'
                          : 'bg-sky-400/15 text-sky-300'
                        : btn.warn
                          ? 'text-amber-300/80 hover:text-amber-200 hover:bg-amber-400/10'
                          : 'text-slate-400 hover:text-slate-100 hover:bg-studio-elevated'
                    }`}
                  >
                    {btn.label}{' '}
                    <span className="font-mono tabular-nums opacity-70 ml-0.5">{btn.count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4b. Grouped Review Batch Panel (only when Review filter is active) */}
          {activeFilter === 'review' && reviewTracks.length > 0 && (
            <ReviewBatchPanel
              reviewTracks={reviewTracks}
              backendConnected={backendConnected}
              backupConfirmed={Boolean(journal.backupConfirmedAt)}
              queueBusy={queueBusy}
              onRescanReview={onRescanReviewOnly}
              onBatchAssign={onBatchReviewAssign}
              onFilterByQuery={onSearchChange}
            />
          )}

          {/* 5. Track List (Clean Mobile Cards + High-Density Desktop Table) */}
          <section className="bg-studio-surface border border-studio-border rounded-2xl overflow-hidden">
            {filteredTracks.length === 0 ? (
              <div className="py-14 px-6 text-center space-y-3">
                <Disc3 className="h-7 w-7 text-slate-600 mx-auto" />
                <p className="text-sm text-slate-300">
                  Keine Tracks für den aktuellen Filter gefunden.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    onSearchChange('');
                    onFilterChange('all');
                  }}
                  className="px-4 py-2.5 min-h-[42px] rounded-xl bg-sky-400/15 text-sky-300 text-xs font-semibold hover:bg-sky-400/25"
                >
                  Filter zurücksetzen
                </button>
              </div>
            ) : (
              <>
                {/* Mobile Touch-First Track List */}
                <div className="md:hidden divide-y divide-studio-border">
                  {visibleTracks.map((track) => {
                    const plan = trackPlans.get(track.id);
                    if (!plan) return null;
                    const confidencePct = Math.round((track.acoustidConfidence ?? 0) * 100);
                    const shortCodec = formatShortCodec(track.codec, track.extension);
                    const isLossless = plan.codecQuality === 'lossless';

                    const classLabel = plan.isDuplicateToMove
                      ? 'Duplikat'
                      : plan.classification === 'dj_remix'
                        ? (formatSpeedReverbLabel(track) ?? 'DJ-Remix')
                        : plan.classification === 'review_no_release_match'
                          ? 'Review'
                          : plan.classification === 'review_low_confidence'
                            ? `Review (${confidencePct} %)`
                            : plan.albumQuality === 'lossless'
                              ? 'Lossless'
                              : plan.albumQuality === 'lossy_low'
                                ? 'Low-Quality'
                                : 'Lossy';
                    const classColor = plan.isDuplicateToMove
                      ? 'text-amber-300'
                      : plan.classification === 'dj_remix'
                        ? 'text-sky-300'
                        : plan.classification === 'review_low_confidence' ||
                            plan.classification === 'review_no_release_match'
                          ? 'text-amber-400'
                          : plan.albumQuality === 'lossy_low'
                            ? 'text-red-400'
                            : 'text-emerald-400';

                    return (
                      <button
                        key={track.id}
                        type="button"
                        onClick={() => onSelectTrack(track.id)}
                        aria-label={`Details für ${track.title} öffnen`}
                        className="w-full text-left px-4 py-3.5 flex items-center gap-3.5 hover:bg-studio-elevated/70 active:bg-studio-elevated transition-colors min-h-[72px]"
                      >
                        <div
                          className={`h-10 w-10 rounded-xl flex items-center justify-center font-mono text-[10px] font-semibold shrink-0 border ${
                            isLossless
                              ? 'bg-emerald-500/8 border-emerald-500/20 text-emerald-300'
                              : 'bg-studio-bg border-studio-border text-slate-400'
                          }`}
                        >
                          {shortCodec}
                        </div>

                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-sm text-slate-50 truncate">
                              {track.title}
                            </span>
                            <span className={`text-[11px] font-medium shrink-0 ${classColor}`}>
                              {classLabel}
                            </span>
                          </div>
                          <div className="text-xs text-slate-400 truncate">
                            {plan.resolvedAlbumArtist}
                            {track.album ? ` · ${track.album}` : ''}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500 truncate">
                            {plan.targetRelativePath}
                          </div>
                          {track.pendingReRunTagAndMove && (
                            <div className="text-[11px] text-emerald-400 font-medium">
                              Neu erkannt · bereit zum Schreiben
                            </div>
                          )}
                          {track.lookupError && (
                            <div className="text-[11px] text-amber-400 truncate">
                              {track.lookupError}
                            </div>
                          )}
                        </div>
                        <ChevronRight className="h-4 w-4 text-slate-600 shrink-0" />
                      </button>
                    );
                  })}
                </div>

                {/* Desktop High-Density Studio Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full min-w-[880px] table-fixed text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-studio-sidebar border-b border-studio-border text-slate-400">
                        <th className="w-[27%] py-3 pl-5 pr-3 font-medium">Track &amp; Album</th>
                        <th className="w-[16%] py-3 px-3 font-medium">Audioqualität</th>
                        <th className="w-[17%] py-3 px-3 font-medium">Medien &amp; Key</th>
                        <th className="w-[28%] py-3 px-3 font-medium">Einordnung &amp; Zielpfad</th>
                        <th className="w-[12%] py-3 pl-3 pr-5 font-medium text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-studio-border">
                      {visibleTracks.map((track) => {
                        const plan = trackPlans.get(track.id);
                        if (!plan) return null;
                        const shortCodec = formatShortCodec(track.codec, track.extension);
                        const isLossless = plan.codecQuality === 'lossless';
                        const keyLabel =
                          track.camelotKey && track.camelotKey !== '—'
                            ? track.camelotKey
                            : '—';

                        return (
                          <tr
                            key={track.id}
                            className="hover:bg-studio-elevated/60 transition-colors group"
                          >
                            <td className="py-3 pl-5 pr-3">
                              <button
                                type="button"
                                onClick={() => onSelectTrack(track.id)}
                                aria-label={`Details für ${track.title} öffnen`}
                                className="flex items-center gap-3 text-left w-full group/btn focus-visible:outline-2 focus-visible:outline-sky-400 rounded-lg"
                              >
                                <div
                                  className={`h-8 w-8 rounded-lg flex items-center justify-center font-mono text-[9px] font-semibold shrink-0 border ${
                                    isLossless
                                      ? 'bg-emerald-500/8 border-emerald-500/20 text-emerald-300'
                                      : 'bg-studio-bg border-studio-border text-slate-400'
                                  }`}
                                >
                                  {shortCodec}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium text-sm text-slate-100 group-hover/btn:text-sky-300 truncate">
                                    {track.title}
                                  </div>
                                  <div className="text-slate-400 truncate mt-0.5">
                                    {plan.resolvedAlbumArtist}
                                    {track.album ? ` · ${track.album}` : ' · Lose Datei'}
                                  </div>
                                </div>
                              </button>
                            </td>

                            <td className="py-3 px-3">
                              <div className="font-mono text-slate-200 truncate">
                                {formatCodecLabel(track.codec, track.extension)}
                              </div>
                              <div className="font-mono tabular-nums text-slate-500 truncate mt-0.5">
                                {track.bitDepth ? `${track.bitDepth}b/` : ''}
                                {((track.sampleRateHz || 44100) / 1000).toFixed(1)}k ·{' '}
                                {track.bitrateKbps || 0}k
                              </div>
                            </td>

                            <td className="py-3 px-3">
                              <div className="text-slate-300 truncate">
                                {plan.wavMediaSkipped
                                  ? 'WAV-Schutz aktiv'
                                  : `Cover ${!track.cover || track.cover.status === 'missing' ? 'fehlt' : 'OK'} · ${
                                      track.lyrics?.status === 'synced'
                                        ? 'Sync LRC'
                                        : track.lyrics?.status === 'plain'
                                          ? 'Lyrics'
                                          : track.lyrics?.status === 'instrumental'
                                            ? 'Instrumental'
                                            : 'Ohne Text'
                                    }`}
                              </div>
                              <div className="font-mono tabular-nums text-slate-500 truncate mt-0.5">
                                Key: {keyLabel}
                                {track.bpm ? ` · ${track.bpm} BPM` : ''}
                              </div>
                            </td>

                            <td className="py-3 px-3">
                              <div className="flex items-center gap-2">
                                <span
                                  className={
                                    plan.isDuplicateToMove
                                      ? 'text-amber-300'
                                      : plan.classification === 'dj_remix'
                                        ? 'text-sky-300'
                                        : plan.classification === 'review_low_confidence' ||
                                            plan.classification === 'review_no_release_match'
                                          ? 'text-amber-400'
                                          : plan.albumQuality === 'lossy_low'
                                            ? 'text-red-400'
                                            : 'text-emerald-400'
                                  }
                                >
                                  {plan.isDuplicateToMove
                                    ? 'Duplikat → _Duplikate'
                                    : plan.classification === 'dj_remix'
                                      ? (formatSpeedReverbLabel(track) ?? 'DJ-Remix')
                                      : plan.classification === 'review_no_release_match'
                                        ? 'Review (kein Match)'
                                        : plan.classification === 'review_low_confidence'
                                          ? `Review (${Math.round((track.acoustidConfidence ?? 0) * 100)} %)`
                                          : plan.albumQuality === 'lossless'
                                            ? 'Lossless-Album'
                                            : plan.albumQuality === 'lossy_low'
                                              ? 'Lossy Low'
                                              : 'Lossy-Album'}
                                </span>
                                {track.pendingReRunTagAndMove && (
                                  <span className="font-mono text-emerald-400">· Neu</span>
                                )}
                              </div>
                              <div
                                className="font-mono text-slate-500 truncate mt-0.5"
                                title={plan.targetRelativePath}
                              >
                                {plan.targetRelativePath}
                              </div>
                              {track.lookupError && (
                                <div className="text-amber-400 mt-0.5 truncate" title={track.lookupError}>
                                  {track.lookupError}
                                </div>
                              )}
                            </td>

                            <td className="py-3 pl-3 pr-5 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => onSelectTrack(track.id)}
                                aria-label={`Track ${track.title} inspizieren`}
                                className="inline-flex items-center gap-1 text-slate-400 hover:text-sky-300 transition-colors"
                              >
                                <span className="font-mono">
                                  {track.status === 'moved'
                                    ? 'Verschoben'
                                    : track.status === 'tagged'
                                      ? 'Getaggt'
                                      : track.status === 'skipped_artist_conflict'
                                        ? 'Übersprungen'
                                        : plan.hasOpenArtistConflict
                                          ? 'Konflikt'
                                          : mode1Completed
                                            ? 'Analysiert'
                                            : 'Offen'}
                                </span>
                                <ChevronRight className="h-3.5 w-3.5 text-slate-600" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {filteredTracks.length > visibleTracks.length && (
                  <div className="px-5 py-3.5 border-t border-studio-border bg-studio-sidebar/60 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <span className="font-mono text-slate-400 tabular-nums">
                      {visibleTracks.length} von {filteredTracks.length} Tracks
                    </span>
                    <button
                      type="button"
                      onClick={() => setVisibleCount((prev) => prev + 50)}
                      className="px-4 py-2 min-h-[38px] rounded-xl border border-studio-border bg-studio-surface text-sky-300 font-medium hover:border-sky-400 whitespace-nowrap"
                    >
                      Weitere 50 laden
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        </>
      )}

      {/* 6. Quiet Collapsible Secondary Sections (Companions, Leftovers, Journal) */}
      {(companions.length > 0 || leftovers.length > 0) && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {companions.length > 0 && (
            <section className="bg-studio-surface border border-studio-border rounded-2xl overflow-hidden">
              <button
                type="button"
                onClick={() => setCompanionsOpen((prev) => !prev)}
                aria-expanded={companionsOpen}
                className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-studio-elevated/50 transition-colors"
              >
                <div className="flex items-center gap-2.5 text-xs sm:text-sm font-medium text-slate-200">
                  <FolderOpen className="h-4 w-4 text-sky-400 shrink-0" />
                  <span>Begleitdateien</span>
                </div>
                <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-400">
                  <span>{companions.length}</span>
                  <ChevronDown
                    className={`h-4 w-4 transition-transform duration-150 ${
                      companionsOpen ? 'rotate-180' : ''
                    }`}
                  />
                </div>
              </button>
              {companionsOpen && (
                <div className="border-t border-studio-border divide-y divide-studio-border text-xs">
                  {companions.slice(0, visibleCompanionsCount).map((c) => (
                    <div key={c.id} className="px-5 py-3 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <div className="font-mono text-slate-200 truncate">{c.fileName}</div>
                        <div className="font-mono text-slate-500 truncate mt-0.5">
                          {c.targetPath ? `→ ${c.targetPath}` : 'Bleibt am Quellort'}
                        </div>
                      </div>
                      <div className="text-right shrink-0 font-mono tabular-nums text-slate-400">
                        <div>{formatBytes(c.sizeBytes || 0)}</div>
                        <div className={c.moved ? 'text-emerald-400' : 'text-slate-500'}>
                          {c.moved ? 'Verschoben' : 'Geplant'}
                        </div>
                      </div>
                    </div>
                  ))}
                  {companions.length > visibleCompanionsCount && (
                    <div className="px-5 py-3 bg-studio-sidebar/60 flex items-center justify-between gap-3">
                      <span className="font-mono text-slate-400">
                        {visibleCompanionsCount} von {companions.length}
                      </span>
                      <button
                        type="button"
                        onClick={() => setVisibleCompanionsCount((n) => n + 50)}
                        className="text-sky-300 font-medium hover:text-sky-200"
                      >
                        Weitere 50 anzeigen
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {leftovers.length > 0 && (
            <section className="bg-studio-surface border border-studio-border rounded-2xl overflow-hidden">
              <button
                type="button"
                onClick={() => setLeftoversOpen((prev) => !prev)}
                aria-expanded={leftoversOpen}
                className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-studio-elevated/50 transition-colors"
              >
                <div className="flex items-center gap-2.5 text-xs sm:text-sm font-medium text-slate-200">
                  <Film className="h-4 w-4 text-amber-400 shrink-0" />
                  <span>Unberührte Rest- &amp; Videodateien</span>
                </div>
                <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-400">
                  <span>{leftovers.length}</span>
                  <ChevronDown
                    className={`h-4 w-4 transition-transform duration-150 ${
                      leftoversOpen ? 'rotate-180' : ''
                    }`}
                  />
                </div>
              </button>
              {leftoversOpen && (
                <div className="border-t border-studio-border divide-y divide-studio-border text-xs">
                  {leftovers.slice(0, visibleLeftoversCount).map((item) => (
                    <div key={item.id} className="px-5 py-3 flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="font-mono text-slate-200 truncate">
                          {item.sourceRelativePath}
                        </div>
                        <div className="text-slate-500 mt-0.5">{item.reason}</div>
                      </div>
                      <div className="text-right shrink-0 font-mono tabular-nums text-slate-400">
                        <div>{formatBytes(item.sizeBytes || 0)}</div>
                        <div className="text-amber-400">
                          {item.kind === 'video'
                            ? 'Video'
                            : item.kind === 'review_left_in_place'
                              ? 'Review'
                              : 'Restdatei'}
                        </div>
                      </div>
                    </div>
                  ))}
                  {leftovers.length > visibleLeftoversCount && (
                    <div className="px-5 py-3 bg-studio-sidebar/60 flex items-center justify-between gap-3">
                      <span className="font-mono text-slate-400">
                        {visibleLeftoversCount} von {leftovers.length}
                      </span>
                      <button
                        type="button"
                        onClick={() => setVisibleLeftoversCount((n) => n + 50)}
                        className="text-sky-300 font-medium hover:text-sky-200"
                      >
                        Weitere 50 anzeigen
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* Quiet Rollback-Journal Strip */}
      <section className="bg-studio-surface border border-studio-border rounded-2xl px-4 sm:px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-400 min-w-0">
          <span className="font-medium text-slate-200">Rollback-Journal</span>
          <span className="text-slate-600" aria-hidden="true">
            ·
          </span>
          <span className="font-mono tabular-nums">
            {journalEntries.length} Einträge · {journalRemovedDirs.length} aufgeräumte Ordner
            {journal.backupConfirmedAt ? ' · Backup bestätigt' : ''}
          </span>
        </div>
        {canRollback && (
          <button
            type="button"
            onClick={onRollbackJournal}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-xl border border-studio-border bg-studio-bg text-slate-200 font-medium hover:border-red-400 hover:text-red-300 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Letzten Lauf zurückrollen</span>
          </button>
        )}
      </section>
    </div>
  );
}
