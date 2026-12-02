import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArtistDedupeView } from './components/ArtistDedupeView';
import {
  AlbumBundlerModal,
  BundleAlbumPayload,
  CatalogLookupResult,
} from './components/AlbumBundlerModal';
import { BackupConfirmModal } from './components/BackupConfirmModal';
import { ChangelogModal } from './components/ChangelogModal';
import { analyzeAlbumBundleOpportunities } from './engine/albumBundler';
import { CompactWizardView } from './components/CompactWizardView';
import { DockerExportView } from './components/DockerExportView';
import { DuplicatesView } from './components/DuplicatesView';
import { LibraryFilterId, LibraryView } from './components/LibraryView';
import { PipelineAndCacheView } from './components/PipelineAndCacheView';
import { RulesAndFoldersView } from './components/RulesAndFoldersView';
import { NavSectionId, Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { TrackInspectorDrawer } from './components/TrackInspectorDrawer';
import { ViewSelectorScreen } from './components/ViewSelectorScreen';
import {
  fetchBackendHealth,
  fetchBackendInboxStatus,
  fetchBackendQueue,
  fetchBackendState,
  fetchBackendTrackDetail,
  normalizeBackendInbox,
  postBackendAction,
} from './engine/apiClient';
import {
  loadSeenChangelogVersion,
  markChangelogVersionSeen,
  shouldShowChangelogPopup,
} from './engine/changelog';
import { ArtistResolutionOverrides } from './engine/artistDedupe';
import {
  computeNextModeAction,
  DuplicateOverrides,
  evaluateLibraryPlan,
} from './engine/classifierAndPlanner';
import {
  clearBrowserLookupCache,
  runLiveLookupForTrack,
  scanLocalFileList,
} from './engine/localFolderScanner';
import { EtaTracker } from './engine/eta';
import {
  AppViewMode,
  createDemoLibrarySample,
  loadSavedViewMode,
  resolveInitialViewMode,
  saveViewModePreference,
} from './engine/wizardState';
import {
  applyThemeToDocument,
  loadThemePreference,
  saveThemePreference,
  ThemePreference,
} from './engine/theme';
import {
  ArtistClusterStatus,
  AudioTrack,
  BackgroundQueueState,
  CompanionFile,
  DEFAULT_CONFIG,
  DuplicateDecision,
  InboxStatus,
  LeftoverFile,
  ManualAssignment,
  PipelineConfig,
  RollbackJournal,
  SourceProvider,
  SqliteCacheState,
} from './types/lydra';

const INITIAL_QUEUE: BackgroundQueueState = {
  activeMode: null,
  status: 'idle',
  processedCount: 0,
  totalCount: 0,
  errorCount: 0,
  cacheHitCount: 0,
  etaSeconds: 0,
  currentTrackLabel: '',
  checkpointIndex: 0,
  errors: [],
};

const INITIAL_JOURNAL: RollbackJournal = {
  runId: null,
  mode: 'idle',
  state: 'idle',
  backupConfirmedAt: null,
  lastFsyncIso: null,
  entries: [],
  removedEmptyDirs: [],
};

const INITIAL_CACHE: SqliteCacheState = {
  dbPath: '/config/cache.db',
  fingerprintEntries: 0,
  mbReleaseEntries: 0,
  coverEntries: 0,
  lyricsEntries: 0,
  lastCheckpointIso: null,
  interruptedAnalyzeCheckpoint: null,
};

export default function App() {
  const [viewMode, setViewMode] = useState<AppViewMode>(() =>
    typeof window !== 'undefined'
      ? resolveInitialViewMode(window.location.search, loadSavedViewMode())
      : 'selector'
  );

  useEffect(() => {
    if (viewMode === 'compact' || viewMode === 'advanced') {
      saveViewModePreference(viewMode);
    }
  }, [viewMode]);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() =>
    loadThemePreference()
  );

  useEffect(() => {
    applyThemeToDocument(themePreference);
    saveThemePreference(themePreference);
  }, [themePreference]);

  const [activeSection, setActiveSection] = useState<NavSectionId>('library');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [config, setConfig] = useState<PipelineConfig>(DEFAULT_CONFIG);
  const [tracks, setTracks] = useState<AudioTrack[]>([]);
  const [companions, setCompanions] = useState<CompanionFile[]>([]);
  const [leftovers, setLeftovers] = useState<LeftoverFile[]>([]);

  // Production source state
  const [backendUrl, setBackendUrl] = useState('');
  const [backendConnected, setBackendConnected] = useState(false);
  const [backendChecking, setBackendChecking] = useState(false);
  const [musicDirExists, setMusicDirExists] = useState<boolean | null>(null);
  const [inboxStatus, setInboxStatus] = useState<InboxStatus | null>(null);
  const [inboxBusy, setInboxBusy] = useState(false);
  const [importingFiles, setImportingFiles] = useState(false);
  const [importProgressLabel, setImportProgressLabel] = useState('');
  const [activeSourceLabel, setActiveSourceLabel] = useState<string | null>(null);

  const [artistOverrides, setArtistOverrides] = useState<ArtistResolutionOverrides>(() => {
    if (typeof window === 'undefined') return { decisions: {}, renamedCanonical: {} };
    try {
      const raw =
        window.localStorage.getItem('lydra:artistOverrides') ??
        window.localStorage.getItem('tonarchiv:artistOverrides');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            decisions: parsed.decisions && typeof parsed.decisions === 'object' ? parsed.decisions : {},
            renamedCanonical:
              parsed.renamedCanonical && typeof parsed.renamedCanonical === 'object'
                ? parsed.renamedCanonical
                : {},
          };
        }
      }
    } catch {
      // ignore storage errors
    }
    return { decisions: {}, renamedCanonical: {} };
  });
  const [duplicateOverrides, setDuplicateOverrides] = useState<DuplicateOverrides>(() => {
    if (typeof window === 'undefined') return { decisions: {}, selectedOriginals: {} };
    try {
      const raw =
        window.localStorage.getItem('lydra:duplicateOverrides') ??
        window.localStorage.getItem('tonarchiv:duplicateOverrides');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            decisions: parsed.decisions && typeof parsed.decisions === 'object' ? parsed.decisions : {},
            selectedOriginals:
              parsed.selectedOriginals && typeof parsed.selectedOriginals === 'object'
                ? parsed.selectedOriginals
                : {},
          };
        }
      }
    } catch {
      // ignore storage errors
    }
    return { decisions: {}, selectedOriginals: {} };
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('lydra:artistOverrides', JSON.stringify(artistOverrides));
    } catch {
      // ignore quota errors
    }
  }, [artistOverrides]);

  useEffect(() => {
    try {
      window.localStorage.setItem('lydra:duplicateOverrides', JSON.stringify(duplicateOverrides));
    } catch {
      // ignore quota errors
    }
  }, [duplicateOverrides]);

  // 3 sequential modes state
  const [mode1Completed, setMode1Completed] = useState(false);
  const [mode2Completed, setMode2Completed] = useState(false);
  const [mode3Completed, setMode3Completed] = useState(false);

  const [queue, setQueue] = useState<BackgroundQueueState>(INITIAL_QUEUE);
  const [journal, setJournal] = useState<RollbackJournal>(INITIAL_JOURNAL);
  const [cache, setCache] = useState<SqliteCacheState>(INITIAL_CACHE);

  // UI filters & modals
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<LibraryFilterId>('all');
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [backupModalOpen, setBackupModalOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState<boolean>(() =>
    shouldShowChangelogPopup(loadSeenChangelogVersion())
  );
  const [albumBundlerOpen, setAlbumBundlerOpen] = useState(false);
  const [pendingModeAfterBackup, setPendingModeAfterBackup] = useState<'tag' | 'rerun' | null>(
    null
  );
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const handleCloseChangelog = useCallback(() => {
    markChangelogVersionSeen();
    setChangelogOpen(false);
  }, []);

  const pauseRef = useRef(false);
  const abortRunRef = useRef(false);
  const coverObjectUrlsRef = useRef<string[]>([]);
  const lastInboxImportedCountRef = useRef<number>(0);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 4500);
  }, []);

  const revokeCoverUrls = useCallback(() => {
    coverObjectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    coverObjectUrlsRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      abortRunRef.current = true;
      revokeCoverUrls();
    };
  }, [revokeCoverUrls]);

  // Connect to real FastAPI Single-Container backend if available (with in-flight mutex)
  const inFlightStateSyncRef = useRef(false);
  const pendingStateSyncRef = useRef(false);
  const configHydratedRef = useRef(false);
  const trackCountRef = useRef(0);
  trackCountRef.current = tracks.length;

  const checkAndLoadBackend = useCallback(
    async (targetUrl: string, silent = false) => {
      if (inFlightStateSyncRef.current) {
        pendingStateSyncRef.current = true;
        return;
      }
      inFlightStateSyncRef.current = true;
      setBackendChecking(true);
      try {
        const health = await fetchBackendHealth(targetUrl);
        if (!health) {
          setBackendConnected(false);
          setMusicDirExists(null);
          setInboxStatus(null);
          if (!silent) {
            showToast(
              'Kein Lydra FastAPI-Backend erreichbar. Nutze den lokalen Ordner-Scan oder starte den Docker-Container.'
            );
          }
          return;
        }

        setBackendConnected(true);
        setMusicDirExists(health.music_dir_exists ?? null);
        if (health.inbox) {
          setInboxStatus(health.inbox);
          lastInboxImportedCountRef.current = health.inbox.totalImportedCount;
        }
        if (targetUrl.trim() && typeof window !== 'undefined') {
          try {
            window.localStorage.setItem('lydra:backendUrl', targetUrl.trim());
          } catch {
            // Ignore storage quota errors
          }
        }
        const shouldHydrateConfig = !configHydratedRef.current;
        setConfig((prev) => ({
          ...prev,
          ...(shouldHydrateConfig ? (health.config ?? {}) : {}),
          containerMusicDir: health.music_dir || prev.containerMusicDir,
          essentiaAvailable: health.essentia_available,
          acoustidKeyConfigured: health.acoustid_configured,
          discogsTokenConfigured: health.discogs_configured,
          shazamioAvailable: health.shazamio_available ?? prev.shazamioAvailable,
          ...(shouldHydrateConfig
            ? {
                enableShazamFallback: health.shazamio_enabled,
                wavEmbedMedia: health.wav_embed_media,
              }
            : {}),
        }));

        const state = await fetchBackendState(targetUrl);
        if (state) {
          revokeCoverUrls();
          if (shouldHydrateConfig && state.config) {
            setConfig((prev) => ({ ...prev, ...state.config }));
          }
          configHydratedRef.current = true;
          setTracks(state.tracks ?? []);
          setCompanions(state.companions ?? []);
          setLeftovers(state.leftovers ?? []);
          setJournal(state.journal ?? INITIAL_JOURNAL);
          setCache(state.cache ?? INITIAL_CACHE);
          if (state.queue) {
            setQueue(state.queue);
          }
          if (state.inbox) {
            setInboxStatus(state.inbox);
            lastInboxImportedCountRef.current = state.inbox.totalImportedCount;
          }
          const qDone = state.queue?.status === 'completed';
          const qMode = state.queue?.activeMode;
          setMode1Completed(
            Boolean(state.mode1Completed) ||
              Boolean(state.mode2Completed) ||
              Boolean(state.mode3Completed) ||
              (qDone && (qMode === 'analyze' || qMode === 'tag' || qMode === 'move'))
          );
          setMode2Completed(
            Boolean(state.mode2Completed) ||
              Boolean(state.mode3Completed) ||
              (qDone && (qMode === 'tag' || qMode === 'move'))
          );
          setMode3Completed(Boolean(state.mode3Completed) || (qDone && qMode === 'move'));
          setActiveSourceLabel(health.music_dir || '/music');
        } else if (shouldHydrateConfig) {
          configHydratedRef.current = true;
        }

        if (!silent) {
          showToast(`Mit Lydra FastAPI-Backend (${health.music_dir}) verbunden.`);
        }
      } finally {
        inFlightStateSyncRef.current = false;
        setBackendChecking(false);
        if (pendingStateSyncRef.current) {
          pendingStateSyncRef.current = false;
          void checkAndLoadBackend(targetUrl, true);
        }
      }
    },
    [revokeCoverUrls, showToast]
  );

  // Live background sync for "New Musik" auto-import drop-folder
  useEffect(() => {
    if (!backendConnected) return;
    let cancelled = false;
    const pollMs = Math.max(8000, (inboxStatus?.pollIntervalSec ?? 10) * 1000);
    const timer = window.setInterval(() => {
      void (async () => {
        const next = await fetchBackendInboxStatus(backendUrl);
        if (!next || cancelled) return;
        setInboxStatus(next);
        if (next.totalImportedCount > lastInboxImportedCountRef.current) {
          const diff = next.totalImportedCount - lastInboxImportedCountRef.current;
          lastInboxImportedCountRef.current = next.totalImportedCount;
          showToast(
            `${diff} ${diff === 1 ? 'neuer Track' : 'neue Tracks'} aus ${next.folderName}/ automatisch einsortiert.`
          );
          void checkAndLoadBackend(backendUrl, true);
        }
      })();
    }, pollMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [backendConnected, backendUrl, inboxStatus?.pollIntervalSec, checkAndLoadBackend, showToast]);

  const handleToggleInbox = useCallback(
    async (enabled: boolean) => {
      if (!backendConnected) return;
      const res = await postBackendAction<InboxStatus>(backendUrl, '/api/inbox/toggle', {
        enabled,
      });
      if (res.ok) {
        const norm = normalizeBackendInbox(res.data);
        if (norm) setInboxStatus(norm);
        setConfig((prev) => ({ ...prev, newMusicAutoImport: enabled }));
        showToast(
          enabled
            ? `Auto-Import für ${norm?.folderName ?? 'New Musik'}/ aktiviert.`
            : `Auto-Import für ${norm?.folderName ?? 'New Musik'}/ pausiert.`
        );
      } else {
        showToast(`Konnte Auto-Import nicht umschalten: ${res.error}`);
      }
    },
    [backendConnected, backendUrl, showToast]
  );

  const handleTriggerInboxProcess = useCallback(async () => {
    if (!backendConnected || inboxBusy) return;
    setInboxBusy(true);
    try {
      const res = await postBackendAction<{
        processed?: number;
        settling?: number;
        skipped?: boolean;
        reason?: string;
        inbox?: InboxStatus;
      }>(backendUrl, '/api/inbox/process', { forceSettle: true, config });
      if (!res.ok) {
        showToast(`Prüfung fehlgeschlagen: ${res.error}`);
        return;
      }
      const norm = normalizeBackendInbox(res.data.inbox);
      if (norm) {
        setInboxStatus(norm);
        lastInboxImportedCountRef.current = norm.totalImportedCount;
      }
      const processed = Number(res.data.processed) || 0;
      if (res.data.skipped) {
        showToast(res.data.reason || 'Import läuft bereits.');
      } else if (processed > 0) {
        showToast(
          `${processed} ${processed === 1 ? 'neuer Track' : 'neue Tracks'} aus ${norm?.folderName ?? 'New Musik'}/ erkannt, getaggt & einsortiert.`
        );
        void checkAndLoadBackend(backendUrl, true);
      } else {
        showToast(`Keine neuen Dateien in ${norm?.folderName ?? 'New Musik'}/ gefunden.`);
      }
    } finally {
      setInboxBusy(false);
    }
  }, [backendConnected, backendUrl, config, inboxBusy, checkAndLoadBackend, showToast]);

  useEffect(() => {
    const savedBackendUrl =
      typeof window !== 'undefined'
        ? (window.localStorage.getItem('lydra:backendUrl') ??
          window.localStorage.getItem('tonarchiv:backendUrl'))
        : null;
    if (savedBackendUrl) {
      setBackendUrl(savedBackendUrl);
      void checkAndLoadBackend(savedBackendUrl, true);
    } else if (import.meta.env.PROD) {
      void checkAndLoadBackend('', true);
    }
  }, [checkAndLoadBackend]);

  // Live polling when FastAPI background queue is active:
  // Polls ONLY lightweight /api/queue every 2s (no overlapping fetches, no 10s full-state hammering on mobile).
  // Syncs full /api/state once when initial tracks appear or when the job finishes/errors.
  const queuePollBusyRef = useRef(false);
  const lastEmptyTrackSyncRef = useRef(0);
  useEffect(() => {
    if (!backendConnected) return;
    if (queue.status !== 'running' && queue.status !== 'paused') return;
    const timer = window.setInterval(async () => {
      if (queuePollBusyRef.current) return;
      queuePollBusyRef.current = true;
      try {
        const liveQueue = await fetchBackendQueue(backendUrl);
        if (!liveQueue) return;
        setQueue(liveQueue);

        const finished =
          liveQueue.status === 'completed' ||
          liveQueue.status === 'idle' ||
          liveQueue.status === 'error';

        if (liveQueue.status === 'completed') {
          if (liveQueue.activeMode === 'analyze') {
            setMode1Completed(true);
          } else if (liveQueue.activeMode === 'tag') {
            setMode1Completed(true);
            setMode2Completed(true);
          } else if (liveQueue.activeMode === 'move') {
            setMode1Completed(true);
            setMode2Completed(true);
            setMode3Completed(true);
          }
        }

        const now = Date.now();
        const needsInitialTrackLoad =
          trackCountRef.current === 0 &&
          liveQueue.totalCount > 0 &&
          now - lastEmptyTrackSyncRef.current >= 25_000;

        if (finished || needsInitialTrackLoad) {
          lastEmptyTrackSyncRef.current = now;
          await checkAndLoadBackend(backendUrl, true);
        }
      } finally {
        queuePollBusyRef.current = false;
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [backendConnected, backendUrl, queue.status, checkAndLoadBackend]);

  // Load full track detail (including full synced/plain lyrics) on demand when opening inspector.
  // Never overwrite unsaved client-side edits (manual assignments, source switches, or edited lyrics).
  const handleSelectTrack = useCallback(
    (trackId: string) => {
      setSelectedTrackId(trackId);
      if (!backendConnected) return;
      void fetchBackendTrackDetail(backendUrl, trackId).then((detail) => {
        if (!detail) return;
        setTracks((prev) =>
          prev.map((t) => {
            if (t.id !== detail.id) return t;
            const hasLocalEdits =
              t.pendingReRunTagAndMove || t.manualAssignment !== 'none';
            const mergedLyrics =
              t.lyrics.syncedLrc || t.lyrics.plainText
                ? t.lyrics
                : detail.lyrics;
            if (hasLocalEdits) {
              return {
                ...t,
                lyrics: mergedLyrics,
                availableReleases:
                  t.availableReleases.length > 0
                    ? t.availableReleases
                    : detail.availableReleases,
                sourceCandidates:
                  t.sourceCandidates.length > 0
                    ? t.sourceCandidates
                    : detail.sourceCandidates,
              };
            }
            return {
              ...t,
              ...detail,
              lyrics: mergedLyrics,
            };
          })
        );
      });
    },
    [backendConnected, backendUrl]
  );

  // Real local folder ingestion via music-metadata
  const handleImportLocalFiles = useCallback(
    async (files: FileList) => {
      abortRunRef.current = true;
      setImportingFiles(true);
      setImportProgressLabel(`0 / ${files.length}`);
      revokeCoverUrls();

      const scanned = await scanLocalFileList(files, (done, total, name) => {
        setImportProgressLabel(`${done} / ${total} · ${name}`);
      });

      const createdUrls = scanned.tracks
        .map((t) => t.cover.imageUrl)
        .filter((u): u is string => Boolean(u && u.startsWith('blob:')));
      coverObjectUrlsRef.current = createdUrls;

      setTracks(scanned.tracks);
      setCompanions(scanned.companions);
      setLeftovers(scanned.leftovers);
      setActiveSourceLabel(scanned.rootFolderName);
      setMode1Completed(false);
      setMode2Completed(false);
      setMode3Completed(false);
      setQueue(INITIAL_QUEUE);
      setJournal(INITIAL_JOURNAL);
      setArtistOverrides({ decisions: {}, renamedCanonical: {} });
      setDuplicateOverrides({ decisions: {}, selectedOriginals: {} });
      setImportingFiles(false);
      setImportProgressLabel('');

      showToast(
        `${scanned.tracks.length} Audiodatei(en), ${scanned.companions.length} Begleitdatei(en) und ${scanned.leftovers.length} Restdatei(en) aus „${scanned.rootFolderName}“ eingelesen.`
      );
    },
    [revokeCoverUrls, showToast]
  );

  const handleLoadDemoSample = useCallback(() => {
    abortRunRef.current = true;
    revokeCoverUrls();
    const sample = createDemoLibrarySample();
    setTracks(sample.tracks);
    setCompanions(sample.companions);
    setLeftovers(sample.leftovers);
    setActiveSourceLabel(sample.rootFolderName);
    setMode1Completed(false);
    setMode2Completed(false);
    setMode3Completed(false);
    setQueue(INITIAL_QUEUE);
    setJournal(INITIAL_JOURNAL);
    setArtistOverrides({ decisions: {}, renamedCanonical: {} });
    setDuplicateOverrides({ decisions: {}, selectedOriginals: {} });
    showToast(
      `Beispiel-Ordner mit ${sample.tracks.length} Tracks geladen (FLAC, ALAC, MP3, DJ-Remix, Duplikat & Konflikt).`
    );
  }, [revokeCoverUrls, showToast]);

  const handleClearLoadedLibrary = useCallback(() => {
    abortRunRef.current = true;
    revokeCoverUrls();
    setTracks([]);
    setCompanions([]);
    setLeftovers([]);
    setActiveSourceLabel(null);
    setMode1Completed(false);
    setMode2Completed(false);
    setMode3Completed(false);
    setQueue(INITIAL_QUEUE);
    setJournal(INITIAL_JOURNAL);
    setSelectedTrackId(null);
    setSearchQuery('');
    setActiveFilter('all');
  }, [revokeCoverUrls]);

  // Deterministic live plan evaluation
  const evaluation = useMemo(
    () =>
      evaluateLibraryPlan(
        tracks,
        companions,
        leftovers,
        config,
        artistOverrides,
        duplicateOverrides
      ),
    [tracks, companions, leftovers, config, artistOverrides, duplicateOverrides]
  );

  const pendingReRunTracks = useMemo(
    () => tracks.filter((t) => t.pendingReRunTagAndMove),
    [tracks]
  );

  const nextModeAction = useMemo(
    () =>
      computeNextModeAction({
        mode1Completed,
        mode2Completed,
        mode3Completed,
        openArtistConflictCount: evaluation.report.openArtistConflictCount,
        pathCollisionCount: evaluation.report.pathCollisionCount,
        pendingReRunCount: pendingReRunTracks.length,
        queueRunningOrPaused: queue.status === 'running' || queue.status === 'paused',
        hasInterruptedJournal:
          journal.state === 'interrupted' ||
          (cache.interruptedAnalyzeCheckpoint !== null &&
            queue.status !== 'running' &&
            queue.status !== 'paused'),
        totalTracks: tracks.length,
        backendConnected,
      }),
    [
      mode1Completed,
      mode2Completed,
      mode3Completed,
      evaluation.report.openArtistConflictCount,
      evaluation.report.pathCollisionCount,
      pendingReRunTracks.length,
      queue.status,
      journal.state,
      cache.interruptedAnalyzeCheckpoint,
      tracks.length,
      backendConnected,
    ]
  );

  // Real Mode 1 live analysis runner (rate-limited MusicBrainz + LRCLIB + Cover Art Archive)
  const runLocalMode1Analysis = useCallback(
    async (startAtIndex = 0) => {
      const snapshotTracks = [...tracks];
      if (snapshotTracks.length === 0) return;

      abortRunRef.current = false;
      pauseRef.current = false;

      setQueue({
        activeMode: 'analyze',
        status: 'running',
        processedCount: startAtIndex,
        totalCount: snapshotTracks.length,
        errorCount: 0,
        cacheHitCount: 0,
        etaSeconds: 0,
        currentTrackLabel: '',
        checkpointIndex: startAtIndex,
        errors: [],
      });

      const etaTracker = new EtaTracker(0.22);
      let mbCount = 0;
      let coverCount = 0;
      let lyricsCount = 0;

      for (let i = startAtIndex; i < snapshotTracks.length; i++) {
        if (abortRunRef.current) return;

        while (pauseRef.current) {
          if (abortRunRef.current) return;
          await new Promise((r) => setTimeout(r, 120));
        }

        const stepStart = etaTracker.markStepStart();
        const track = snapshotTracks[i];
        setQueue((prev) => ({
          ...prev,
          currentTrackLabel: `${track.artist} — ${track.title}`,
        }));

        const lookup = await runLiveLookupForTrack(track, {
          fetchCover: config.embedCover,
          fetchLyrics: config.fetchLyrics,
        });

        if (abortRunRef.current) return;

        if (lookup.mbHit) mbCount += 1;
        if (lookup.coverHit) coverCount += 1;
        if (lookup.lyricsHit) lyricsCount += 1;

        setTracks((prev) =>
          prev.map((t) =>
            t.id === track.id
              ? {
                  ...t,
                  ...lookup.trackPatch,
                  lookupError: lookup.recoverableError ?? null,
                  status: t.status === 'pending' ? 'analyzed' : t.status,
                }
              : t
          )
        );

        const nextEta = etaTracker.recordStep(stepStart, snapshotTracks.length - (i + 1));
        setQueue((prev) => ({
          ...prev,
          processedCount: i + 1,
          cacheHitCount: prev.cacheHitCount + (lookup.cacheHit ? 1 : 0),
          errorCount: prev.errorCount + (lookup.recoverableError ? 1 : 0),
          etaSeconds: nextEta,
          checkpointIndex: i + 1,
          errors: lookup.recoverableError
            ? [
                ...prev.errors,
                {
                  id: `err-${track.id}-${i}`,
                  stage: 'MusicBrainz',
                  trackLabel: track.fileName,
                  message: lookup.recoverableError,
                  recovered: true,
                },
              ]
            : prev.errors,
        }));
      }

      setMode1Completed(true);
      setCache((prev) => ({
        ...prev,
        mbReleaseEntries: prev.mbReleaseEntries + mbCount,
        coverEntries: prev.coverEntries + coverCount,
        lyricsEntries: prev.lyricsEntries + lyricsCount,
        lastCheckpointIso: new Date().toISOString(),
        interruptedAnalyzeCheckpoint: null,
      }));
      setQueue((prev) => ({
        ...prev,
        status: 'completed',
        processedCount: snapshotTracks.length,
        etaSeconds: 0,
        currentTrackLabel: '',
      }));
      showToast('Modus 1 abgeschlossen — Analysebericht erstellt (Read-Only).');
    },
    [config.embedCover, config.fetchLyrics, showToast, tracks]
  );

  // Retry ONLY tracks where MusicBrainz lookup failed (or unmatched tracks on request)
  const handleRetryFailedLookups = useCallback(
    async (options?: { trackIds?: string[]; includeUnmatched?: boolean }) => {
      if (queue.status === 'running' || queue.status === 'paused') {
        showToast('Es läuft bereits eine Hintergrund-Aufgabe.');
        return;
      }

      if (backendConnected) {
        const res = await postBackendAction<{
          started?: boolean;
          reason?: string;
          queue?: BackgroundQueueState;
        }>(backendUrl, '/api/mode/retry-failed', {
          config,
          trackIds: options?.trackIds ?? null,
          includeUnmatched: Boolean(options?.includeUnmatched),
        });
        if (!res.ok) {
          showToast(`Nachprüfung fehlgeschlagen: ${res.error}`);
          return;
        }
        if (res.data.started === false) {
          showToast(res.data.reason || 'Nachprüfung konnte nicht gestartet werden.');
          return;
        }
        if (res.data.queue) {
          setQueue(res.data.queue);
        } else {
          const q = await fetchBackendQueue(backendUrl);
          if (q) setQueue(q);
        }
        showToast('MusicBrainz-Nachprüfung für fehlgeschlagene Tracks gestartet.');
        return;
      }

      const explicitSet = options?.trackIds ? new Set(options.trackIds) : null;
      const targets = tracks.filter((t) => {
        if (explicitSet) return explicitSet.has(t.id);
        if (t.lookupError) return true;
        return Boolean(options?.includeUnmatched && !t.matchedRelease && !t.mbRecordingId);
      });

      if (targets.length === 0) {
        showToast('Keine fehlgeschlagenen MusicBrainz-Abrufe offen.');
        return;
      }

      abortRunRef.current = false;
      pauseRef.current = false;
      const etaTracker = new EtaTracker(0.25);
      setQueue({
        activeMode: 'retry_failed',
        status: 'running',
        processedCount: 0,
        totalCount: targets.length,
        errorCount: 0,
        cacheHitCount: 0,
        etaSeconds: 0,
        currentTrackLabel: '',
        checkpointIndex: 0,
        errors: [],
      });

      for (let i = 0; i < targets.length; i += 1) {
        if (abortRunRef.current) return;
        while (pauseRef.current) {
          if (abortRunRef.current) return;
          await new Promise((r) => setTimeout(r, 120));
        }
        const stepStart = etaTracker.markStepStart();
        const track = targets[i];
        setQueue((prev) => ({
          ...prev,
          currentTrackLabel: `${track.artist} — ${track.title}`,
        }));

        const lookup = await runLiveLookupForTrack(track, {
          fetchCover: config.embedCover,
          fetchLyrics: config.fetchLyrics,
        });
        if (abortRunRef.current) return;

        setTracks((prev) =>
          prev.map((t) =>
            t.id === track.id
              ? {
                  ...t,
                  ...lookup.trackPatch,
                  lookupError: lookup.recoverableError ?? null,
                  status: t.status === 'pending' ? 'analyzed' : t.status,
                }
              : t
          )
        );

        const nextEta = etaTracker.recordStep(stepStart, targets.length - (i + 1));
        setQueue((prev) => ({
          ...prev,
          processedCount: i + 1,
          cacheHitCount: prev.cacheHitCount + (lookup.cacheHit ? 1 : 0),
          errorCount: prev.errorCount + (lookup.recoverableError ? 1 : 0),
          etaSeconds: nextEta,
          checkpointIndex: i + 1,
          errors: lookup.recoverableError
            ? [
                ...prev.errors.slice(-24),
                {
                  id: `retry-err-${track.id}-${i}`,
                  stage: 'MusicBrainz',
                  trackLabel: track.fileName,
                  message: lookup.recoverableError,
                  recovered: true,
                },
              ]
            : prev.errors,
        }));
      }

      setQueue((prev) => ({
        ...prev,
        status: 'completed',
        processedCount: targets.length,
        etaSeconds: 0,
        currentTrackLabel: '',
      }));
      showToast(`MusicBrainz-Nachprüfung abgeschlossen (${targets.length} Tracks geprüft).`);
    },
    [backendConnected, backendUrl, config, queue.status, showToast, tracks]
  );

  const handleRetagWithAudioId = useCallback(
    async (options: { scope: 'review' | 'all' | 'selected'; trackIds?: string[] }) => {
      if (queue.status === 'running' || queue.status === 'paused') {
        showToast('Es läuft bereits eine Hintergrund-Aufgabe.');
        return;
      }
      if (!backendConnected) {
        showToast('Audio-Fingerprint (Musik-ID) benötigt das laufende Docker-Backend.');
        return;
      }
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        acoustidActive?: boolean;
        shazamioActive?: boolean;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/mode/retag-audio-id', {
        config,
        scope: options.scope,
        trackIds: options.trackIds,
        useAudioId: true,
      });
      if (!res.ok) {
        showToast(`Musik-ID fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Musik-ID Nach-Taggen konnte nicht gestartet werden.');
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      const engines = [
        res.data.acoustidActive ? 'AcoustID' : null,
        res.data.shazamioActive ? 'ShazamIO' : null,
      ]
        .filter(Boolean)
        .join(' + ');
      const scopeLabel =
        options.scope === 'selected'
          ? 'Track per Musik-ID'
          : options.scope === 'all'
            ? 'Alle Tracks per Musik-ID'
            : 'Review-Tracks per Musik-ID';
      showToast(
        `${scopeLabel} gestartet (${engines || 'Verifizierter MusicBrainz/Deezer-Abgleich'}). Danach geänderte Tracks einfach per Re-Run neu einsortieren.`
      );
    },
    [backendConnected, backendUrl, config, queue.status, showToast]
  );

  // Fast Review-only rescan (scans ONLY tracks in _Review/ or unmatched/low-confidence — never full library)
  const handleRescanReviewOnly = useCallback(
    async (options?: { trackIds?: string[]; useAudioId?: boolean; autoApply?: boolean }) => {
      if (queue.status === 'running' || queue.status === 'paused') {
        showToast('Es läuft bereits eine Hintergrund-Aufgabe.');
        return;
      }

      const subsetCount = options?.trackIds?.length ?? 0;
      const autoApply = Boolean(options?.autoApply);

      if (backendConnected) {
        const res = await postBackendAction<{
          started?: boolean;
          reason?: string;
          queue?: BackgroundQueueState;
        }>(backendUrl, '/api/mode/rescan-review', {
          config,
          trackIds: options?.trackIds ?? null,
          useAudioId: Boolean(options?.useAudioId),
          rereadTagsFromDisk: true,
          autoApply,
        });
        if (!res.ok) {
          showToast(`Review-Scan fehlgeschlagen: ${res.error}`);
          return;
        }
        if (res.data.started === false) {
          showToast(res.data.reason || 'Review-Scan konnte nicht gestartet werden.');
          return;
        }
        if (res.data.queue) {
          setQueue(res.data.queue);
        } else {
          const q = await fetchBackendQueue(backendUrl);
          if (q) setQueue(q);
        }
        showToast(
          autoApply
            ? 'Review-Scan & Direkt-Einsortierung gestartet — erkannte Tracks werden sofort getaggt & einsortiert.'
            : subsetCount > 0
              ? `Schneller Review-Scan für ${subsetCount} Tracks gestartet (Bibliothek wird übersprungen).`
              : 'Schneller Review-Scan gestartet — nur offene Review-Tracks werden geprüft.'
        );
        return;
      }

      const explicitSet = options?.trackIds ? new Set(options.trackIds) : null;
      const targets = tracks.filter((t) => {
        if (explicitSet) return explicitSet.has(t.id);
        const plan = evaluation.trackPlans.get(t.id);
        return (
          plan?.classification === 'review_low_confidence' ||
          plan?.classification === 'review_no_release_match' ||
          Boolean(t.lookupError)
        );
      });

      if (targets.length === 0) {
        showToast('Keine offenen Review-Tracks zum Nach-Scannen vorhanden.');
        return;
      }

      abortRunRef.current = false;
      pauseRef.current = false;
      const etaTracker = new EtaTracker(0.25);
      setQueue({
        activeMode: 'rescan_review',
        status: 'running',
        processedCount: 0,
        totalCount: targets.length,
        errorCount: 0,
        cacheHitCount: 0,
        etaSeconds: 0,
        currentTrackLabel: '',
        checkpointIndex: 0,
        errors: [],
      });

      for (let i = 0; i < targets.length; i += 1) {
        if (abortRunRef.current) return;
        while (pauseRef.current) {
          if (abortRunRef.current) return;
          await new Promise((r) => setTimeout(r, 120));
        }
        const stepStart = etaTracker.markStepStart();
        const track = targets[i];
        setQueue((prev) => ({
          ...prev,
          currentTrackLabel: `Review-Scan: ${track.artist} — ${track.title}`,
        }));

        const lookup = await runLiveLookupForTrack(track, {
          fetchCover: config.embedCover,
          fetchLyrics: config.fetchLyrics,
        });
        if (abortRunRef.current) return;

        setTracks((prev) =>
          prev.map((t) =>
            t.id === track.id
              ? {
                  ...t,
                  ...lookup.trackPatch,
                  lookupError: lookup.recoverableError ?? null,
                  status: t.status === 'pending' ? 'analyzed' : t.status,
                }
              : t
          )
        );

        const nextEta = etaTracker.recordStep(stepStart, targets.length - (i + 1));
        setQueue((prev) => ({
          ...prev,
          processedCount: i + 1,
          cacheHitCount: prev.cacheHitCount + (lookup.cacheHit ? 1 : 0),
          errorCount: prev.errorCount + (lookup.recoverableError ? 1 : 0),
          etaSeconds: nextEta,
          checkpointIndex: i + 1,
          errors: lookup.recoverableError
            ? [
                ...prev.errors.slice(-24),
                {
                  id: `rev-err-${track.id}-${i}`,
                  stage: 'Review-Scan',
                  trackLabel: track.fileName,
                  message: lookup.recoverableError,
                  recovered: true,
                },
              ]
            : prev.errors,
        }));
      }

      setQueue((prev) => ({
        ...prev,
        status: 'completed',
        processedCount: targets.length,
        etaSeconds: 0,
        currentTrackLabel: '',
      }));
      showToast(`Schneller Review-Scan abgeschlossen (${targets.length} Review-Tracks geprüft).`);
    },
    [backendConnected, backendUrl, config, evaluation.trackPlans, queue.status, showToast, tracks]
  );

  // Batch-assign a Review artist/album group (e.g. "Als Album übernehmen" or "Als DJ-Remix")
  const handleBatchReviewAssign = useCallback(
    async (trackIds: string[], assignment: ManualAssignment) => {
      if (trackIds.length === 0) return;
      const idSet = new Set(trackIds);
      setTracks((prev) =>
        prev.map((t) => {
          if (!idSet.has(t.id)) return t;
          return {
            ...t,
            manualAssignment: assignment,
            acoustidConfidence: assignment === 'album_track' ? Math.max(t.acoustidConfidence ?? 0, 0.95) : t.acoustidConfidence,
            pendingReRunTagAndMove: assignment !== 'none',
          };
        })
      );
      if (backendConnected) {
        const res = await postBackendAction<{ updatedCount?: number }>(
          backendUrl,
          '/api/tracks/batch-assign',
          { trackIds, manualAssignment: assignment }
        );
        if (!res.ok) {
          showToast(`Gruppen-Zuordnung konnte nicht im Backend gespeichert werden: ${res.error}`);
          return;
        }
      }
      const label =
        assignment === 'album_track'
          ? 'als Album übernommen'
          : assignment === 'dj_remix'
            ? 'als DJ-Remix zugeordnet'
            : assignment === 'duplicate'
              ? 'als Duplikat markiert'
              : 'zurückgesetzt';
      showToast(
        `${trackIds.length} ${trackIds.length === 1 ? 'Track' : 'Tracks'} ${label} — bereit für gezielten Re-Run (Schreiben & Sortieren).`
      );
    },
    [backendConnected, backendUrl, showToast]
  );

  const handleLookupAlbumCatalog = useCallback(
    async (
      artist: string,
      album: string,
      expectedTrackCount: number
    ): Promise<CatalogLookupResult> => {
      if (!backendConnected) {
        return { found: false, bundle: null };
      }
      const res = await postBackendAction<CatalogLookupResult>(
        backendUrl,
        '/api/albums/lookup-catalog',
        { artist, album, expectedTrackCount }
      );
      if (!res.ok) {
        showToast(`Katalog-Suche fehlgeschlagen: ${res.error}`);
        return { found: false, bundle: null };
      }
      return res.data;
    },
    [backendConnected, backendUrl, showToast]
  );

  const handleDeepScanAlbums = useCallback(async (): Promise<void> => {
    if (!backendConnected) return;
    if (queue.status === 'running' || queue.status === 'paused') {
      showToast('Es läuft bereits eine Hintergrund-Aufgabe. Bitte kurz warten.');
      return;
    }
    const res = await postBackendAction<{
      started?: boolean;
      reason?: string;
      queue?: BackgroundQueueState;
    }>(backendUrl, '/api/albums/deep-scan', {});
    if (!res.ok) {
      showToast(`Album-Deep-Scan fehlgeschlagen: ${res.error}`);
      return;
    }
    if (res.data.started === false) {
      showToast(res.data.reason || 'Album-Deep-Scan konnte nicht gestartet werden.');
      return;
    }
    if (res.data.queue) {
      setQueue(res.data.queue);
    } else {
      const q = await fetchBackendQueue(backendUrl);
      if (q) setQueue(q);
    }
    showToast('Album-Deep-Scan im Hintergrund gestartet — Live-Fortschritt & Restzeit siehst du oben.');
  }, [backendConnected, backendUrl, queue.status, showToast]);

  const handleBundleAlbumsBatch = useCallback(
    async (payloads: BundleAlbumPayload[]): Promise<boolean> => {
      if (payloads.length === 0) return false;
      if (queue.status === 'running' || queue.status === 'paused') {
        showToast('Es läuft bereits eine Hintergrund-Aufgabe. Bitte kurz warten.');
        return false;
      }
      if (!backendConnected) {
        return false;
      }
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        totalBundles?: number;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/albums/bundle-batch', {
        bundles: payloads,
        config,
      });
      if (!res.ok) {
        showToast(`Hintergrund-Bündelung fehlgeschlagen: ${res.error}`);
        return false;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Hintergrund-Bündelung konnte nicht gestartet werden.');
        return false;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      showToast(
        `Album-Bündelung (${payloads.length} ${payloads.length === 1 ? 'Album' : 'Alben'}) im Hintergrund gestartet — läuft auch weiter, wenn du die Seite schließt.`
      );
      return true;
    },
    [backendConnected, backendUrl, config, queue.status, showToast]
  );

  const handleBundleAlbum = useCallback(
    async (payload: BundleAlbumPayload): Promise<boolean> => {
      if (payload.trackIds.length === 0) return false;
      if (queue.status === 'running' || queue.status === 'paused') {
        showToast('Es läuft bereits eine Hintergrund-Aufgabe. Bitte kurz warten.');
        return false;
      }

      if (backendConnected) {
        const res = await postBackendAction<{
          updatedCount?: number;
          taggedCount?: number;
          movedCount?: number;
          appliedOnDisk?: boolean;
          backupRequired?: boolean;
          targetAlbumFolder?: string;
        }>(backendUrl, '/api/albums/bundle', {
          ...payload,
          config,
        });
        if (!res.ok) {
          showToast(`Album-Bündelung fehlgeschlagen: ${res.error}`);
          return false;
        }
        await checkAndLoadBackend(backendUrl, true);
        if (res.data.appliedOnDisk) {
          showToast(
            `Album „${payload.albumArtist} — ${payload.albumTitle}“ gebündelt (${res.data.taggedCount ?? 0} getaggt, ${res.data.movedCount ?? 0} verschoben).`
          );
        } else if (res.data.backupRequired) {
          showToast(
            `Album „${payload.albumTitle}“ als Plan gespeichert (${res.data.updatedCount ?? payload.trackIds.length} Tracks) — bitte Backup bestätigen zum Einsortieren.`
          );
        } else {
          showToast(
            `Album „${payload.albumTitle}“ im Plan gebündelt (${res.data.updatedCount ?? payload.trackIds.length} Tracks).`
          );
        }
        return true;
      }

      // Browser/Demo-Modus: direkt lokal auf Tracks anwenden
      const idSet = new Set(payload.trackIds);
      const releaseId = `bundle-local-${payload.albumArtist.toLowerCase()}-${payload.albumTitle.toLowerCase()}`;
      setTracks((prev) => {
        const chosenTracks = prev.filter((t) => idSet.has(t.id));
        const tracklist =
          payload.officialTracklist && payload.officialTracklist.length > 0
            ? payload.officialTracklist
            : chosenTracks.map((t, idx) => ({
                position: Number(payload.trackNumbersByTrackId?.[t.id] || t.trackNumber) || idx + 1,
                title: t.title || t.fileName,
                durationSec: t.durationSec || 0,
              }));
        const relObj = {
          releaseId,
          title: payload.albumTitle,
          albumArtist: payload.isCompilation ? 'Various Artists' : payload.albumArtist,
          year: payload.year || '',
          country: 'XW',
          format: 'Digital Media (Album-Bundler)',
          trackCount: Math.max(payload.officialTrackCount ?? 0, tracklist.length, chosenTracks.length),
          isCompilation: Boolean(payload.isCompilation),
          isRemixAlbum: false,
          matchScore: 0.96,
          tracklist,
        };
        return prev.map((t) => {
          if (!idSet.has(t.id)) return t;
          const explicitTn = payload.trackNumbersByTrackId?.[t.id];
          return {
            ...t,
            album: payload.albumTitle,
            albumArtist: payload.isCompilation ? 'Various Artists' : payload.albumArtist,
            year: payload.year || t.year,
            compilationFlag: Boolean(payload.isCompilation),
            trackNumber: explicitTn ? explicitTn.padStart(2, '0') : t.trackNumber,
            manualAssignment: 'album_track',
            matchedRelease: relObj,
            acoustidConfidence: Math.max(t.acoustidConfidence ?? 0, 0.96),
            lookupError: null,
            detachReason: null,
            pendingReRunTagAndMove: true,
            cover: payload.coverUrl
              ? {
                  ...t.cover,
                  status: 'fetched',
                  source: 'Apple Music / iTunes',
                  imageUrl: payload.coverUrl,
                }
              : t.cover,
          };
        });
      });
      showToast(
        `Album „${payload.albumArtist} — ${payload.albumTitle}“ (${payload.trackIds.length} Tracks) gebündelt.`
      );
      return true;
    },
    [backendConnected, backendUrl, checkAndLoadBackend, config, queue.status, showToast]
  );

  const buildTagPayload = useCallback(
    (subset?: AudioTrack[]) => {
      const sourceTracks = subset ?? tracks;
      return sourceTracks
        .filter((t) => {
          const plan = evaluation.trackPlans.get(t.id);
          if (!plan) return false;
          if (plan.isDuplicateToMove) return false;
          if (subset) return true;
          return !plan.hasOpenArtistConflict && !plan.willSkipInMode2;
        })
        .map((t) => {
          const plan = evaluation.trackPlans.get(t.id);
          return {
            id: t.id,
            sourceRelativePath: t.sourceRelativePath,
            fileName: t.fileName,
            originalTags: t.originalTags,
            artist: t.artist,
            albumArtist: plan?.resolvedAlbumArtist ?? t.albumArtist,
            title: t.title,
            album: t.album,
            year: t.year,
            trackNumber: t.trackNumber,
            genre: t.genre,
            isrc: t.isrc,
            compilationFlag: t.compilationFlag,
            bpm: t.bpm,
            musicalKey: t.musicalKey,
            camelotKey: t.camelotKey,
            mbRecordingId: t.mbRecordingId,
            mbArtistId: t.mbArtistId,
            acoustidId: t.acoustidId,
            manualAssignment: t.manualAssignment,
            manualReleaseId: t.manualReleaseId,
            cover: t.cover,
            lyrics: t.lyrics,
            isDjRemix: plan?.classification === 'dj_remix' || t.manualAssignment === 'dj_remix',
          };
        });
    },
    [evaluation.trackPlans, tracks]
  );

  const buildMovePayload = useCallback(
    (subset?: AudioTrack[]) => {
      const sourceTracks = subset ?? tracks;
      const trackMoves = sourceTracks
        .map((t) => {
          const plan = evaluation.trackPlans.get(t.id);
          if (
            !plan ||
            !plan.targetRelativePath ||
            plan.targetRelativePath === t.sourceRelativePath
          ) {
            return null;
          }
          return {
            trackId: t.id,
            fromPath: t.sourceRelativePath,
            toPath: plan.targetRelativePath,
          };
        })
        .filter((x): x is { trackId: string; fromPath: string; toPath: string } => x !== null);

      const companionMoves = subset
        ? []
        : evaluation.evaluatedCompanions
            .filter((c) => c.targetPath && c.targetPath !== c.sourceRelativePath)
            .map((c) => ({
              id: c.id,
              fromPath: c.sourceRelativePath,
              toPath: c.targetPath as string,
            }));

      return { moves: trackMoves, companionMoves };
    },
    [evaluation.evaluatedCompanions, evaluation.trackPlans, tracks]
  );

  // Trigger real FastAPI backend mode when connected, or real local Mode 1 when in browser mode
  const handleTriggerPrimaryAction = async () => {
    if (!nextModeAction.enabled) return;
    setActiveSection('library');

    if (nextModeAction.mode === 'analyze') {
      if (backendConnected) {
        const res = await postBackendAction<{
          started?: boolean;
          reason?: string;
          queue?: BackgroundQueueState;
        }>(backendUrl, '/api/mode/analyze', { config });
        if (!res.ok) {
          showToast(`Modus 1 konnte nicht gestartet werden: ${res.error}`);
          return;
        }
        if (res.data.started === false) {
          showToast(res.data.reason || 'Modus 1 konnte nicht gestartet werden.');
          return;
        }
        if (res.data.queue) {
          setQueue(res.data.queue);
        } else {
          const q = await fetchBackendQueue(backendUrl);
          if (q) setQueue(q);
        }
        showToast('Modus 1 (Analyse) im Docker-Container gestartet.');
      } else {
        void runLocalMode1Analysis(0);
      }
      return;
    }

    if (!backendConnected) {
      showToast('Schreibzugriff erfordert das verbundene Lydra FastAPI Docker-Backend.');
      return;
    }

    if (nextModeAction.mode === 'tag') {
      if (!journal.backupConfirmedAt) {
        setPendingModeAfterBackup('tag');
        setBackupModalOpen(true);
        return;
      }
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/mode/tag', {
        config,
        tracks: buildTagPayload(),
      });
      if (!res.ok) {
        showToast(`Modus 2 fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Modus 2 konnte nicht gestartet werden.');
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      showToast('Modus 2 (Taggen & Cover) im Docker-Container gestartet.');
      return;
    }

    if (nextModeAction.mode === 'move') {
      if (!journal.backupConfirmedAt) {
        setPendingModeAfterBackup('tag');
        setBackupModalOpen(true);
        return;
      }
      const { moves, companionMoves } = buildMovePayload();
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/mode/move', {
        config,
        moves,
        companionMoves,
      });
      if (!res.ok) {
        showToast(`Modus 3 fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Modus 3 konnte nicht gestartet werden.');
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      showToast('Modus 3 (Atomares Verschieben) im Docker-Container gestartet.');
      return;
    }

    if (nextModeAction.mode === 'rerun') {
      if (!journal.backupConfirmedAt) {
        setPendingModeAfterBackup('rerun');
        setBackupModalOpen(true);
        return;
      }
      const { moves } = buildMovePayload(pendingReRunTracks);
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/mode/rerun', {
        config,
        trackIds: pendingReRunTracks.map((t) => t.id),
        tracks: buildTagPayload(pendingReRunTracks),
        moves,
      });
      if (!res.ok) {
        showToast(`Re-Run fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Gezielter Re-Run konnte nicht gestartet werden.');
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      showToast(
        `Gezielter Re-Run (Taggen & Neu-Sortieren) für ${pendingReRunTracks.length} Tracks gestartet.`
      );
    }
  };

  const handleConfirmBackupModal = async () => {
    setBackupModalOpen(false);
    const modeToLaunch = pendingModeAfterBackup;
    setPendingModeAfterBackup(null);

    if (!backendConnected) return;

    const confirmRes = await postBackendAction<{ backupConfirmedAt?: string }>(
      backendUrl,
      '/api/backup/confirm',
      { confirmed: true }
    );
    if (!confirmRes.ok) {
      showToast(`Backup-Bestätigung fehlgeschlagen: ${confirmRes.error}`);
      return;
    }
    if (confirmRes.data.backupConfirmedAt) {
      setJournal((prev) => ({
        ...prev,
        backupConfirmedAt: confirmRes.data.backupConfirmedAt ?? new Date().toISOString(),
      }));
    }

    if (modeToLaunch === 'tag') {
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/mode/tag', {
        config,
        tracks: buildTagPayload(),
      });
      if (!res.ok) {
        showToast(`Modus 2 fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Modus 2 konnte nicht gestartet werden.');
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      showToast('Modus 2 (Taggen & Cover) im Docker-Container gestartet.');
    } else if (modeToLaunch === 'rerun') {
      const { moves } = buildMovePayload(pendingReRunTracks);
      const res = await postBackendAction<{
        started?: boolean;
        reason?: string;
        queue?: BackgroundQueueState;
      }>(backendUrl, '/api/mode/rerun', {
        config,
        trackIds: pendingReRunTracks.map((t) => t.id),
        tracks: buildTagPayload(pendingReRunTracks),
        moves,
      });
      if (!res.ok) {
        showToast(`Re-Run fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.started === false) {
        showToast(res.data.reason || 'Gezielter Re-Run konnte nicht gestartet werden.');
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
      showToast(
        `Gezielter Re-Run (Taggen & Neu-Sortieren) für ${pendingReRunTracks.length} Tracks gestartet.`
      );
    }
  };

  const handlePauseQueue = () => {
    pauseRef.current = true;
    setQueue((prev) => ({ ...prev, status: 'paused' }));
    if (backendConnected) {
      void postBackendAction(backendUrl, '/api/queue/pause');
    }
  };

  const handleResumeQueue = () => {
    pauseRef.current = false;
    setQueue((prev) => ({ ...prev, status: 'running' }));
    if (backendConnected) {
      void postBackendAction(backendUrl, '/api/queue/resume');
    }
  };

  const handleRollbackJournal = async () => {
    if (!backendConnected) return;
    const res = await postBackendAction<{
      rolledBack?: boolean;
      restoredMoves?: number;
      restoredTags?: number;
      failedCount?: number;
    }>(backendUrl, '/api/rollback');
    if (!res.ok) {
      showToast(`Rollback fehlgeschlagen: ${res.error}`);
      return;
    }
    await checkAndLoadBackend(backendUrl, true);
    const moves = res.data.restoredMoves ?? 0;
    const tags = res.data.restoredTags ?? 0;
    const failed = res.data.failedCount ?? 0;
    if (failed > 0) {
      showToast(
        `Rollback teilweise ausgeführt (${moves} Dateien, ${tags} Tags wiederhergestellt, ${failed} Fehler).`
      );
    } else {
      showToast(
        `Rollback abgeschlossen (${moves} Dateien zurückverschoben, ${tags} Tags wiederhergestellt).`
      );
    }
  };

  const handleResumeInterrupted = async () => {
    if (cache.interruptedAnalyzeCheckpoint !== null) {
      if (backendConnected) {
        const res = await postBackendAction<{ queue?: BackgroundQueueState }>(
          backendUrl,
          '/api/mode/analyze',
          {
            config,
            resumeFrom: cache.interruptedAnalyzeCheckpoint,
          }
        );
        if (!res.ok) {
          showToast(`Fortsetzen fehlgeschlagen: ${res.error}`);
          return;
        }
        if (res.data.queue) {
          setQueue(res.data.queue);
        } else {
          const q = await fetchBackendQueue(backendUrl);
          if (q) setQueue(q);
        }
      } else {
        void runLocalMode1Analysis(cache.interruptedAnalyzeCheckpoint);
      }
      return;
    }

    if (backendConnected && journal.state === 'interrupted') {
      const res =
        journal.mode === 'tag'
          ? await postBackendAction<{ queue?: BackgroundQueueState }>(
              backendUrl,
              '/api/mode/tag',
              {
                config,
                tracks: buildTagPayload(),
              }
            )
          : await postBackendAction<{ queue?: BackgroundQueueState }>(
              backendUrl,
              '/api/mode/move',
              {
                config,
                ...buildMovePayload(),
                resume: true,
              }
            );
      if (!res.ok) {
        showToast(`Fortsetzen fehlgeschlagen: ${res.error}`);
        return;
      }
      if (res.data.queue) {
        setQueue(res.data.queue);
      } else {
        const q = await fetchBackendQueue(backendUrl);
        if (q) setQueue(q);
      }
    }
  };

  // Track Inspector actions
  const handleSelectSource = (
    trackId: string,
    provider: SourceProvider,
    candidateIndex?: number
  ) => {
    setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        const cand =
          candidateIndex !== undefined &&
          candidateIndex >= 0 &&
          candidateIndex < t.sourceCandidates.length
            ? t.sourceCandidates[candidateIndex]
            : t.sourceCandidates.find((c) => c.provider === provider);
        if (!cand) return t;
        const matchedRel = cand.mbReleaseId
          ? t.availableReleases.find((r) => r.releaseId === cand.mbReleaseId) ?? t.matchedRelease
          : t.matchedRelease;
        return {
          ...t,
          activeSource: cand.provider,
          artist: cand.artist,
          albumArtist: cand.albumArtist,
          title: cand.title,
          album: cand.album,
          year: cand.year,
          acoustidConfidence: cand.confidence,
          mbRecordingId: cand.mbRecordingId ?? t.mbRecordingId,
          mbArtistId: cand.mbArtistId ?? t.mbArtistId,
          matchedRelease: matchedRel,
          pendingReRunTagAndMove: mode3Completed ? true : t.pendingReRunTagAndMove,
        };
      })
    );
    showToast('Erkennungsquelle übernommen — Zielpfad aktualisiert.');
  };

  const handleUpdateLyrics = (
    trackId: string,
    payload: { syncedLrc: string; plainText: string; status: 'synced' | 'plain' | 'instrumental' }
  ) => {
    setTracks((prev) =>
      prev.map((t) =>
        t.id === trackId
          ? {
              ...t,
              lyrics: {
                ...t.lyrics,
                syncedLrc: payload.syncedLrc,
                plainText: payload.plainText,
                status: payload.status,
              },
            }
          : t
      )
    );
  };

  const handleApplyManualReviewAssignment = (
    trackId: string,
    assignment: ManualAssignment,
    edits?: {
      manualReleaseId?: string | null;
      albumArtist?: string;
      artist?: string;
      title?: string;
      album?: string;
      year?: string;
      trackNumber?: string;
    }
  ) => {
    setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        const matchedManualRelease =
          edits?.manualReleaseId
            ? t.availableReleases.find((r) => r.releaseId === edits.manualReleaseId) ?? null
            : t.matchedRelease;

        return {
          ...t,
          manualAssignment: assignment,
          manualReleaseId: edits?.manualReleaseId ?? null,
          matchedRelease: assignment === 'album_track' ? matchedManualRelease : t.matchedRelease,
          albumArtist: edits?.albumArtist ?? t.albumArtist,
          artist: edits?.artist ?? t.artist,
          title: edits?.title ?? t.title,
          album: edits?.album ?? t.album,
          year: edits?.year ?? t.year,
          trackNumber: edits?.trackNumber ?? t.trackNumber,
          acoustidConfidence: assignment === 'album_track' ? 0.95 : t.acoustidConfidence,
          pendingReRunTagAndMove: true,
        };
      })
    );
    showToast('Manuelle Zuordnung gespeichert — bereit für gezielten Re-Run (Modus 2 + Modus 3).');
  };

  // Artist & Duplicate override handlers
  const handleSetClusterDecision = (clusterId: string, status: ArtistClusterStatus) => {
    setArtistOverrides((prev) => ({
      ...prev,
      decisions: { ...prev.decisions, [clusterId]: status },
    }));
  };

  const handleRenameCluster = (clusterId: string, newCanonicalName: string) => {
    setArtistOverrides((prev) => ({
      ...prev,
      renamedCanonical: { ...prev.renamedCanonical, [clusterId]: newCanonicalName },
    }));
  };

  const handleResolveAllFuzzy = () => {
    const next: Record<string, ArtistClusterStatus> = { ...artistOverrides.decisions };
    for (const c of evaluation.artistClusters) {
      if (c.rule === 'fuzzy_suggestion' && c.status === 'needs_review') {
        next[c.id] = 'user_confirmed';
      }
    }
    setArtistOverrides((prev) => ({ ...prev, decisions: next }));
    showToast('Alle offenen Künstlervorschläge bestätigt.');
  };

  const handleSelectDuplicateOriginal = (groupId: string, trackId: string) => {
    setDuplicateOverrides((prev) => ({
      decisions: { ...prev.decisions, [groupId]: 'confirmed' },
      selectedOriginals: { ...prev.selectedOriginals, [groupId]: trackId },
    }));
  };

  const handleSetDuplicateDecision = (groupId: string, decision: DuplicateDecision) => {
    setDuplicateOverrides((prev) => ({
      ...prev,
      decisions: { ...prev.decisions, [groupId]: decision },
    }));
  };

  const handleConfirmAllDuplicateRecommendations = () => {
    const nextDecisions: Record<string, DuplicateDecision> = { ...duplicateOverrides.decisions };
    let count = 0;
    for (const g of evaluation.duplicateGroups) {
      if (g.scope !== 'cross_album_notice') {
        nextDecisions[g.id] = 'confirmed';
        count += 1;
      }
    }
    setDuplicateOverrides((prev) => ({
      ...prev,
      decisions: nextDecisions,
    }));
    showToast(`Alle ${count} Duplikat-Empfehlungen übernommen (Duplikate → _Duplikate/).`);
  };

  const handleKeepAllDuplicates = () => {
    const nextDecisions: Record<string, DuplicateDecision> = { ...duplicateOverrides.decisions };
    let count = 0;
    for (const g of evaluation.duplicateGroups) {
      if (g.scope !== 'cross_album_notice') {
        nextDecisions[g.id] = 'keep_both';
        count += 1;
      }
    }
    setDuplicateOverrides((prev) => ({
      ...prev,
      decisions: nextDecisions,
    }));
    showToast(`Alle ${count} Duplikat-Gruppen auf „Alle behalten“ gesetzt.`);
  };

  const handleClearCache = async () => {
    clearBrowserLookupCache();
    if (backendConnected) {
      const res = await postBackendAction(backendUrl, '/api/cache/clear');
      if (!res.ok) {
        showToast(`Cache konnte nicht geleert werden: ${res.error}`);
        return;
      }
    }
    setCache((prev) => ({
      ...prev,
      fingerprintEntries: 0,
      mbReleaseEntries: 0,
      coverEntries: 0,
      lyricsEntries: 0,
      interruptedAnalyzeCheckpoint: null,
    }));
    showToast('Cache geleert.');
  };

  const handleCleanupEmptyDirs = async () => {
    if (!backendConnected) return;
    const res = await postBackendAction<{
      cleaned?: boolean;
      removedCount?: number;
      removedFilesCount?: number;
      keptCount?: number;
      keptSample?: string[];
      keptReasons?: string[];
    }>(backendUrl, '/api/cleanup-empty');
    if (!res.ok) {
      showToast(`Aufräumen fehlgeschlagen: ${res.error}`);
      return;
    }
    const dirCount = res.data.removedCount ?? 0;
    const fileCount = res.data.removedFilesCount ?? 0;
    const keptCount = res.data.keptCount ?? 0;
    const reasonHint =
      res.data.keptReasons && res.data.keptReasons.length > 0
        ? ` Behalten: ${res.data.keptReasons.slice(0, 4).join(', ')}${keptCount > 4 ? ' …' : ''}`
        : '';
    if (dirCount > 0) {
      showToast(
        `${dirCount} Alt-Ordner aufgeräumt (${fileCount} verwaiste .nfo/.lrc/.jpg-Reste entfernt).${reasonHint}`
      );
    } else if (keptCount > 0) {
      showToast(
        `Keine leeren Alt-Ordner mehr vorhanden (${keptCount} geschützt).${reasonHint}`
      );
    } else {
      showToast('Alle Alt-Ordner sind bereits vollständig aufgeräumt.');
    }
  };

  const handleRescanBackend = async () => {
    if (!backendConnected) return;
    showToast('Scanne /music auf der Festplatte neu …');
    const res = await postBackendAction(backendUrl, '/api/rescan');
    if (!res.ok) {
      showToast(`Neu-Scan fehlgeschlagen: ${res.error}`);
      return;
    }
    await checkAndLoadBackend(backendUrl, true);
    showToast('Musikordner (/music) frisch eingelesen.');
  };

  const selectedTrack = selectedTrackId
    ? tracks.find((t) => t.id === selectedTrackId) ?? null
    : null;
  const selectedTrackPlan = selectedTrackId
    ? evaluation.trackPlans.get(selectedTrackId) ?? null
    : null;

  const tracksToTagInMode2 = useMemo(() => {
    return Array.from(evaluation.trackPlans.values()).filter((p) => !p.willSkipInMode2).length;
  }, [evaluation.trackPlans]);

  const albumBundleSummary = useMemo(
    () => analyzeAlbumBundleOpportunities(tracks, evaluation.trackPlans).summary,
    [tracks, evaluation.trackPlans]
  );

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-screen bg-studio-bg text-slate-100">
        <AnimatePresence mode="wait">
          {viewMode === 'selector' && (
            <motion.div
              key="view-selector"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, scale: 0.985 }}
              transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            >
              <ViewSelectorScreen
                onSelectCompact={() => setViewMode('compact')}
                onSelectAdvanced={() => setViewMode('advanced')}
                backendConnected={backendConnected}
                tracksCount={tracks.length}
                activeSourceLabel={activeSourceLabel}
                themePreference={themePreference}
                onChangeTheme={setThemePreference}
                onOpenChangelog={() => setChangelogOpen(true)}
              />
            </motion.div>
          )}

          {viewMode === 'compact' && (
            <motion.div
              key="view-compact"
              initial={{ opacity: 0, scale: 0.99 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.985 }}
              transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            >
              <CompactWizardView
                tracks={tracks}
                trackPlans={evaluation.trackPlans}
                companions={evaluation.evaluatedCompanions}
                report={evaluation.report}
                artistClusters={evaluation.artistClusters}
                duplicateGroups={evaluation.duplicateGroups}
                config={config}
                mode1Completed={mode1Completed}
                mode2Completed={mode2Completed}
                mode3Completed={mode3Completed}
                nextAction={nextModeAction}
                queue={queue}
                journal={journal}
                backendConnected={backendConnected}
                backendUrl={backendUrl}
                backendChecking={backendChecking}
                inboxStatus={inboxStatus}
                inboxBusy={inboxBusy}
                importingFiles={importingFiles}
                importProgressLabel={importProgressLabel}
                activeSourceLabel={activeSourceLabel}
                tracksToTagCount={tracksToTagInMode2}
                pendingReRunCount={pendingReRunTracks.length}
                albumBundleProposalCount={albumBundleSummary.mergeProposalCount}
                completeAlbumCount={albumBundleSummary.completeCount}
                themePreference={themePreference}
                onChangeTheme={setThemePreference}
                onOpenChangelog={() => setChangelogOpen(true)}
                onOpenAlbumBundler={() => setAlbumBundlerOpen(true)}
                onBackendUrlChange={setBackendUrl}
                onCheckBackend={() => void checkAndLoadBackend(backendUrl, false)}
                onRescanBackend={() => void handleRescanBackend()}
                onToggleInbox={(enabled) => void handleToggleInbox(enabled)}
                onTriggerInboxProcess={() => void handleTriggerInboxProcess()}
                onImportLocalFiles={(files) => void handleImportLocalFiles(files)}
                onLoadDemoSample={handleLoadDemoSample}
                onClearLoadedLibrary={handleClearLoadedLibrary}
                onChangeConfig={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
                onStartPrimaryAction={() => void handleTriggerPrimaryAction()}
                onPauseQueue={handlePauseQueue}
                onResumeQueue={handleResumeQueue}
                onRetryFailedLookups={(opts) => void handleRetryFailedLookups(opts)}
                onRetagWithAudioId={(opts) => void handleRetagWithAudioId(opts)}
                onRescanReviewOnly={(opts) => void handleRescanReviewOnly(opts)}
                onBatchReviewAssign={(ids, assignment) => void handleBatchReviewAssign(ids, assignment)}
                onSetClusterDecision={handleSetClusterDecision}
                onResolveAllFuzzy={handleResolveAllFuzzy}
                onSelectDuplicateOriginal={handleSelectDuplicateOriginal}
                onSetDuplicateDecision={handleSetDuplicateDecision}
                onConfirmAllDuplicateRecommendations={handleConfirmAllDuplicateRecommendations}
                onKeepAllDuplicates={handleKeepAllDuplicates}
                onSelectTrack={handleSelectTrack}
                onRollbackJournal={() => void handleRollbackJournal()}
                onCleanupEmptyDirs={() => void handleCleanupEmptyDirs()}
                onSwitchToAdvanced={() => setViewMode('advanced')}
                onBackToSelector={() => setViewMode('selector')}
              />
            </motion.div>
          )}

          {viewMode === 'advanced' && (
            <motion.div
              key="view-advanced"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
              className="min-h-screen flex"
            >
              <Sidebar
                activeSection={activeSection}
                onSelectSection={setActiveSection}
                counts={{
                  tracks: tracks.length,
                  duplicates: evaluation.report.duplicateGroupCount,
                  openArtistConflicts: evaluation.report.openArtistConflictCount,
                  pendingReRun: pendingReRunTracks.length,
                }}
                musicDir={activeSourceLabel || config.hostMusicDir}
                mobileOpen={mobileMenuOpen}
                onCloseMobile={() => setMobileMenuOpen(false)}
                onOpenViewSelector={() => setViewMode('selector')}
              />

              <div className="flex-1 min-w-0 flex flex-col">
        <TopBar
          activeSection={activeSection}
          nextAction={nextModeAction}
          themePreference={themePreference}
          onChangeTheme={setThemePreference}
          onOpenChangelog={() => setChangelogOpen(true)}
          onTriggerPrimaryAction={() => void handleTriggerPrimaryAction()}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
        />

        <main className="flex-1 px-4 sm:px-6 lg:px-8 pt-5 pb-20 lg:py-7 max-w-[1440px] w-full mx-auto">
          {activeSection === 'library' && (
            <LibraryView
              tracks={tracks}
              trackPlans={evaluation.trackPlans}
              companions={evaluation.evaluatedCompanions}
              leftovers={evaluation.effectiveLeftovers}
              report={evaluation.report}
              config={config}
              mode1Completed={mode1Completed}
              mode2Completed={mode2Completed}
              mode3Completed={mode3Completed}
              nextAction={nextModeAction}
              queue={queue}
              journal={journal}
              cache={cache}
              backendConnected={backendConnected}
              backendUrl={backendUrl}
              backendChecking={backendChecking}
              musicDirExists={musicDirExists}
              inboxStatus={inboxStatus}
              inboxBusy={inboxBusy}
              importingFiles={importingFiles}
              importProgressLabel={importProgressLabel}
              activeSourceLabel={activeSourceLabel}
              searchQuery={searchQuery}
              activeFilter={activeFilter}
              onBackendUrlChange={setBackendUrl}
              onCheckBackend={() => void checkAndLoadBackend(backendUrl, false)}
              onStartBackendScan={() => void handleTriggerPrimaryAction()}
              onToggleInbox={(enabled) => void handleToggleInbox(enabled)}
              onTriggerInboxProcess={() => void handleTriggerInboxProcess()}
              onImportLocalFiles={(files) => void handleImportLocalFiles(files)}
              onClearLoadedLibrary={handleClearLoadedLibrary}
              onSearchChange={setSearchQuery}
              onFilterChange={setActiveFilter}
              onSelectTrack={handleSelectTrack}
              onNavigateSection={setActiveSection}
              onToggleKeepReviewInPlace={(keep) =>
                setConfig((prev) => ({ ...prev, keepReviewTracksInPlace: keep }))
              }
              onPauseQueue={handlePauseQueue}
              onResumeQueue={handleResumeQueue}
              onResumeInterrupted={() => void handleResumeInterrupted()}
              onRollbackJournal={() => void handleRollbackJournal()}
              onRetryFailedLookups={(opts) => void handleRetryFailedLookups(opts)}
              onRetagWithAudioId={(opts) => void handleRetagWithAudioId(opts)}
              onRescanReviewOnly={(opts) => void handleRescanReviewOnly(opts)}
              onBatchReviewAssign={(ids, assignment) => void handleBatchReviewAssign(ids, assignment)}
              albumBundleProposalCount={albumBundleSummary.mergeProposalCount}
              completeAlbumCount={albumBundleSummary.completeCount}
              onOpenAlbumBundler={() => setAlbumBundlerOpen(true)}
              onTriggerPendingReRun={() => void handleTriggerPrimaryAction()}
              onRescanBackend={() => void handleRescanBackend()}
              onCleanupEmptyDirs={() => void handleCleanupEmptyDirs()}
            />
          )}

          {activeSection === 'duplicates' && (
            <DuplicatesView
              duplicateGroups={evaluation.duplicateGroups}
              tracks={tracks}
              onSelectOriginal={handleSelectDuplicateOriginal}
              onSetDecision={handleSetDuplicateDecision}
              onConfirmAllRecommendations={handleConfirmAllDuplicateRecommendations}
              onKeepAllDuplicates={handleKeepAllDuplicates}
            />
          )}

          {activeSection === 'artists' && (
            <ArtistDedupeView
              clusters={evaluation.artistClusters}
              onSetClusterDecision={handleSetClusterDecision}
              onRenameCluster={handleRenameCluster}
              onResolveAllFuzzy={handleResolveAllFuzzy}
            />
          )}

          {activeSection === 'rules' && (
            <RulesAndFoldersView
              config={config}
              tracks={tracks}
              trackPlans={evaluation.trackPlans}
              companions={evaluation.evaluatedCompanions}
              onChangeConfig={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
            />
          )}

          {activeSection === 'pipeline' && (
            <PipelineAndCacheView
              config={config}
              cache={cache}
              backendConnected={backendConnected}
              onChangeConfig={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
              onClearCache={() => void handleClearCache()}
            />
          )}

          {activeSection === 'docker' && <DockerExportView config={config} />}
        </main>
      </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Track Inspector Drawer (works in both Compact and Advanced views) */}
        <TrackInspectorDrawer
          track={selectedTrack}
          plan={selectedTrackPlan}
          config={config}
          queueBusy={queue.status === 'running' || queue.status === 'paused'}
          onClose={() => setSelectedTrackId(null)}
          onSelectSource={handleSelectSource}
          onUpdateLyrics={handleUpdateLyrics}
          onApplyManualReviewAssignment={handleApplyManualReviewAssignment}
          onRetryTrackLookup={(trackId) => void handleRetryFailedLookups({ trackIds: [trackId] })}
          onRetagTrackWithAudioId={
            backendConnected
              ? (trackId) => void handleRetagWithAudioId({ scope: 'selected', trackIds: [trackId] })
              : undefined
          }
        />

        {/* Mandatory Backup Confirmation Modal before Mode 2 */}
        <BackupConfirmModal
          open={backupModalOpen}
          hostMusicDir={config.hostMusicDir}
          tracksToTagCount={
            pendingModeAfterBackup === 'rerun' ? pendingReRunTracks.length : tracksToTagInMode2
          }
          skippedConflictCount={
            pendingModeAfterBackup === 'rerun'
              ? 0
              : evaluation.report.skippedInMode2ArtistConflictCount
          }
          onCancel={() => {
            setBackupModalOpen(false);
            setPendingModeAfterBackup(null);
          }}
          onConfirm={() => void handleConfirmBackupModal()}
        />

        {/* Album Bundler & Completeness Modal */}
        <AlbumBundlerModal
          open={albumBundlerOpen}
          onClose={() => setAlbumBundlerOpen(false)}
          tracks={tracks}
          trackPlans={evaluation.trackPlans}
          backendConnected={backendConnected}
          backupConfirmed={Boolean(journal.backupConfirmedAt)}
          queueBusy={queue.status === 'running' || queue.status === 'paused'}
          onBundleAlbum={handleBundleAlbum}
          onBundleAlbumsBatch={handleBundleAlbumsBatch}
          onLookupCatalog={handleLookupAlbumCatalog}
          onDeepScanAlbums={handleDeepScanAlbums}
        />

        {/* Changelog Popup ("Was ist neu in Lydra?") */}
        <ChangelogModal open={changelogOpen} onClose={handleCloseChangelog} />

        {/* Subtle Toast Notification (positioned cleanly above Wizard dock & mobile nav) */}
        {toastMessage && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed bottom-24 left-4 right-4 sm:left-auto sm:right-6 z-50 sm:max-w-md bg-studio-elevated border border-sky-400/35 text-slate-100 px-4 py-3 rounded-xl text-xs shadow-xl"
          >
            {toastMessage}
          </div>
        )}
      </div>
    </MotionConfig>
  );
}
