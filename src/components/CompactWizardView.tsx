import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  AudioWaveform,
  Check,
  CheckCircle2,
  Copy,
  Disc3,
  FolderInput,
  FolderOpen,
  FolderTree,
  LayoutDashboard,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { ChangeEvent, DragEvent, useMemo, useRef, useState } from 'react';
import { NextModeAction } from '../engine/classifierAndPlanner';
import { formatCodecLabel } from '../engine/codecAndSanitizer';
import {
  computeWizardProgress,
  getStepTransitionDirection,
  getWizardStepIndex,
  WIZARD_STEPS,
  WizardStepId,
} from '../engine/wizardState';
import {
  AnalysisReport,
  ArtistCluster,
  ArtistClusterStatus,
  AudioTrack,
  BackgroundQueueState,
  CompanionFile,
  DuplicateDecision,
  DuplicateGroup,
  EvaluatedTrackPlan,
  PipelineConfig,
  RollbackJournal,
} from '../types/tonarchiv';

interface CompactWizardViewProps {
  tracks: AudioTrack[];
  trackPlans: Map<string, EvaluatedTrackPlan>;
  companions: CompanionFile[];
  report: AnalysisReport;
  artistClusters: ArtistCluster[];
  duplicateGroups: DuplicateGroup[];
  config: PipelineConfig;
  mode1Completed: boolean;
  mode2Completed: boolean;
  mode3Completed: boolean;
  nextAction: NextModeAction;
  queue: BackgroundQueueState;
  journal: RollbackJournal;
  backendConnected: boolean;
  backendUrl: string;
  backendChecking: boolean;
  importingFiles: boolean;
  importProgressLabel: string;
  activeSourceLabel: string | null;
  tracksToTagCount: number;
  pendingReRunCount: number;
  onBackendUrlChange: (url: string) => void;
  onCheckBackend: () => void;
  onRescanBackend: () => void;
  onImportLocalFiles: (files: FileList) => void;
  onLoadDemoSample: () => void;
  onClearLoadedLibrary: () => void;
  onChangeConfig: (patch: Partial<PipelineConfig>) => void;
  onStartPrimaryAction: () => void;
  onPauseQueue: () => void;
  onResumeQueue: () => void;
  onRetryFailedLookups: (options?: { includeUnmatched?: boolean }) => void;
  onRetagWithAudioId: (options: { scope: 'review' | 'all' }) => void;
  onSetClusterDecision: (clusterId: string, status: ArtistClusterStatus) => void;
  onResolveAllFuzzy: () => void;
  onSetDuplicateDecision: (groupId: string, decision: DuplicateDecision) => void;
  onConfirmAllDuplicateRecommendations: () => void;
  onKeepAllDuplicates: () => void;
  onSelectTrack: (trackId: string) => void;
  onRollbackJournal: () => void;
  onCleanupEmptyDirs: () => void;
  onSwitchToAdvanced: () => void;
  onBackToSelector: () => void;
}

const EASE_STUDIO = [0.16, 1, 0.3, 1] as const;

const STAGE_VARIANTS = {
  enter: (direction: number) => ({
    x: direction > 0 ? 56 : -56,
    opacity: 0,
    scale: 0.985,
  }),
  center: {
    x: 0,
    opacity: 1,
    scale: 1,
    transition: {
      x: { type: 'spring' as const, stiffness: 340, damping: 30 },
      opacity: { duration: 0.22, ease: EASE_STUDIO },
      scale: { duration: 0.28, ease: EASE_STUDIO },
    },
  },
  exit: (direction: number) => ({
    x: direction > 0 ? -48 : 48,
    opacity: 0,
    scale: 0.985,
    transition: {
      x: { duration: 0.16, ease: EASE_STUDIO },
      opacity: { duration: 0.14, ease: EASE_STUDIO },
      scale: { duration: 0.16, ease: EASE_STUDIO },
    },
  }),
};

function formatEta(seconds: number): string {
  if (!seconds || seconds <= 0) return '0 s';
  if (seconds < 60) return `${seconds} s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return secs > 0 ? `${mins} Min. ${secs} s` : `${mins} Min.`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} Std. ${remMins} Min.` : `${hours} Std.`;
}

function getReviewTabDefault(
  openConflicts: number,
  duplicateGroups: number,
  reviewCount: number
): 'artists' | 'duplicates' | 'review' {
  if (openConflicts > 0) return 'artists';
  if (duplicateGroups > 0) return 'duplicates';
  if (reviewCount > 0) return 'review';
  return 'artists';
}

export function CompactWizardView({
  tracks,
  trackPlans,
  companions,
  report,
  artistClusters,
  duplicateGroups,
  config,
  mode1Completed,
  mode2Completed,
  mode3Completed,
  nextAction,
  queue,
  journal,
  backendConnected,
  backendUrl,
  backendChecking,
  importingFiles,
  importProgressLabel,
  activeSourceLabel,
  tracksToTagCount,
  pendingReRunCount,
  onBackendUrlChange,
  onCheckBackend,
  onRescanBackend,
  onImportLocalFiles,
  onLoadDemoSample,
  onClearLoadedLibrary,
  onChangeConfig,
  onStartPrimaryAction,
  onPauseQueue,
  onResumeQueue,
  onRetryFailedLookups,
  onRetagWithAudioId,
  onSetClusterDecision,
  onResolveAllFuzzy,
  onSetDuplicateDecision,
  onConfirmAllDuplicateRecommendations,
  onKeepAllDuplicates,
  onSelectTrack,
  onRollbackJournal,
  onCleanupEmptyDirs,
  onSwitchToAdvanced,
  onBackToSelector,
}: CompactWizardViewProps) {
  const [currentStep, setCurrentStep] = useState<WizardStepId>('source');
  const [direction, setDirection] = useState<1 | -1>(1);
  const [dragActive, setDragActive] = useState(false);
  const totalReviewCount = report.reviewLosslessCount + report.reviewLossyCount;

  const [reviewTab, setReviewTab] = useState<'artists' | 'duplicates' | 'review'>(() =>
    getReviewTabDefault(
      report.openArtistConflictCount,
      report.duplicateGroupCount,
      totalReviewCount
    )
  );
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const queueBusy = queue.status === 'running' || queue.status === 'paused';

  const progress = useMemo(
    () =>
      computeWizardProgress({
        currentStep,
        tracksCount: tracks.length,
        mode1Completed,
        mode2Completed,
        mode3Completed,
        openArtistConflicts: report.openArtistConflictCount,
        duplicateGroupCount: report.duplicateGroupCount,
        reviewCount: totalReviewCount,
        queueRunningOrPaused: queueBusy,
        backendConnected,
      }),
    [
      currentStep,
      tracks.length,
      mode1Completed,
      mode2Completed,
      mode3Completed,
      report.openArtistConflictCount,
      report.duplicateGroupCount,
      totalReviewCount,
      queueBusy,
      backendConnected,
    ]
  );

  const goToStep = (target: WizardStepId) => {
    if (target === currentStep) return;
    if (!progress.canNavigateTo[target] || queueBusy) return;
    setDirection(getStepTransitionDirection(currentStep, target));
    setCurrentStep(target);
    if (target === 'review') {
      setReviewTab(
        getReviewTabDefault(
          report.openArtistConflictCount,
          report.duplicateGroupCount,
          totalReviewCount
        )
      );
    }
  };

  const handleNext = () => {
    if (progress.nextStep && progress.canGoNext) {
      goToStep(progress.nextStep);
    }
  };

  const handlePrev = () => {
    if (progress.prevStep && progress.canGoPrev) {
      goToStep(progress.prevStep);
    }
  };

  const handleFolderChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      onImportLocalFiles(files);
    }
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onImportLocalFiles(e.dataTransfer.files);
    }
  };

  const activeStepMeta = WIZARD_STEPS[getWizardStepIndex(currentStep)];

  const openArtistClusters = useMemo(
    () => artistClusters.filter((c) => c.rule === 'fuzzy_suggestion'),
    [artistClusters]
  );

  const actionableDuplicates = useMemo(
    () => duplicateGroups.filter((g) => g.scope !== 'cross_album_notice'),
    [duplicateGroups]
  );

  const reviewTracks = useMemo(() => {
    return tracks.filter((t) => {
      const cls = trackPlans.get(t.id)?.classification;
      return cls === 'review_low_confidence' || cls === 'review_no_release_match';
    });
  }, [tracks, trackPlans]);

  const lookupFailedCount = useMemo(
    () => tracks.filter((t) => Boolean(t.lookupError)).length,
    [tracks]
  );

  const queuePercent =
    queue.totalCount > 0 ? Math.min(100, Math.round((queue.processedCount / queue.totalCount) * 100)) : 0;

  const targetFolders = useMemo(() => {
    let losslessDest = 0;
    let lossyDest = 0;
    let remixDest = 0;
    let duplicateDest = 0;
    let reviewDest = 0;

    for (const track of tracks) {
      const plan = trackPlans.get(track.id);
      if (!plan) continue;
      if (plan.isDuplicateToMove) {
        duplicateDest += 1;
      } else if (
        plan.classification === 'review_low_confidence' ||
        plan.classification === 'review_no_release_match'
      ) {
        reviewDest += 1;
      } else if (plan.classification === 'dj_remix') {
        remixDest += 1;
      } else if (plan.albumQuality === 'lossless') {
        losslessDest += 1;
      } else {
        lossyDest += 1;
      }
    }

    return [
      {
        name: 'Lossless/',
        detail: 'FLAC · ALAC · WAV · AIFF',
        count: losslessDest,
        accent: 'text-sky-300',
        bar: 'bg-sky-400',
      },
      {
        name: 'Lossy/',
        detail: 'MP3 · AAC · Opus · OGG',
        count: lossyDest,
        accent: 'text-indigo-300',
        bar: 'bg-indigo-400',
      },
      {
        name: 'DJ-Remixes/',
        detail: 'Geschützte Club- & Bootleg-Edits',
        count: remixDest,
        accent: 'text-emerald-300',
        bar: 'bg-emerald-400',
      },
      {
        name: '_Duplikate/',
        detail: 'Niedrigere Qualitäten (nie gelöscht)',
        count: duplicateDest,
        accent: 'text-amber-300',
        bar: 'bg-amber-400',
      },
      {
        name: '_Review/',
        detail: config.keepReviewTracksInPlace
          ? 'Bleiben am Ursprungsort'
          : 'Lossless & Lossy getrennt zur Prüfung',
        count: reviewDest,
        accent: 'text-slate-300',
        bar: 'bg-slate-400',
      },
    ];
  }, [config.keepReviewTracksInPlace, tracks, trackPlans]);

  const totalTargetCount = Math.max(1, tracks.length);

  return (
    <div className="relative min-h-screen w-full bg-[#0B0E14] text-slate-100 flex flex-col overflow-x-hidden">
      {/* Subtle Ambient Animated Background Layer (strictly transform & opacity) */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden="true">
        <motion.div
          animate={{
            x: (getWizardStepIndex(currentStep) - 2) * 44,
            opacity: queueBusy ? 0.14 : 0.08,
          }}
          transition={{ duration: 0.9, ease: EASE_STUDIO }}
          className="absolute -top-40 left-1/2 -translate-x-1/2 h-[540px] w-[760px] rounded-full bg-sky-400 blur-3xl"
        />
        <motion.div
          animate={{
            rotate: queueBusy ? 360 : 180,
          }}
          transition={{ duration: queueBusy ? 22 : 120, repeat: Infinity, ease: 'linear' }}
          className="absolute -bottom-72 -right-40 h-[620px] w-[620px] opacity-[0.06]"
        >
          <svg viewBox="0 0 600 600" className="h-full w-full" fill="none">
            <circle cx="300" cy="300" r="120" stroke="#38BDF8" strokeWidth="1" strokeDasharray="5 9" />
            <circle cx="300" cy="300" r="210" stroke="#94A3B8" strokeWidth="0.75" />
            <circle cx="300" cy="300" r="290" stroke="#38BDF8" strokeWidth="0.75" strokeDasharray="2 12" />
          </svg>
        </motion.div>
      </div>

      {/* Hidden local folder picker */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        // @ts-expect-error webkitdirectory is standard in Chromium/Safari/Firefox for folder ingestion
        webkitdirectory=""
        directory=""
        onChange={handleFolderChange}
        className="hidden"
        aria-label="Lokalen Musikordner auswählen"
      />

      {/* TOP WIZARD BAR */}
      <header className="relative z-20 sticky top-0 bg-[#0B0E14]/90 backdrop-blur-md border-b border-[#1F2737]">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-8 h-14 sm:h-16 flex items-center justify-between gap-4">
          {/* Left: Brand */}
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="h-8 w-8 rounded-lg bg-sky-400/15 border border-sky-400/30 flex items-center justify-center">
              <Disc3 className="h-4 w-4 text-sky-400" />
            </div>
            <span className="font-display text-base sm:text-lg font-bold tracking-tight text-slate-50 whitespace-nowrap">
              TonArchiv
            </span>
          </div>

          {/* Center: Kinetic 5-Step Navigation Rail (Desktop) */}
          <nav
            aria-label="Assistent-Schritte"
            className="hidden lg:flex items-center gap-1 bg-[#0F141D] border border-[#1F2737] rounded-xl p-1"
          >
            {WIZARD_STEPS.map((step) => {
              const state = progress.stepStates[step.id];
              const isCurrent = step.id === currentStep;
              const disabled = !progress.canNavigateTo[step.id] || queueBusy;
              return (
                <button
                  key={step.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => goToStep(step.id)}
                  aria-current={isCurrent ? 'step' : undefined}
                  className={`relative px-3.5 py-1.5 min-h-[36px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 flex items-center gap-2 focus-visible:outline-2 focus-visible:outline-sky-400 ${
                    disabled
                      ? 'text-slate-600 cursor-not-allowed'
                      : isCurrent
                        ? 'text-slate-50 cursor-pointer'
                        : 'text-slate-400 hover:text-slate-200 cursor-pointer'
                  }`}
                >
                  {isCurrent && (
                    <motion.span
                      layoutId="compact-wizard-step-active"
                      transition={{ type: 'spring', stiffness: 360, damping: 32 }}
                      className="absolute inset-0 rounded-lg bg-[#19202D] border border-sky-400/35"
                    />
                  )}
                  <span className="relative z-10 flex items-center gap-1.5">
                    {state === 'completed' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : state === 'attention' ? (
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                    ) : (
                      <span
                        className={`font-mono text-[11px] tabular-nums ${
                          isCurrent ? 'text-sky-400' : 'text-slate-500'
                        }`}
                      >
                        {step.numberLabel}
                      </span>
                    )}
                    <span>{step.shortLabel}</span>
                  </span>
                </button>
              );
            })}
          </nav>

          {/* Right: Switch to Advanced */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onSwitchToAdvanced}
              className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] rounded-xl bg-[#131822] border border-[#1F2737] text-xs font-medium text-slate-200 hover:bg-[#19202D] hover:border-slate-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              <LayoutDashboard className="h-3.5 w-3.5 text-sky-400 shrink-0" />
              <span>Advanced</span>
            </button>
          </div>
        </div>

        {/* Continuous animated hairline progress bar */}
        <div className="h-[2px] w-full bg-[#131822] overflow-hidden">
          <motion.div
            className="h-full bg-gradient-to-r from-sky-400 via-sky-300 to-emerald-400 origin-left"
            initial={false}
            animate={{
              scaleX: (getWizardStepIndex(currentStep) + 1) / WIZARD_STEPS.length,
            }}
            transition={{ type: 'spring', stiffness: 220, damping: 30 }}
          />
        </div>
      </header>

      {/* Mobile Compact Step Strip */}
      <div className="lg:hidden relative z-10 border-b border-[#1F2737] bg-[#0F141D]/80 px-4 py-2.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-xs tabular-nums text-sky-400 font-semibold">
            {activeStepMeta.numberLabel} / 05
          </span>
          <span className="text-xs font-medium text-slate-200 truncate">
            {activeStepMeta.shortLabel}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {WIZARD_STEPS.map((s) => {
            const st = progress.stepStates[s.id];
            return (
              <span
                key={s.id}
                className={`h-1.5 rounded-full transition-all duration-300 ${
                  s.id === currentStep
                    ? 'w-6 bg-sky-400'
                    : st === 'completed'
                      ? 'w-2 bg-emerald-400'
                      : st === 'attention'
                        ? 'w-2 bg-amber-400'
                        : 'w-2 bg-slate-700'
                }`}
              />
            );
          })}
        </div>
      </div>

      {/* FULL-SCREEN ANIMATED WIZARD STAGE */}
      <main className="relative z-10 flex-1 flex flex-col justify-center w-full max-w-[1240px] mx-auto px-4 sm:px-8 py-6 sm:py-10">
        <AnimatePresence mode="wait" custom={direction}>
          <motion.section
            key={currentStep}
            custom={direction}
            variants={STAGE_VARIANTS}
            initial="enter"
            animate="center"
            exit="exit"
            aria-label={activeStepMeta.title}
            className="w-full"
          >
            {/* Shared Stage Header */}
            <div className="mb-7 sm:mb-9 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <div className="max-w-2xl">
                <p className="text-xs sm:text-sm font-medium text-sky-400 mb-2">
                  Schritt {activeStepMeta.numberLabel} von 05 · {activeStepMeta.shortLabel}
                </p>
                <h1 className="font-display text-2xl sm:text-4xl font-bold tracking-tight text-slate-50 leading-tight">
                  {activeStepMeta.title}
                </h1>
                <p className="mt-2.5 text-sm sm:text-base text-slate-400 leading-relaxed">
                  {activeStepMeta.subtitle}
                </p>
              </div>

              {tracks.length > 0 && (
                <div className="text-xs text-slate-400 font-mono tabular-nums flex items-center gap-2 shrink-0">
                  <span className="text-slate-200 font-semibold">{tracks.length} Tracks</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate max-w-[200px]" title={activeSourceLabel || '/music'}>
                    {activeSourceLabel || '/music'}
                  </span>
                </div>
              )}
            </div>

            {/* ================================================================= */}
            {/* STEP 1: ORDNER EINBINDEN                                          */}
            {/* ================================================================= */}
            {currentStep === 'source' && (
              <div className="space-y-6">
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 sm:gap-6 items-stretch">
                  {/* Left: Interactive Local Folder Dropzone + Animated Acoustic Vinyl */}
                  <motion.div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragActive(true);
                    }}
                    onDragLeave={() => setDragActive(false)}
                    onDrop={handleDrop}
                    animate={{
                      scale: dragActive ? 1.01 : 1,
                    }}
                    transition={{ type: 'spring', stiffness: 320, damping: 24 }}
                    className={`lg:col-span-7 rounded-2xl border p-6 sm:p-8 flex flex-col justify-between transition-colors ${
                      dragActive
                        ? 'bg-sky-400/10 border-sky-400'
                        : 'bg-[#131822] border-[#1F2737] hover:border-slate-600'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row items-start sm:items-center gap-6">
                      {/* Animated Turntable / Disc Visual */}
                      <div className="relative h-28 w-28 sm:h-32 sm:w-32 shrink-0 flex items-center justify-center">
                        <motion.div
                          animate={{
                            rotate: importingFiles || dragActive ? 360 : tracks.length > 0 ? 360 : 0,
                          }}
                          transition={{
                            duration: importingFiles ? 2.4 : dragActive ? 4 : 24,
                            repeat: importingFiles || dragActive || tracks.length > 0 ? Infinity : 0,
                            ease: 'linear',
                          }}
                          className="h-full w-full rounded-full bg-[#0B0E14] border border-sky-400/35 flex items-center justify-center"
                        >
                          <svg viewBox="0 0 120 120" className="h-24 w-24" fill="none" aria-hidden="true">
                            <circle cx="60" cy="60" r="52" stroke="#1F2737" strokeWidth="1.5" />
                            <circle cx="60" cy="60" r="42" stroke="#38BDF8" strokeOpacity="0.35" strokeWidth="1" strokeDasharray="8 6" />
                            <circle cx="60" cy="60" r="30" stroke="#475569" strokeWidth="1" />
                            <circle cx="60" cy="60" r="14" fill="#131822" stroke="#38BDF8" strokeWidth="1.5" />
                            <circle cx="60" cy="60" r="3.5" fill="#38BDF8" />
                          </svg>
                        </motion.div>
                      </div>

                      <div className="space-y-2.5 flex-1">
                        <h2 className="font-display text-xl font-bold text-slate-50">
                          Lokalen Musikordner öffnen
                        </h2>
                        <p className="text-sm text-slate-400 leading-relaxed">
                          Wähle deinen lokalen Ordner mit FLAC, ALAC, WAV, MP3 oder M4A aus — oder ziehe Audiodateien direkt hier hinein. Dateien werden im Browser rein lesend geprüft.
                        </p>
                      </div>
                    </div>

                    <div className="mt-7 pt-5 border-t border-[#1F2737] flex flex-wrap items-center gap-3">
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        disabled={importingFiles}
                        onClick={() => folderInputRef.current?.click()}
                        className="inline-flex items-center justify-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-sm hover:bg-sky-300 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
                      >
                        <FolderInput className="h-4 w-4 shrink-0" />
                        <span>
                          {importingFiles
                            ? `Lese ein … (${importProgressLabel})`
                            : tracks.length > 0 && !backendConnected
                              ? 'Anderen Ordner wählen'
                              : 'Ordner auswählen'}
                        </span>
                      </motion.button>

                      {!backendConnected && (
                        <button
                          type="button"
                          disabled={importingFiles}
                          onClick={onLoadDemoSample}
                          className="inline-flex items-center justify-center gap-2 px-4 py-3 min-h-[46px] rounded-xl bg-[#19202D] border border-[#283449] text-slate-200 font-medium text-sm hover:bg-[#222B3C] transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-sky-400"
                        >
                          <Sparkles className="h-4 w-4 text-sky-400 shrink-0" />
                          <span>Beispiel-Ordner testen (6 Tracks)</span>
                        </button>
                      )}
                    </div>
                  </motion.div>

                  {/* Right: Docker FastAPI Backend Connection */}
                  <div className="lg:col-span-5 rounded-2xl bg-[#131822] border border-[#1F2737] p-6 sm:p-8 flex flex-col justify-between">
                    <div className="space-y-4">
                      <div className="flex items-center gap-3">
                        <div
                          className={`h-10 w-10 rounded-xl flex items-center justify-center border ${
                            backendConnected
                              ? 'bg-emerald-400/15 border-emerald-400/30 text-emerald-300'
                              : 'bg-[#19202D] border-[#263044] text-slate-300'
                          }`}
                        >
                          <Server className="h-5 w-5" />
                        </div>
                        <div>
                          <h2 className="font-display text-lg font-bold text-slate-50">
                            Docker-Backend (Port 7070)
                          </h2>
                          <p className="text-xs text-slate-400">
                            {backendConnected
                              ? 'Verbunden · Lese- & Schreibzugriff aktiv'
                              : 'Für echtes Taggen, Musik-ID & Verschieben'}
                          </p>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <label
                          htmlFor="compact-backend-url"
                          className="block text-xs font-medium text-slate-400"
                        >
                          Backend-URL (leer lassen bei gleichem Host)
                        </label>
                        <input
                          id="compact-backend-url"
                          type="text"
                          value={backendUrl}
                          onChange={(e) => onBackendUrlChange(e.target.value)}
                          placeholder="z. B. http://192.168.178.10:7070"
                          className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-[#0B0E14] border border-[#1F2737] text-sm font-mono text-slate-100 placeholder:text-slate-600 focus:border-sky-400 focus:outline-none"
                        />
                      </div>
                    </div>

                    <div className="mt-6 pt-5 border-t border-[#1F2737] flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        disabled={backendChecking}
                        onClick={onCheckBackend}
                        className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl bg-[#19202D] border border-[#2A364B] text-slate-100 font-medium text-sm hover:bg-[#222C3D] transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-sky-400"
                      >
                        <RefreshCw className={`h-4 w-4 ${backendChecking ? 'animate-spin' : ''}`} />
                        <span>{backendConnected ? 'Status prüfen' : 'Verbinden'}</span>
                      </button>

                      {backendConnected && (
                        <button
                          type="button"
                          onClick={onRescanBackend}
                          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl bg-[#0B0E14] border border-[#1F2737] text-slate-300 font-medium text-sm hover:text-slate-100 hover:border-slate-600 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-sky-400"
                        >
                          <FolderOpen className="h-4 w-4" />
                          <span>Neu scannen</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Live Loaded Confirmation Strip */}
                <AnimatePresence>
                  {tracks.length > 0 && (
                    <motion.div
                      initial={{ opacity: 0, y: 14, scale: 0.985 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -10 }}
                      transition={{ duration: 0.35, ease: EASE_STUDIO }}
                      className="rounded-2xl bg-emerald-400/[0.08] border border-emerald-400/30 px-5 sm:px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <div className="h-10 w-10 rounded-xl bg-emerald-400/20 flex items-center justify-center shrink-0">
                          <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-slate-100 truncate">
                            {activeSourceLabel || '/music'} bereit
                          </p>
                          <p className="text-xs text-slate-300 font-mono tabular-nums mt-0.5">
                            {tracks.length} Audiodateien · {companions.length} Begleitdateien ·{' '}
                            {report.losslessCount} Lossless ·{' '}
                            {report.lossyHighCount + report.lossyLowCount} Lossy
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        {!backendConnected && (
                          <button
                            type="button"
                            onClick={onClearLoadedLibrary}
                            className="px-3.5 py-2 min-h-[40px] rounded-xl text-xs font-medium text-slate-300 hover:text-slate-100 hover:bg-[#19202D] transition-colors cursor-pointer whitespace-nowrap"
                          >
                            Entfernen
                          </button>
                        )}
                        <span className="text-xs font-medium text-emerald-300 whitespace-nowrap">
                          Unten auf „Weiter“ klicken →
                        </span>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            )}

            {/* ================================================================= */}
            {/* STEP 2: ANALYSE & ERKENNUNG (MODUS 1)                             */}
            {/* ================================================================= */}
            {currentStep === 'analyze' && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                {/* Left: Kinetic Progress Ring & Control Center */}
                <div className="lg:col-span-7 rounded-2xl bg-[#131822] border border-[#1F2737] p-6 sm:p-8 flex flex-col justify-between">
                  <div className="flex flex-col sm:flex-row items-center gap-7">
                    {/* Circular Progress Ring */}
                    <div className="relative h-36 w-36 shrink-0 flex items-center justify-center">
                      <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90" aria-hidden="true">
                        <circle
                          cx="60"
                          cy="60"
                          r="50"
                          fill="none"
                          stroke="#1F2737"
                          strokeWidth="8"
                        />
                        <motion.circle
                          cx="60"
                          cy="60"
                          r="50"
                          fill="none"
                          stroke={mode1Completed ? '#34D399' : '#38BDF8'}
                          strokeWidth="8"
                          strokeLinecap="round"
                          strokeDasharray={314.16}
                          animate={{
                            strokeDashoffset:
                              314.16 *
                              (1 -
                                (queueBusy
                                  ? queuePercent / 100
                                  : mode1Completed
                                    ? 1
                                    : 0.14)),
                          }}
                          transition={{ duration: 0.5, ease: EASE_STUDIO }}
                        />
                      </svg>
                      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                        <span className="font-mono text-2xl font-bold tabular-nums text-slate-50">
                          {queueBusy ? `${queuePercent}%` : mode1Completed ? '100%' : 'Bereit'}
                        </span>
                        <span className="text-[11px] text-slate-400 mt-0.5">
                          {queueBusy ? 'Scan aktiv' : mode1Completed ? 'Analysiert' : 'Modus 1'}
                        </span>
                      </div>
                    </div>

                    <div className="flex-1 text-center sm:text-left space-y-2.5 min-w-0">
                      <h2 className="font-display text-xl sm:text-2xl font-bold text-slate-50">
                        {queueBusy
                          ? 'Analyse läuft im Hintergrund …'
                          : mode1Completed
                            ? 'Read-Only Analyse abgeschlossen'
                            : 'Bereit für den Read-Only Scan'}
                      </h2>
                      <p className="text-sm text-slate-400 leading-relaxed">
                        {queueBusy
                          ? queue.currentTrackLabel || 'Prüfe Audio-Streams und Metadaten …'
                          : mode1Completed
                            ? 'Alle Zielpfade, Codecs, Künstler-Varianten und Duplikate wurden ohne Dateiänderung berechnet.'
                            : 'Liest echte Audio-Streams, trennt ALAC von AAC und ruft MusicBrainz-, Cover- und Lyrics-Vorschläge ab. Es wird noch nichts verändert.'}
                      </p>

                      {queueBusy && (
                        <div className="pt-2 flex flex-wrap items-center justify-center sm:justify-start gap-x-4 gap-y-1 text-xs font-mono tabular-nums text-slate-300">
                          <span>
                            {queue.processedCount} / {queue.totalCount} Tracks
                          </span>
                          <span>ETA: {formatEta(queue.etaSeconds)}</span>
                          <span>Cache-Treffer: {queue.cacheHitCount}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Animated Frequency Visualizer Strip during active scan */}
                  <div
                    className="my-6 h-10 rounded-xl bg-[#0B0E14] border border-[#1F2737] px-4 flex items-end justify-center gap-1.5 overflow-hidden"
                    aria-hidden="true"
                  >
                    {[28, 64, 42, 85, 58, 94, 46, 76, 62, 88, 52, 70, 38, 82, 48, 66].map((h, idx) => (
                      <motion.span
                        key={idx}
                        className={`w-1.5 rounded-t-full origin-bottom ${
                          mode1Completed ? 'bg-emerald-400/75' : 'bg-sky-400/80'
                        }`}
                        style={{ height: `${h}%` }}
                        animate={
                          queueBusy
                            ? { scaleY: [0.25, 1, 0.4, 0.9, 0.25] }
                            : { scaleY: mode1Completed ? 0.45 : 0.2 }
                        }
                        transition={{
                          duration: 0.95 + (idx % 5) * 0.14,
                          repeat: queueBusy ? Infinity : 0,
                          ease: 'easeInOut',
                        }}
                      />
                    ))}
                  </div>

                  {/* Action Controls */}
                  <div className="flex flex-wrap items-center gap-3">
                    {!queueBusy && nextAction.mode === 'analyze' && (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        onClick={onStartPrimaryAction}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-sm hover:bg-sky-300 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
                      >
                        <Play className="h-4 w-4" />
                        <span>Modus 1: Analyse starten</span>
                      </motion.button>
                    )}

                    {queueBusy && (
                      <button
                        type="button"
                        onClick={queue.status === 'paused' ? onResumeQueue : onPauseQueue}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-[#19202D] border border-sky-400/40 text-sky-300 font-semibold text-sm hover:bg-[#222B3C] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        {queue.status === 'paused' ? (
                          <>
                            <Play className="h-4 w-4" />
                            <span>Fortsetzen</span>
                          </>
                        ) : (
                          <>
                            <Pause className="h-4 w-4" />
                            <span>Pausieren</span>
                          </>
                        )}
                      </button>
                    )}

                    {!queueBusy && lookupFailedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => onRetryFailedLookups({ includeUnmatched: false })}
                        className="inline-flex items-center gap-2 px-4 py-3 min-h-[46px] rounded-xl bg-[#19202D] border border-amber-400/35 text-amber-300 font-medium text-sm hover:bg-[#222B3C] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <RefreshCw className="h-4 w-4" />
                        <span>{lookupFailedCount} fehlgeschlagene nachprüfen</span>
                      </button>
                    )}

                    {!queueBusy && mode1Completed && (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        onClick={handleNext}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-emerald-400 text-slate-950 font-semibold text-sm hover:bg-emerald-300 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <span>Ergebnisse prüfen</span>
                        <ArrowRight className="h-4 w-4" />
                      </motion.button>
                    )}
                  </div>
                </div>

                {/* Right: Options & Live Breakdown */}
                <div className="lg:col-span-5 flex flex-col gap-5">
                  <div className="rounded-2xl bg-[#131822] border border-[#1F2737] p-6 space-y-4">
                    <h3 className="font-display text-base font-semibold text-slate-100">
                      Erkennungs-Optionen
                    </h3>

                    <label className="flex items-center justify-between gap-4 cursor-pointer min-h-[40px]">
                      <div>
                        <div className="text-sm font-medium text-slate-200">Cover-Art abrufen</div>
                        <div className="text-xs text-slate-400">Cover Art Archive · min. 1000×1000</div>
                      </div>
                      <input
                        type="checkbox"
                        checked={config.embedCover}
                        onChange={(e) => onChangeConfig({ embedCover: e.target.checked })}
                        className="h-5 w-5 accent-sky-400 rounded cursor-pointer"
                      />
                    </label>

                    <div className="border-t border-[#1F2737]" />

                    <label className="flex items-center justify-between gap-4 cursor-pointer min-h-[40px]">
                      <div>
                        <div className="text-sm font-medium text-slate-200">Synced Lyrics (.lrc)</div>
                        <div className="text-xs text-slate-400">LRCLIB · Eingebettet &amp; als Sidecar</div>
                      </div>
                      <input
                        type="checkbox"
                        checked={config.fetchLyrics}
                        onChange={(e) => onChangeConfig({ fetchLyrics: e.target.checked })}
                        className="h-5 w-5 accent-sky-400 rounded cursor-pointer"
                      />
                    </label>

                    <div className="border-t border-[#1F2737]" />

                    <label className="flex items-center justify-between gap-4 cursor-pointer min-h-[40px]">
                      <div>
                        <div className="text-sm font-medium text-slate-200">
                          Review-Tracks am Ursprungsort
                        </div>
                        <div className="text-xs text-slate-400">
                          Unklare Dateien nicht in _Review/ verschieben
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={config.keepReviewTracksInPlace}
                        onChange={(e) =>
                          onChangeConfig({ keepReviewTracksInPlace: e.target.checked })
                        }
                        className="h-5 w-5 accent-sky-400 rounded cursor-pointer"
                      />
                    </label>
                  </div>

                  {/* Live 2x2 Breakdown */}
                  <div className="grid grid-cols-2 gap-3 flex-1">
                    {[
                      { label: 'Lossless', value: report.losslessCount, color: 'text-sky-300' },
                      {
                        label: 'Lossy',
                        value: report.lossyHighCount + report.lossyLowCount,
                        color: 'text-indigo-300',
                      },
                      { label: 'DJ-Remixe', value: report.djRemixCount, color: 'text-emerald-300' },
                      { label: 'In Review', value: totalReviewCount, color: 'text-amber-300' },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="rounded-xl bg-[#131822] border border-[#1F2737] p-4 flex flex-col justify-between"
                      >
                        <span className="text-xs text-slate-400">{stat.label}</span>
                        <span className={`font-mono text-2xl font-bold tabular-nums mt-1 ${stat.color}`}>
                          {stat.value}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ================================================================= */}
            {/* STEP 3: KONFLIKTE, DUPLIKATE & REVIEW PRÜFEN                      */}
            {/* ================================================================= */}
            {currentStep === 'review' && (
              <div className="space-y-5">
                {/* Segmented Triage Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div
                    role="tablist"
                    aria-label="Prüf-Bereiche"
                    className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#0F141D] border border-[#1F2737]"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={reviewTab === 'artists'}
                      onClick={() => setReviewTab('artists')}
                      className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs sm:text-sm font-medium transition-colors cursor-pointer whitespace-nowrap flex items-center gap-2 ${
                        reviewTab === 'artists'
                          ? 'bg-[#19202D] text-slate-50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Users className="h-4 w-4 text-sky-400" />
                      <span>Künstler-Check</span>
                      <span className="font-mono text-xs tabular-nums text-amber-400">
                        {report.openArtistConflictCount}
                      </span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={reviewTab === 'duplicates'}
                      onClick={() => setReviewTab('duplicates')}
                      className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs sm:text-sm font-medium transition-colors cursor-pointer whitespace-nowrap flex items-center gap-2 ${
                        reviewTab === 'duplicates'
                          ? 'bg-[#19202D] text-slate-50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Copy className="h-4 w-4 text-sky-400" />
                      <span>Duplikate</span>
                      <span className="font-mono text-xs tabular-nums text-slate-300">
                        {actionableDuplicates.length}
                      </span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={reviewTab === 'review'}
                      onClick={() => setReviewTab('review')}
                      className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs sm:text-sm font-medium transition-colors cursor-pointer whitespace-nowrap flex items-center gap-2 ${
                        reviewTab === 'review'
                          ? 'bg-[#19202D] text-slate-50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <AlertTriangle className="h-4 w-4 text-amber-400" />
                      <span>Review</span>
                      <span className="font-mono text-xs tabular-nums text-slate-300">
                        {reviewTracks.length}
                      </span>
                    </button>
                  </div>

                  {/* Quick Batch Action for Active Tab */}
                  <div className="flex flex-wrap items-center gap-2">
                    {reviewTab === 'artists' && report.openArtistConflictCount > 0 && (
                      <button
                        type="button"
                        onClick={onResolveAllFuzzy}
                        className="px-4 py-2 min-h-[40px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-xs sm:text-sm hover:bg-sky-300 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Alle Künstlervorschläge bestätigen
                      </button>
                    )}

                    {reviewTab === 'duplicates' && actionableDuplicates.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={onConfirmAllDuplicateRecommendations}
                          className="px-4 py-2 min-h-[40px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-xs sm:text-sm hover:bg-sky-300 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          Empfehlungen übernehmen
                        </button>
                        <button
                          type="button"
                          onClick={onKeepAllDuplicates}
                          className="px-3.5 py-2 min-h-[40px] rounded-xl bg-[#19202D] border border-[#283449] text-slate-200 font-medium text-xs sm:text-sm hover:bg-[#222C3D] transition-colors cursor-pointer whitespace-nowrap"
                        >
                          Alle behalten
                        </button>
                      </>
                    )}

                    {reviewTab === 'review' && backendConnected && reviewTracks.length > 0 && (
                      <button
                        type="button"
                        disabled={queueBusy}
                        onClick={() => onRetagWithAudioId({ scope: 'review' })}
                        className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-xs sm:text-sm hover:bg-sky-300 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
                      >
                        <AudioWaveform className="h-4 w-4" />
                        <span>Review per Musik-ID prüfen</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Tab Content Panel */}
                <div className="rounded-2xl bg-[#131822] border border-[#1F2737] p-5 sm:p-6 min-h-[300px]">
                  <AnimatePresence mode="wait">
                    {reviewTab === 'artists' && (
                      <motion.div
                        key="tab-artists"
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                        transition={{ duration: 0.2 }}
                        className="space-y-3"
                      >
                        {openArtistClusters.length === 0 ? (
                          <div className="py-12 text-center space-y-2.5">
                            <CheckCircle2 className="h-10 w-10 text-emerald-400 mx-auto" />
                            <h3 className="font-display text-lg font-semibold text-slate-100">
                              Keine offenen Künstler-Konflikte
                            </h3>
                            <p className="text-sm text-slate-400 max-w-md mx-auto">
                              Alle Künstlernamen sind eindeutig zugeordnet. Modus 2 &amp; 3 können ohne Blocker laufen.
                            </p>
                          </div>
                        ) : (
                          openArtistClusters.map((cluster) => (
                            <div
                              key={cluster.id}
                              className="rounded-xl bg-[#0B0E14] border border-[#1F2737] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                            >
                              <div className="space-y-1 min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-display text-base font-semibold text-slate-100">
                                    {cluster.canonicalName}
                                  </span>
                                  <span className="text-xs text-slate-400 font-mono tabular-nums">
                                    · {Math.round(cluster.similarityScore * 100)} % Ähnlichkeit
                                  </span>
                                  {cluster.status === 'user_confirmed' && (
                                    <span className="text-xs text-emerald-400 font-medium">
                                      · Zusammengeführt
                                    </span>
                                  )}
                                  {cluster.status === 'split_kept' && (
                                    <span className="text-xs text-slate-400 font-medium">
                                      · Getrennt gelassen
                                    </span>
                                  )}
                                </div>
                                <p className="text-xs text-slate-400 truncate">
                                  Varianten: {cluster.variants.join(' · ')}
                                </p>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => onSetClusterDecision(cluster.id, 'user_confirmed')}
                                  className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                                    cluster.status === 'user_confirmed'
                                      ? 'bg-emerald-400 text-slate-950'
                                      : 'bg-[#19202D] text-slate-200 hover:bg-sky-400 hover:text-slate-950'
                                  }`}
                                >
                                  Zusammenführen
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onSetClusterDecision(cluster.id, 'split_kept')}
                                  className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                                    cluster.status === 'split_kept'
                                      ? 'bg-slate-600 text-white'
                                      : 'bg-[#131822] border border-[#1F2737] text-slate-300 hover:text-slate-100'
                                  }`}
                                >
                                  Trennen
                                </button>
                              </div>
                            </div>
                          ))
                        )}
                      </motion.div>
                    )}

                    {reviewTab === 'duplicates' && (
                      <motion.div
                        key="tab-duplicates"
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                        transition={{ duration: 0.2 }}
                        className="space-y-3"
                      >
                        {actionableDuplicates.length === 0 ? (
                          <div className="py-12 text-center space-y-2.5">
                            <CheckCircle2 className="h-10 w-10 text-emerald-400 mx-auto" />
                            <h3 className="font-display text-lg font-semibold text-slate-100">
                              Keine Duplikate im selben Album
                            </h3>
                            <p className="text-sm text-slate-400 max-w-md mx-auto">
                              Jeder Track kommt pro Album genau einmal vor.
                            </p>
                          </div>
                        ) : (
                          actionableDuplicates.map((group) => {
                            const groupTracks = group.trackIds
                              .map((id) => tracks.find((t) => t.id === id))
                              .filter((t): t is AudioTrack => Boolean(t));
                            const winner = groupTracks.find((t) => t.id === group.selectedOriginalId);
                            return (
                              <div
                                key={group.id}
                                className="rounded-xl bg-[#0B0E14] border border-[#1F2737] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                              >
                                <div className="space-y-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="font-display text-base font-semibold text-slate-100 truncate">
                                      {group.title}
                                    </span>
                                    <span className="text-xs text-slate-400">
                                      · {groupTracks.length} Dateien
                                    </span>
                                    <span
                                      className={`text-xs font-medium ${
                                        group.decision === 'confirmed'
                                          ? 'text-emerald-400'
                                          : group.decision === 'keep_both'
                                            ? 'text-sky-400'
                                            : 'text-amber-400'
                                      }`}
                                    >
                                      ·{' '}
                                      {group.decision === 'confirmed'
                                        ? 'Duplikat → _Duplikate/'
                                        : group.decision === 'keep_both'
                                          ? 'Alle behalten'
                                          : 'Offen'}
                                    </span>
                                  </div>
                                  {winner && (
                                    <p className="text-xs text-slate-400 font-mono truncate">
                                      Original: {winner.fileName} ({formatCodecLabel(winner.codec, winner.extension)})
                                    </p>
                                  )}
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => onSetDuplicateDecision(group.id, 'confirmed')}
                                    className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                                      group.decision === 'confirmed'
                                        ? 'bg-emerald-400 text-slate-950'
                                        : 'bg-[#19202D] text-slate-200 hover:bg-sky-400 hover:text-slate-950'
                                    }`}
                                  >
                                    Verschieben
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => onSetDuplicateDecision(group.id, 'keep_both')}
                                    className={`px-3.5 py-2 min-h-[38px] rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                                      group.decision === 'keep_both'
                                        ? 'bg-sky-400/20 text-sky-300 border border-sky-400/40'
                                        : 'bg-[#131822] border border-[#1F2737] text-slate-300 hover:text-slate-100'
                                    }`}
                                  >
                                    Behalten
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </motion.div>
                    )}

                    {reviewTab === 'review' && (
                      <motion.div
                        key="tab-review"
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                        transition={{ duration: 0.2 }}
                        className="space-y-3"
                      >
                        {reviewTracks.length === 0 ? (
                          <div className="py-12 text-center space-y-2.5">
                            <CheckCircle2 className="h-10 w-10 text-emerald-400 mx-auto" />
                            <h3 className="font-display text-lg font-semibold text-slate-100">
                              Keine unsicheren Review-Tracks
                            </h3>
                            <p className="text-sm text-slate-400 max-w-md mx-auto">
                              Alle Tracks wurden sicher einem Album oder DJ-Remix zugeordnet.
                            </p>
                          </div>
                        ) : (
                          reviewTracks.slice(0, 8).map((track) => {
                            const plan = trackPlans.get(track.id);
                            return (
                              <button
                                key={track.id}
                                type="button"
                                onClick={() => onSelectTrack(track.id)}
                                className="w-full text-left rounded-xl bg-[#0B0E14] border border-[#1F2737] hover:border-sky-400/45 p-4 flex items-center justify-between gap-4 transition-colors cursor-pointer"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-sm text-slate-100 truncate">
                                    {track.artist || 'Unbekannt'} — {track.title || track.fileName}
                                  </div>
                                  <div className="text-xs text-slate-400 mt-0.5 truncate">
                                    {plan?.classification === 'review_low_confidence'
                                      ? 'Niedrige Erkennungssicherheit — bitte prüfen'
                                      : 'Kein eindeutiges Album gefunden — manuell zuordnen'}
                                  </div>
                                </div>
                                <span className="text-xs font-medium text-sky-400 whitespace-nowrap shrink-0">
                                  Details öffnen →
                                </span>
                              </button>
                            );
                          })
                        )}
                        {reviewTracks.length > 8 && (
                          <p className="text-xs text-slate-400 pt-1">
                            + {reviewTracks.length - 8} weitere Review-Tracks (alle einsehbar in der Advanced-Ansicht).
                          </p>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            )}

            {/* ================================================================= */}
            {/* STEP 4: TAGGEN, COVER & MUSIK-ID (MODUS 2)                        */}
            {/* ================================================================= */}
            {currentStep === 'tag' && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                {/* Main Tagging Action Stage */}
                <div className="lg:col-span-7 rounded-2xl bg-[#131822] border border-[#1F2737] p-6 sm:p-8 flex flex-col justify-between space-y-6">
                  <div className="space-y-4">
                    <div className="flex items-center gap-3.5">
                      <div className="h-12 w-12 rounded-xl bg-sky-400/15 border border-sky-400/30 flex items-center justify-center text-sky-300 shrink-0">
                        <ShieldCheck className="h-6 w-6" />
                      </div>
                      <div>
                        <h2 className="font-display text-xl sm:text-2xl font-bold text-slate-50">
                          {mode2Completed
                            ? 'Modus 2 erfolgreich geschrieben'
                            : 'Verifizierte Tags & Cover schreiben'}
                        </h2>
                        <p className="text-xs sm:text-sm text-slate-400">
                          {backendConnected
                            ? 'Schreibt sicher via Mutagen mit Pflicht-Backup-Bestätigung.'
                            : 'Browser-Vorschau ist Read-Only — echtes Schreiben läuft über den Docker-Container.'}
                        </p>
                      </div>
                    </div>

                    {/* Clear Metric Strip */}
                    <div className="grid grid-cols-3 gap-3 pt-2">
                      <div className="rounded-xl bg-[#0B0E14] border border-[#1F2737] p-4">
                        <div className="text-xs text-slate-400">Bereit</div>
                        <div className="font-mono text-2xl font-bold tabular-nums text-sky-300 mt-1">
                          {tracksToTagCount}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#0B0E14] border border-[#1F2737] p-4">
                        <div className="text-xs text-slate-400">Übersprungen</div>
                        <div className="font-mono text-2xl font-bold tabular-nums text-amber-300 mt-1">
                          {report.skippedInMode2ArtistConflictCount}
                        </div>
                      </div>
                      <div className="rounded-xl bg-[#0B0E14] border border-[#1F2737] p-4">
                        <div className="text-xs text-slate-400">Backup-Status</div>
                        <div
                          className={`text-sm font-semibold mt-2 ${
                            journal.backupConfirmedAt ? 'text-emerald-400' : 'text-slate-300'
                          }`}
                        >
                          {journal.backupConfirmedAt ? 'Bestätigt' : 'Vor Start'}
                        </div>
                      </div>
                    </div>

                    {queueBusy && (
                      <div className="rounded-xl bg-[#0B0E14] border border-sky-400/35 p-4 space-y-2.5">
                        <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                          <span className="text-sky-300 truncate pr-3">
                            {queue.currentTrackLabel || 'Schreibe Metadaten …'}
                          </span>
                          <span className="text-slate-200 shrink-0">
                            {queue.processedCount} / {queue.totalCount} ({queuePercent}%)
                          </span>
                        </div>
                        <div className="h-2 rounded-full bg-[#19202D] overflow-hidden">
                          <motion.div
                            className="h-full bg-sky-400 rounded-full"
                            animate={{ width: `${queuePercent}%` }}
                            transition={{ duration: 0.35 }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono tabular-nums">
                          <span>ETA: {formatEta(queue.etaSeconds)}</span>
                          <button
                            type="button"
                            onClick={queue.status === 'paused' ? onResumeQueue : onPauseQueue}
                            className="text-sky-400 hover:text-sky-300 font-sans font-medium cursor-pointer"
                          >
                            {queue.status === 'paused' ? 'Fortsetzen' : 'Pausieren'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 pt-2">
                    {backendConnected && !mode1Completed && !queueBusy && (
                      <button
                        type="button"
                        onClick={() => goToStep('analyze')}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-[#19202D] border border-sky-400/40 text-sky-300 font-semibold text-sm hover:bg-[#222B3C] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <ArrowLeft className="h-4 w-4" />
                        <span>Zuerst Schritt 2: Analyse starten</span>
                      </button>
                    )}

                    {backendConnected && (nextAction.mode === 'tag' || nextAction.mode === 'rerun') && (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        disabled={!nextAction.enabled}
                        onClick={onStartPrimaryAction}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-sm hover:bg-sky-300 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                      >
                        <Play className="h-4 w-4" />
                        <span>{nextAction.label}</span>
                      </motion.button>
                    )}

                    {!backendConnected && (
                      <button
                        type="button"
                        onClick={handleNext}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-sky-400 text-slate-950 font-semibold text-sm hover:bg-sky-300 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <span>Zielordner-Vorschau ansehen</span>
                        <ArrowRight className="h-4 w-4" />
                      </button>
                    )}

                    {mode2Completed && (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        onClick={handleNext}
                        className="inline-flex items-center gap-2 px-5 py-3 min-h-[46px] rounded-xl bg-emerald-400 text-slate-950 font-semibold text-sm hover:bg-emerald-300 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <span>Weiter zum Sortieren</span>
                        <ArrowRight className="h-4 w-4" />
                      </motion.button>
                    )}
                  </div>
                </div>

                {/* Right: Optional Audio-Fingerprint Musik-ID */}
                <div className="lg:col-span-5 rounded-2xl bg-[#131822] border border-[#1F2737] p-6 sm:p-8 flex flex-col justify-between space-y-5">
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <div className="h-10 w-10 rounded-xl bg-[#19202D] border border-[#263044] flex items-center justify-center text-sky-300">
                        <AudioWaveform className="h-5 w-5" />
                      </div>
                      <div>
                        <h3 className="font-display text-lg font-bold text-slate-50">
                          Musik-ID Nach-Taggen
                        </h3>
                        <p className="text-xs text-slate-400">
                          ShazamIO + AcoustID Audio-Erkennung
                        </p>
                      </div>
                    </div>
                    <p className="text-sm text-slate-400 leading-relaxed">
                      Hört kurz in die echte Audiospur hinein — ideal für falsch getaggte Tracks oder leere Dateinamen. Läuft sicher im Hintergrund und speichert automatisch alle 10 Tracks.
                    </p>
                  </div>

                  <div className="space-y-2.5 pt-2">
                    <button
                      type="button"
                      disabled={!backendConnected || queueBusy || reviewTracks.length === 0}
                      onClick={() => onRetagWithAudioId({ scope: 'review' })}
                      className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-[#19202D] border border-[#2A364B] text-slate-100 text-sm font-medium hover:bg-[#222C3D] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-between gap-2"
                    >
                      <span>_Review mit Musik-ID prüfen</span>
                      <span className="font-mono text-xs tabular-nums text-sky-400">
                        {reviewTracks.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={!backendConnected || queueBusy || tracks.length === 0}
                      onClick={() => onRetagWithAudioId({ scope: 'all' })}
                      className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0E14] border border-[#1F2737] text-slate-300 text-sm font-medium hover:text-slate-100 hover:border-slate-600 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-between gap-2"
                    >
                      <span>Alle Tracks per Musik-ID prüfen</span>
                      <span className="font-mono text-xs tabular-nums text-slate-400">
                        {tracks.length}
                      </span>
                    </button>
                    {!backendConnected && (
                      <p className="text-xs text-slate-500 pt-1">
                        Musik-ID ist aktiv, sobald dein TonArchiv Docker-Container verbunden ist.
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* ================================================================= */}
            {/* STEP 5: SORTIEREN & ABSCHLUSS (MODUS 3)                           */}
            {/* ================================================================= */}
            {currentStep === 'sort' && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                {/* Left: Animated Target Folder Tree Breakdown */}
                <div className="lg:col-span-7 rounded-2xl bg-[#131822] border border-[#1F2737] p-6 sm:p-8 space-y-5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="h-10 w-10 rounded-xl bg-sky-400/15 border border-sky-400/30 flex items-center justify-center text-sky-300">
                        <FolderTree className="h-5 w-5" />
                      </div>
                      <div>
                        <h2 className="font-display text-xl font-bold text-slate-50">
                          Ziel-Ordnerstruktur
                        </h2>
                        <p className="text-xs text-slate-400">
                          Atomare Verschiebung mit SMB-Schutz &amp; Rollback-Journal
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-3.5 pt-1">
                    {targetFolders.map((folder, index) => {
                      const pct = Math.round((folder.count / totalTargetCount) * 100);
                      return (
                        <motion.div
                          key={folder.name}
                          initial={{ opacity: 0, x: -16 }}
                          animate={{ opacity: 1, x: 0 }}
                          transition={{
                            duration: 0.35,
                            delay: index * 0.06,
                            ease: EASE_STUDIO,
                          }}
                          className="rounded-xl bg-[#0B0E14] border border-[#1F2737] px-4 py-3.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <span className={`font-mono text-sm font-semibold ${folder.accent}`}>
                                {folder.name}
                              </span>
                              <span className="text-xs text-slate-500 ml-2 hidden sm:inline">
                                {folder.detail}
                              </span>
                            </div>
                            <span className="font-mono text-sm font-bold tabular-nums text-slate-100 shrink-0">
                              {folder.count}
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-[#19202D] overflow-hidden">
                            <motion.div
                              initial={{ scaleX: 0 }}
                              animate={{ scaleX: Math.max(folder.count > 0 ? 0.04 : 0, pct / 100) }}
                              transition={{
                                duration: 0.65,
                                delay: 0.12 + index * 0.07,
                                ease: EASE_STUDIO,
                              }}
                              className={`h-full rounded-full origin-left ${folder.bar}`}
                            />
                          </div>
                        </motion.div>
                      );
                    })}
                  </div>
                </div>

                {/* Right: Execute Mode 3 / Finale Summary */}
                <div className="lg:col-span-5 rounded-2xl bg-[#131822] border border-[#1F2737] p-6 sm:p-8 flex flex-col justify-between space-y-6">
                  <div className="space-y-4">
                    <motion.div
                      initial={{ scale: 0.88, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      transition={{ type: 'spring', stiffness: 260, damping: 20 }}
                      className={`h-14 w-14 rounded-2xl flex items-center justify-center border ${
                        mode3Completed
                          ? 'bg-emerald-400/20 border-emerald-400/40 text-emerald-300'
                          : 'bg-sky-400/15 border-sky-400/30 text-sky-300'
                      }`}
                    >
                      {mode3Completed ? (
                        <CheckCircle2 className="h-7 w-7" />
                      ) : (
                        <Disc3 className="h-7 w-7" />
                      )}
                    </motion.div>

                    <h2 className="font-display text-2xl font-bold text-slate-50">
                      {mode3Completed
                        ? 'Dein Archiv ist sortiert!'
                        : backendConnected
                          ? 'Bereit zum atomaren Einsortieren'
                          : 'Vorschau komplett geprüft'}
                    </h2>

                    <p className="text-sm text-slate-400 leading-relaxed">
                      {mode3Completed
                        ? 'Alle Tracks, Cover und Lyrics wurden sauber einsortiert. Du kannst jederzeit einen Rollback ausführen oder im Advanced-Dashboard feinjustieren.'
                        : backendConnected
                          ? report.openArtistConflictCount > 0
                            ? `Es sind noch ${report.openArtistConflictCount} Künstler-Konflikt(e) offen. Löse diese in Schritt 3, um Modus 3 freizuschalten.`
                            : 'Jede Datei wird erst nach vollständigem Kopieren & Prüfen verschoben — mit vollständigem Rollback-Journal.'
                          : 'Im Browser-Modus wurden alle Zielpfade sicher berechnet. Verbinde den Docker-Container auf Port 7070, um das echte Einsortieren auszuführen.'}
                    </p>

                    {pendingReRunCount > 0 && (
                      <p className="text-xs text-emerald-400 font-medium">
                        {pendingReRunCount} manuell korrigierte(r) Track(s) bereit für den Re-Run.
                      </p>
                    )}
                  </div>

                  <div className="space-y-3 pt-2">
                    {backendConnected && !mode2Completed && !queueBusy && (
                      <button
                        type="button"
                        onClick={() => goToStep(mode1Completed ? 'tag' : 'analyze')}
                        className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-[#19202D] border border-sky-400/40 text-sky-300 font-semibold text-sm hover:bg-[#222B3C] transition-colors cursor-pointer flex items-center justify-center gap-2 whitespace-nowrap"
                      >
                        <ArrowLeft className="h-4 w-4" />
                        <span>
                          {mode1Completed
                            ? 'Zuerst Schritt 4: Tags schreiben'
                            : 'Zuerst Schritt 2: Analyse starten'}
                        </span>
                      </button>
                    )}

                    {backendConnected &&
                      (nextAction.mode === 'move' || nextAction.mode === 'rerun') && (
                        <motion.button
                          type="button"
                          whileTap={{ scale: 0.98 }}
                          disabled={!nextAction.enabled}
                          onClick={onStartPrimaryAction}
                          className="w-full min-h-[48px] px-5 py-3 rounded-xl bg-sky-400 text-slate-950 font-semibold text-sm hover:bg-sky-300 transition-colors cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2 whitespace-nowrap"
                        >
                          <Play className="h-4 w-4" />
                          <span>{nextAction.label}</span>
                        </motion.button>
                      )}

                    <motion.button
                      type="button"
                      whileTap={{ scale: 0.98 }}
                      onClick={onSwitchToAdvanced}
                      className={`w-full min-h-[48px] px-5 py-3 rounded-xl font-semibold text-sm transition-colors cursor-pointer flex items-center justify-center gap-2 whitespace-nowrap ${
                        mode3Completed || !backendConnected
                          ? 'bg-emerald-400 text-slate-950 hover:bg-emerald-300'
                          : 'bg-[#19202D] border border-[#2B374D] text-slate-100 hover:bg-[#222C3D]'
                      }`}
                    >
                      <LayoutDashboard className="h-4 w-4" />
                      <span>Im Advanced-Dashboard öffnen</span>
                    </motion.button>

                    {backendConnected && (
                      <div className="grid grid-cols-2 gap-2.5 pt-1">
                        <button
                          type="button"
                          onClick={onCleanupEmptyDirs}
                          className="min-h-[42px] px-3 py-2 rounded-xl bg-[#0B0E14] border border-[#1F2737] text-xs font-medium text-slate-300 hover:text-slate-100 hover:border-slate-600 transition-colors cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Leere Ordner</span>
                        </button>
                        <button
                          type="button"
                          disabled={journal.entries.length === 0}
                          onClick={onRollbackJournal}
                          className="min-h-[42px] px-3 py-2 rounded-xl bg-[#0B0E14] border border-[#1F2737] text-xs font-medium text-slate-300 hover:text-amber-300 hover:border-amber-400/40 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 whitespace-nowrap"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          <span>Rollback</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </motion.section>
        </AnimatePresence>
      </main>

      {/* BOTTOM WIZARD ACTION DOCK */}
      <footer className="relative z-20 sticky bottom-0 bg-[#0B0E14]/92 backdrop-blur-md border-t border-[#1F2737]">
        <div className="max-w-[1240px] mx-auto px-4 sm:px-8 h-16 sm:h-20 flex items-center justify-between gap-4">
          {/* Left: Back or View Selector */}
          {progress.prevStep ? (
            <button
              type="button"
              disabled={!progress.canGoPrev}
              onClick={handlePrev}
              className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl bg-[#131822] border border-[#1F2737] text-sm font-medium text-slate-200 hover:bg-[#19202D] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span>Zurück</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onBackToSelector}
              className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl bg-[#131822] border border-[#1F2737] text-sm font-medium text-slate-300 hover:text-slate-100 hover:bg-[#19202D] transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-sky-400"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span className="hidden sm:inline">Ansicht wählen</span>
              <span className="sm:hidden">Start</span>
            </button>
          )}

          {/* Center: Helpful Context / Blocked Hint */}
          <div className="hidden md:flex flex-col items-center text-center min-w-0 px-2">
            {progress.nextBlockedReason ? (
              <span className="text-xs text-amber-300 truncate max-w-md">
                {progress.nextBlockedReason}
              </span>
            ) : (
              <span className="text-xs text-slate-400 font-mono tabular-nums">
                Schritt {getWizardStepIndex(currentStep) + 1} von {WIZARD_STEPS.length} ·{' '}
                {progress.completionPercent} % abgeschlossen
              </span>
            )}
          </div>

          {/* Right: Primary Next Button */}
          {progress.nextStep ? (
            <motion.button
              type="button"
              whileTap={progress.canGoNext ? { scale: 0.98 } : undefined}
              disabled={!progress.canGoNext}
              onClick={handleNext}
              title={progress.nextBlockedReason ?? undefined}
              className={`inline-flex items-center gap-2 px-5 sm:px-6 py-2.5 min-h-[44px] rounded-xl text-sm font-semibold transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
                progress.canGoNext
                  ? 'bg-sky-400 text-slate-950 hover:bg-sky-300 cursor-pointer'
                  : 'bg-[#131822] border border-[#1F2737] text-slate-500 cursor-not-allowed'
              }`}
            >
              <span>Weiter</span>
              <ArrowRight className="h-4 w-4 shrink-0" />
            </motion.button>
          ) : (
            <motion.button
              type="button"
              whileTap={{ scale: 0.98 }}
              onClick={onSwitchToAdvanced}
              className="inline-flex items-center gap-2 px-5 sm:px-6 py-2.5 min-h-[44px] rounded-xl bg-emerald-400 text-slate-950 font-semibold text-sm hover:bg-emerald-300 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
            >
              <span>Zum Dashboard</span>
              <ArrowRight className="h-4 w-4 shrink-0" />
            </motion.button>
          )}
        </div>
      </footer>
    </div>
  );
}
