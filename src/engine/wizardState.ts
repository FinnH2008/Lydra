import { AudioTrack, CompanionFile, LeftoverFile } from '../types/lydra';

export type AppViewMode = 'selector' | 'compact' | 'advanced';

export type WizardStepId = 'source' | 'analyze' | 'review' | 'tag' | 'sort';

export type WizardStepVisualState = 'completed' | 'current' | 'available' | 'attention' | 'locked';

export interface WizardStepMeta {
  id: WizardStepId;
  index: number;
  numberLabel: string;
  shortLabel: string;
  title: string;
  subtitle: string;
}

export const WIZARD_STEPS: readonly WizardStepMeta[] = [
  {
    id: 'source',
    index: 0,
    numberLabel: '01',
    shortLabel: 'Ordner',
    title: 'Musikordner einbinden',
    subtitle: 'Wähle deinen lokalen Ordner oder verbinde das Lydra Docker-Backend.',
  },
  {
    id: 'analyze',
    index: 1,
    numberLabel: '02',
    shortLabel: 'Analyse',
    title: 'Analysieren & Erkennen',
    subtitle: 'Read-Only Scan mit Codec-Prüfung, MusicBrainz-Abgleich und Zielpfad-Vorschau.',
  },
  {
    id: 'review',
    index: 2,
    numberLabel: '03',
    shortLabel: 'Prüfen',
    title: 'Konflikte & Duplikate prüfen',
    subtitle: 'Künstler-Schreibweisen bereinigen, Duplikate prüfen und Review-Tracks klären.',
  },
  {
    id: 'tag',
    index: 3,
    numberLabel: '04',
    shortLabel: 'Taggen',
    title: 'Tags, Cover & Musik-ID',
    subtitle: 'Verifizierte Metadaten, Cover-Art und Synced Lyrics sicher in die Dateien schreiben.',
  },
  {
    id: 'sort',
    index: 4,
    numberLabel: '05',
    shortLabel: 'Sortieren',
    title: 'Sortieren & Abschließen',
    subtitle: 'Atomares Verschieben in Lossless, Lossy, DJ-Remixes & _Duplikate mit Rollback-Schutz.',
  },
] as const;

export function getWizardStepIndex(step: WizardStepId): number {
  const found = WIZARD_STEPS.find((s) => s.id === step);
  return found ? found.index : 0;
}

export function getWizardStepByIndex(index: number): WizardStepId {
  const clamped = Math.max(0, Math.min(WIZARD_STEPS.length - 1, index));
  return WIZARD_STEPS[clamped].id;
}

export function getStepTransitionDirection(from: WizardStepId, to: WizardStepId): 1 | -1 {
  return getWizardStepIndex(to) >= getWizardStepIndex(from) ? 1 : -1;
}

export const VIEW_MODE_STORAGE_KEY = 'lydra:preferredViewMode';

export function loadSavedViewMode(): 'compact' | 'advanced' | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw === 'compact' || raw === 'advanced') return raw;
    return null;
  } catch {
    return null;
  }
}

export function saveViewModePreference(mode: 'compact' | 'advanced'): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / private mode errors
  }
}

/**
 * Resolves the startup view mode from URL query parameters and saved preference.
 * - `?view=compact` opens the Compact Wizard directly
 * - `?view=advanced` opens the Advanced Dashboard directly
 * - `?view=selector` forces the View Selector screen
 * - `?autostart=1` skips the selector directly to `advanced`
 * - Otherwise reuses the user's last chosen mode (`savedMode`) when available
 * - On first visit (no saved preference), shows the View Selector screen (`selector`)
 */
export function resolveInitialViewMode(
  search: string,
  savedMode: 'compact' | 'advanced' | null = null
): AppViewMode {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const viewParam = (params.get('view') ?? '').trim().toLowerCase();
  if (viewParam === 'compact') return 'compact';
  if (viewParam === 'advanced') return 'advanced';
  if (viewParam === 'selector') return 'selector';
  if (params.get('autostart') === '1' || params.get('autostart') === 'true') {
    return 'advanced';
  }
  if (savedMode === 'compact' || savedMode === 'advanced') {
    return savedMode;
  }
  return 'selector';
}

export interface WizardProgressInput {
  currentStep: WizardStepId;
  tracksCount: number;
  mode1Completed: boolean;
  mode2Completed: boolean;
  mode3Completed: boolean;
  openArtistConflicts: number;
  duplicateGroupCount: number;
  reviewCount: number;
  queueRunningOrPaused: boolean;
  backendConnected: boolean;
}

export interface WizardProgressState {
  stepStates: Record<WizardStepId, WizardStepVisualState>;
  canNavigateTo: Record<WizardStepId, boolean>;
  canGoNext: boolean;
  canGoPrev: boolean;
  nextStep: WizardStepId | null;
  prevStep: WizardStepId | null;
  nextBlockedReason: string | null;
  completionPercent: number;
}

export function computeWizardProgress(input: WizardProgressInput): WizardProgressState {
  const hasTracks = input.tracksCount > 0;
  const canStartAnalyze = hasTracks || input.backendConnected;
  const currentIndex = getWizardStepIndex(input.currentStep);

  const canNavigateTo: Record<WizardStepId, boolean> = {
    source: true,
    analyze: canStartAnalyze,
    review: hasTracks,
    tag: hasTracks,
    sort: hasTracks,
  };

  const stepStates: Record<WizardStepId, WizardStepVisualState> = {
    source:
      input.currentStep === 'source'
        ? 'current'
        : canStartAnalyze
          ? 'completed'
          : 'available',
    analyze:
      input.currentStep === 'analyze'
        ? 'current'
        : !canStartAnalyze
          ? 'locked'
          : input.mode1Completed
            ? 'completed'
            : 'available',
    review:
      input.currentStep === 'review'
        ? 'current'
        : !hasTracks
          ? 'locked'
          : input.openArtistConflicts > 0
            ? 'attention'
            : input.mode2Completed || input.mode3Completed
              ? 'completed'
              : 'available',
    tag:
      input.currentStep === 'tag'
        ? 'current'
        : !hasTracks
          ? 'locked'
          : input.mode2Completed || input.mode3Completed
            ? 'completed'
            : 'available',
    sort:
      input.currentStep === 'sort'
        ? 'current'
        : !hasTracks
          ? 'locked'
          : input.mode3Completed
            ? 'completed'
            : 'available',
  };

  const prevStep = currentIndex > 0 ? getWizardStepByIndex(currentIndex - 1) : null;
  const nextStep =
    currentIndex < WIZARD_STEPS.length - 1 ? getWizardStepByIndex(currentIndex + 1) : null;

  let nextBlockedReason: string | null = null;
  if (nextStep) {
    if (input.currentStep === 'source' && !canStartAnalyze) {
      nextBlockedReason = 'Bitte zuerst einen Musikordner einbinden oder ein Backend verbinden.';
    } else if (input.currentStep === 'analyze' && !hasTracks) {
      nextBlockedReason = 'Bitte zuerst die Bibliothek scannen und analysieren.';
    } else if (input.queueRunningOrPaused) {
      nextBlockedReason = 'Bitte warten oder pausieren, bis der laufende Vorgang beendet ist.';
    }
  }

  const canGoPrev = prevStep !== null && !input.queueRunningOrPaused;
  const canGoNext = nextStep !== null && nextBlockedReason === null;

  let milestones = 0;
  if (hasTracks) milestones += 1;
  if (input.mode1Completed) milestones += 1;
  if (hasTracks && input.openArtistConflicts === 0 && input.mode1Completed) milestones += 1;
  if (input.mode2Completed) milestones += 1;
  if (input.mode3Completed) milestones += 1;

  const completionPercent = Math.round((milestones / WIZARD_STEPS.length) * 100);

  return {
    stepStates,
    canNavigateTo,
    canGoNext,
    canGoPrev,
    nextStep,
    prevStep,
    nextBlockedReason,
    completionPercent,
  };
}

/**
 * Deterministic sample library strictly for testing the Wizard / UI preview
 * when no local folder or Docker container is attached yet.
 */
export function createDemoLibrarySample(): {
  rootFolderName: string;
  tracks: AudioTrack[];
  companions: CompanionFile[];
  leftovers: LeftoverFile[];
} {
  const ramRelease = {
    releaseId: 'rel-ram-2013',
    title: 'Random Access Memories',
    albumArtist: 'Daft Punk',
    year: '2013',
    country: 'XW',
    format: 'Digital Media',
    trackCount: 13,
    isCompilation: false,
    isRemixAlbum: false,
    matchScore: 0.98,
    tracklist: [
      { position: 8, title: 'Get Lucky (feat. Pharrell Williams)', durationSec: 369 },
    ],
  };

  const afterHoursRelease = {
    releaseId: 'rel-after-hours',
    title: 'After Hours',
    albumArtist: 'The Weeknd',
    year: '2020',
    country: 'US',
    format: 'Digital Media',
    trackCount: 14,
    isCompilation: false,
    isRemixAlbum: false,
    matchScore: 0.96,
    tracklist: [
      { position: 9, title: 'Blinding Lights', durationSec: 200 },
      { position: 11, title: 'Save Your Tears', durationSec: 215 },
    ],
  };

  const tracks: AudioTrack[] = [
    {
      id: 'demo-1',
      sourceRelativePath: 'Unsorted/Daft Punk - Random Access Memories/08 Get Lucky.flac',
      sourceDir: 'Unsorted/Daft Punk - Random Access Memories',
      fileName: '08 Get Lucky.flac',
      extension: '.flac',
      codec: 'flac',
      sizeBytes: 38_420_000,
      mtimeIso: '2024-03-10T10:00:00Z',
      durationSec: 369,
      bitrateKbps: 1_680,
      sampleRateHz: 88_200,
      bitDepth: 24,
      spectralCutoffKhz: null,
      spectralWarningOnly: false,
      originalTags: {
        artist: 'Daft Punk',
        albumArtist: 'Daft Punk',
        title: 'Get Lucky (feat. Pharrell Williams)',
        album: 'Random Access Memories',
        year: '2013',
        trackNumber: '08',
        genre: 'Electronic',
        key: 'F#m',
        bpm: 116,
        compilation: false,
      },
      albumArtist: 'Daft Punk',
      artist: 'Daft Punk',
      title: 'Get Lucky (feat. Pharrell Williams)',
      album: 'Random Access Memories',
      year: '2013',
      trackNumber: '08',
      genre: 'Electronic',
      isrc: 'USQX91300108',
      compilationFlag: false,
      mbRecordingId: 'mb-demo-get-lucky',
      mbArtistId: '056e4f3e-d505-4dad-8ec1-d04f521cbb56',
      acoustidId: 'acoustid-demo-01',
      acoustidConfidence: 0.98,
      activeSource: 'musicbrainz',
      sourceCandidates: [],
      cachedLookup: true,
      matchedRelease: ramRelease,
      availableReleases: [ramRelease],
      inMatchedReleaseTracklist: true,
      matchedReleaseTrackPos: 8,
      isRemixAlbumTrack: false,
      detachedFromAlbum: false,
      detachReason: null,
      musicalKey: 'F#m',
      camelotKey: '11A',
      bpm: 116,
      replayGainDb: -6.4,
      cover: {
        status: 'existing',
        source: 'Eingebettet',
        resolution: '1200×1200',
        sizeKb: 312,
        embeddedBefore: true,
        fallbackGradient: 'from-sky-500/30 to-slate-900',
      },
      lyrics: {
        status: 'synced',
        source: 'LRCLIB',
        syncedLrc: '[00:32.10] Like the legend of the phoenix\n[00:36.40] All ends with beginnings',
        plainText: 'Like the legend of the phoenix\nAll ends with beginnings',
      },
      isLooseFile: false,
      manualAssignment: 'none',
      manualReleaseId: null,
      pendingReRunTagAndMove: false,
      status: 'pending',
      taggedAt: null,
      movedToPath: null,
      skippedInMode2Reason: null,
    },
    {
      id: 'demo-2',
      sourceRelativePath: 'Unsorted/Daft Punk - Get Lucky (MP3 Backup).mp3',
      sourceDir: 'Unsorted',
      fileName: 'Daft Punk - Get Lucky (MP3 Backup).mp3',
      extension: '.mp3',
      codec: 'mp3',
      sizeBytes: 8_910_000,
      mtimeIso: '2024-03-11T12:00:00Z',
      durationSec: 369,
      bitrateKbps: 192,
      sampleRateHz: 44_100,
      bitDepth: null,
      spectralCutoffKhz: null,
      spectralWarningOnly: false,
      originalTags: {
        artist: 'Daft Punk',
        albumArtist: 'Daft Punk',
        title: 'Get Lucky (feat. Pharrell Williams)',
        album: 'Random Access Memories',
        year: '2013',
        trackNumber: '08',
        genre: 'Electronic',
        key: 'F#m',
        bpm: 116,
        compilation: false,
      },
      albumArtist: 'Daft Punk',
      artist: 'Daft Punk',
      title: 'Get Lucky (feat. Pharrell Williams)',
      album: 'Random Access Memories',
      year: '2013',
      trackNumber: '08',
      genre: 'Electronic',
      isrc: 'USQX91300108',
      compilationFlag: false,
      mbRecordingId: 'mb-demo-get-lucky',
      mbArtistId: '056e4f3e-d505-4dad-8ec1-d04f521cbb56',
      acoustidId: 'acoustid-demo-01',
      acoustidConfidence: 0.95,
      activeSource: 'musicbrainz',
      sourceCandidates: [],
      cachedLookup: true,
      matchedRelease: ramRelease,
      availableReleases: [ramRelease],
      inMatchedReleaseTracklist: true,
      matchedReleaseTrackPos: 8,
      isRemixAlbumTrack: false,
      detachedFromAlbum: false,
      detachReason: null,
      musicalKey: 'F#m',
      camelotKey: '11A',
      bpm: 116,
      replayGainDb: -6.1,
      cover: {
        status: 'missing',
        source: 'Keine',
        resolution: '0×0',
        sizeKb: 0,
        embeddedBefore: false,
        fallbackGradient: 'from-slate-700/40 to-slate-900',
      },
      lyrics: { status: 'missing', source: 'Keine', syncedLrc: '', plainText: '' },
      isLooseFile: true,
      manualAssignment: 'none',
      manualReleaseId: null,
      pendingReRunTagAndMove: false,
      status: 'pending',
      taggedAt: null,
      movedToPath: null,
      skippedInMode2Reason: null,
    },
    {
      id: 'demo-3',
      sourceRelativePath: 'Unsorted/The Weeknd - Blinding Lights.m4a',
      sourceDir: 'Unsorted',
      fileName: 'The Weeknd - Blinding Lights.m4a',
      extension: '.m4a',
      codec: 'alac',
      sizeBytes: 27_150_000,
      mtimeIso: '2024-04-02T09:00:00Z',
      durationSec: 200,
      bitrateKbps: 1_080,
      sampleRateHz: 44_100,
      bitDepth: 16,
      spectralCutoffKhz: null,
      spectralWarningOnly: false,
      originalTags: {
        artist: 'The Weeknd',
        albumArtist: 'The Weeknd',
        title: 'Blinding Lights',
        album: 'After Hours',
        year: '2020',
        trackNumber: '09',
        genre: 'Synth-Pop',
        key: 'Fm',
        bpm: 171,
        compilation: false,
      },
      albumArtist: 'The Weeknd',
      artist: 'The Weeknd',
      title: 'Blinding Lights',
      album: 'After Hours',
      year: '2020',
      trackNumber: '09',
      genre: 'Synth-Pop',
      isrc: 'USUG11904206',
      compilationFlag: false,
      mbRecordingId: 'mb-demo-blinding-lights',
      mbArtistId: null,
      acoustidId: null,
      acoustidConfidence: 0.96,
      activeSource: 'musicbrainz',
      sourceCandidates: [],
      cachedLookup: true,
      matchedRelease: afterHoursRelease,
      availableReleases: [afterHoursRelease],
      inMatchedReleaseTracklist: true,
      matchedReleaseTrackPos: 9,
      isRemixAlbumTrack: false,
      detachedFromAlbum: false,
      detachReason: null,
      musicalKey: 'Fm',
      camelotKey: '4A',
      bpm: 171,
      replayGainDb: -7.2,
      cover: {
        status: 'existing',
        source: 'Eingebettet',
        resolution: '1000×1000',
        sizeKb: 248,
        embeddedBefore: true,
        fallbackGradient: 'from-rose-500/30 to-slate-900',
      },
      lyrics: {
        status: 'synced',
        source: 'LRCLIB',
        syncedLrc: '[00:27.00] I been tryna call\n[00:30.20] I been on my own for long enough',
        plainText: 'I been tryna call\nI been on my own for long enough',
      },
      isLooseFile: false,
      manualAssignment: 'none',
      manualReleaseId: null,
      pendingReRunTagAndMove: false,
      status: 'pending',
      taggedAt: null,
      movedToPath: null,
      skippedInMode2Reason: null,
    },
    {
      id: 'demo-4',
      sourceRelativePath: 'Unsorted/The Weekend - Save Your Tears.mp3',
      sourceDir: 'Unsorted',
      fileName: 'The Weekend - Save Your Tears.mp3',
      extension: '.mp3',
      codec: 'mp3',
      sizeBytes: 8_640_000,
      mtimeIso: '2024-04-02T09:15:00Z',
      durationSec: 215,
      bitrateKbps: 320,
      sampleRateHz: 44_100,
      bitDepth: null,
      spectralCutoffKhz: null,
      spectralWarningOnly: false,
      originalTags: {
        artist: 'The Weekend',
        albumArtist: 'The Weekend',
        title: 'Save Your Tears',
        album: 'After Hours',
        year: '2020',
        trackNumber: '11',
        genre: 'Synth-Pop',
        key: 'C',
        bpm: 118,
        compilation: false,
      },
      albumArtist: 'The Weekend',
      artist: 'The Weekend',
      title: 'Save Your Tears',
      album: 'After Hours',
      year: '2020',
      trackNumber: '11',
      genre: 'Synth-Pop',
      isrc: 'USUG12000658',
      compilationFlag: false,
      mbRecordingId: 'mb-demo-save-your-tears',
      mbArtistId: null,
      acoustidId: null,
      acoustidConfidence: 0.93,
      activeSource: 'musicbrainz',
      sourceCandidates: [],
      cachedLookup: true,
      matchedRelease: afterHoursRelease,
      availableReleases: [afterHoursRelease],
      inMatchedReleaseTracklist: true,
      matchedReleaseTrackPos: 11,
      isRemixAlbumTrack: false,
      detachedFromAlbum: false,
      detachReason: null,
      musicalKey: 'C',
      camelotKey: '8B',
      bpm: 118,
      replayGainDb: -6.8,
      cover: {
        status: 'existing',
        source: 'Eingebettet',
        resolution: '1000×1000',
        sizeKb: 220,
        embeddedBefore: true,
        fallbackGradient: 'from-rose-500/30 to-slate-900',
      },
      lyrics: { status: 'missing', source: 'Keine', syncedLrc: '', plainText: '' },
      isLooseFile: false,
      manualAssignment: 'none',
      manualReleaseId: null,
      pendingReRunTagAndMove: false,
      status: 'pending',
      taggedAt: null,
      movedToPath: null,
      skippedInMode2Reason: null,
    },
    {
      id: 'demo-5',
      sourceRelativePath: 'Club Edits/Dua Lipa - Levitating (DJ Extended Club Bootleg).mp3',
      sourceDir: 'Club Edits',
      fileName: 'Dua Lipa - Levitating (DJ Extended Club Bootleg).mp3',
      extension: '.mp3',
      codec: 'mp3',
      sizeBytes: 12_300_000,
      mtimeIso: '2024-05-01T21:00:00Z',
      durationSec: 312,
      bitrateKbps: 320,
      sampleRateHz: 44_100,
      bitDepth: null,
      spectralCutoffKhz: null,
      spectralWarningOnly: false,
      originalTags: {
        artist: 'Dua Lipa',
        albumArtist: 'Dua Lipa',
        title: 'Levitating (DJ Extended Club Bootleg)',
        album: 'Club Edits 2024',
        year: '2024',
        trackNumber: '01',
        genre: 'Club / Dance',
        key: 'Bm',
        bpm: 124,
        compilation: false,
      },
      albumArtist: 'Dua Lipa',
      artist: 'Dua Lipa',
      title: 'Levitating (DJ Extended Club Bootleg)',
      album: 'Club Edits 2024',
      year: '2024',
      trackNumber: '01',
      genre: 'Club / Dance',
      isrc: '',
      compilationFlag: false,
      mbRecordingId: null,
      mbArtistId: null,
      acoustidId: null,
      acoustidConfidence: 0.42,
      activeSource: 'musicbrainz',
      sourceCandidates: [],
      cachedLookup: false,
      matchedRelease: null,
      availableReleases: [],
      inMatchedReleaseTracklist: false,
      matchedReleaseTrackPos: null,
      isRemixAlbumTrack: false,
      detachedFromAlbum: false,
      detachReason: null,
      musicalKey: 'Bm',
      camelotKey: '10A',
      bpm: 124,
      replayGainDb: -5.9,
      cover: {
        status: 'missing',
        source: 'Keine',
        resolution: '0×0',
        sizeKb: 0,
        embeddedBefore: false,
        fallbackGradient: 'from-emerald-500/30 to-slate-900',
      },
      lyrics: { status: 'instrumental', source: 'Keine', syncedLrc: '', plainText: '' },
      isLooseFile: true,
      manualAssignment: 'none',
      manualReleaseId: null,
      pendingReRunTagAndMove: false,
      status: 'pending',
      taggedAt: null,
      movedToPath: null,
      skippedInMode2Reason: null,
    },
    {
      id: 'demo-6',
      sourceRelativePath: 'Unsorted/Track_04_Unknown_Rip.flac',
      sourceDir: 'Unsorted',
      fileName: 'Track_04_Unknown_Rip.flac',
      extension: '.flac',
      codec: 'flac',
      sizeBytes: 24_800_000,
      mtimeIso: '2024-05-12T15:30:00Z',
      durationSec: 231,
      bitrateKbps: 912,
      sampleRateHz: 44_100,
      bitDepth: 16,
      spectralCutoffKhz: null,
      spectralWarningOnly: false,
      originalTags: {
        artist: 'Unbekannt',
        albumArtist: '',
        title: 'Track_04_Unknown_Rip',
        album: '',
        year: '',
        trackNumber: '',
        genre: '',
        key: '',
        bpm: null,
        compilation: false,
      },
      albumArtist: '',
      artist: 'Unbekannt',
      title: 'Track_04_Unknown_Rip',
      album: '',
      year: '',
      trackNumber: '',
      genre: '',
      isrc: '',
      compilationFlag: false,
      mbRecordingId: null,
      mbArtistId: null,
      acoustidId: null,
      acoustidConfidence: 0.31,
      activeSource: 'musicbrainz',
      sourceCandidates: [],
      cachedLookup: false,
      matchedRelease: null,
      availableReleases: [],
      inMatchedReleaseTracklist: false,
      matchedReleaseTrackPos: null,
      isRemixAlbumTrack: false,
      detachedFromAlbum: false,
      detachReason: null,
      musicalKey: '',
      camelotKey: '',
      bpm: null,
      replayGainDb: null,
      cover: {
        status: 'missing',
        source: 'Keine',
        resolution: '0×0',
        sizeKb: 0,
        embeddedBefore: false,
        fallbackGradient: 'from-amber-500/30 to-slate-900',
      },
      lyrics: { status: 'missing', source: 'Keine', syncedLrc: '', plainText: '' },
      isLooseFile: true,
      manualAssignment: 'none',
      manualReleaseId: null,
      pendingReRunTagAndMove: false,
      status: 'pending',
      taggedAt: null,
      movedToPath: null,
      skippedInMode2Reason: null,
    },
  ];

  const companions: CompanionFile[] = [
    {
      id: 'demo-comp-1',
      sourceRelativePath: 'Unsorted/Daft Punk - Random Access Memories/cover.jpg',
      sourceDir: 'Unsorted/Daft Punk - Random Access Memories',
      fileName: 'cover.jpg',
      extension: '.jpg',
      sizeBytes: 318_000,
      albumKey: 'daft punk|random access memories',
      targetPath: null,
      moved: false,
    },
  ];

  const leftovers: LeftoverFile[] = [];

  return {
    rootFolderName: 'Beispiel-Musikbibliothek',
    tracks,
    companions,
    leftovers,
  };
}
