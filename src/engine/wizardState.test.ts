import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateLibraryPlan } from './classifierAndPlanner';
import {
  deriveAccentScale,
  getContrastForeground,
  getThemePreset,
  isValidHexColor,
  THEME_PRESETS,
} from './theme';
import { DEFAULT_CONFIG } from '../types/lydra';
import {
  computeWizardProgress,
  createDemoLibrarySample,
  getStepTransitionDirection,
  getWizardStepIndex,
  resolveInitialViewMode,
  WIZARD_STEPS,
} from './wizardState';

test('resolveInitialViewMode defaults to selector, reuses saved preference, and honors query params', () => {
  assert.equal(resolveInitialViewMode(''), 'selector');
  assert.equal(resolveInitialViewMode('?foo=bar'), 'selector');
  assert.equal(resolveInitialViewMode('', 'compact'), 'compact');
  assert.equal(resolveInitialViewMode('', 'advanced'), 'advanced');
  assert.equal(resolveInitialViewMode('?view=selector', 'advanced'), 'selector');
  assert.equal(resolveInitialViewMode('?autostart=1'), 'advanced');
  assert.equal(resolveInitialViewMode('?autostart=true'), 'advanced');
  assert.equal(resolveInitialViewMode('?view=compact', 'advanced'), 'compact');
  assert.equal(resolveInitialViewMode('?view=advanced', 'compact'), 'advanced');
  assert.equal(resolveInitialViewMode('?view=compact&autostart=1'), 'compact');
});

test('wizard step ordering and transition direction work symmetrically', () => {
  assert.equal(WIZARD_STEPS.length, 5);
  assert.equal(getWizardStepIndex('source'), 0);
  assert.equal(getWizardStepIndex('sort'), 4);
  assert.equal(getStepTransitionDirection('source', 'analyze'), 1);
  assert.equal(getStepTransitionDirection('review', 'sort'), 1);
  assert.equal(getStepTransitionDirection('sort', 'review'), -1);
  assert.equal(getStepTransitionDirection('analyze', 'source'), -1);
});

test('computeWizardProgress blocks advancing from source when no tracks are loaded', () => {
  const progress = computeWizardProgress({
    currentStep: 'source',
    tracksCount: 0,
    mode1Completed: false,
    mode2Completed: false,
    mode3Completed: false,
    openArtistConflicts: 0,
    duplicateGroupCount: 0,
    reviewCount: 0,
    queueRunningOrPaused: false,
    backendConnected: false,
  });

  assert.equal(progress.canGoNext, false);
  assert.equal(progress.canGoPrev, false);
  assert.ok(progress.nextBlockedReason);
  assert.equal(progress.stepStates.source, 'current');
  assert.equal(progress.stepStates.analyze, 'locked');
  assert.equal(progress.canNavigateTo.analyze, false);
  assert.equal(progress.completionPercent, 0);
});

test('computeWizardProgress unlocks analyze step when Docker backend is connected with 0 tracks yet', () => {
  const onSource = computeWizardProgress({
    currentStep: 'source',
    tracksCount: 0,
    mode1Completed: false,
    mode2Completed: false,
    mode3Completed: false,
    openArtistConflicts: 0,
    duplicateGroupCount: 0,
    reviewCount: 0,
    queueRunningOrPaused: false,
    backendConnected: true,
  });

  assert.equal(onSource.canGoNext, true);
  assert.equal(onSource.canNavigateTo.analyze, true);
  assert.equal(onSource.canNavigateTo.review, false);
  assert.equal(onSource.stepStates.analyze, 'available');

  const onAnalyze = computeWizardProgress({
    currentStep: 'analyze',
    tracksCount: 0,
    mode1Completed: false,
    mode2Completed: false,
    mode3Completed: false,
    openArtistConflicts: 0,
    duplicateGroupCount: 0,
    reviewCount: 0,
    queueRunningOrPaused: false,
    backendConnected: true,
  });

  assert.equal(onAnalyze.canGoNext, false);
  assert.ok(onAnalyze.nextBlockedReason);
});

test('computeWizardProgress unlocks steps once tracks are loaded and flags open conflicts', () => {
  const progress = computeWizardProgress({
    currentStep: 'analyze',
    tracksCount: 6,
    mode1Completed: true,
    mode2Completed: false,
    mode3Completed: false,
    openArtistConflicts: 1,
    duplicateGroupCount: 1,
    reviewCount: 1,
    queueRunningOrPaused: false,
    backendConnected: true,
  });

  assert.equal(progress.canGoPrev, true);
  assert.equal(progress.canGoNext, true);
  assert.equal(progress.prevStep, 'source');
  assert.equal(progress.nextStep, 'review');
  assert.equal(progress.stepStates.source, 'completed');
  assert.equal(progress.stepStates.analyze, 'current');
  assert.equal(progress.stepStates.review, 'attention');
  assert.equal(progress.completionPercent, 40);
});

test('computeWizardProgress blocks navigation while queue is actively running', () => {
  const progress = computeWizardProgress({
    currentStep: 'tag',
    tracksCount: 10,
    mode1Completed: true,
    mode2Completed: false,
    mode3Completed: false,
    openArtistConflicts: 0,
    duplicateGroupCount: 0,
    reviewCount: 0,
    queueRunningOrPaused: true,
    backendConnected: true,
  });

  assert.equal(progress.canGoNext, false);
  assert.equal(progress.canGoPrev, false);
  assert.ok(progress.nextBlockedReason);
});

test('createDemoLibrarySample exercises lossless, lossy, remix, duplicate, artist conflict, and review rules', () => {
  const sample = createDemoLibrarySample();
  assert.equal(sample.tracks.length, 6);

  const plan = evaluateLibraryPlan(
    sample.tracks,
    sample.companions,
    sample.leftovers,
    DEFAULT_CONFIG,
    { decisions: {}, renamedCanonical: {} },
    { decisions: {}, selectedOriginals: {} }
  );

  assert.ok(plan.report.losslessCount >= 2, 'should contain FLAC and ALAC lossless tracks');
  assert.ok(plan.report.djRemixCount >= 1, 'should detect DJ remix');
  assert.ok(plan.report.duplicateGroupCount >= 1, 'should detect duplicate Get Lucky pair');
  assert.ok(plan.report.openArtistConflictCount >= 1, 'should detect The Weeknd vs The Weekend conflict');
  assert.ok(
    plan.report.reviewLosslessCount + plan.report.reviewLossyCount >= 1,
    'should route unmatched unknown rip to review'
  );
});

test('theme presets include Hi-Fi Gold & Studio Light and derive readable contrast for custom accents', () => {
  assert.ok(THEME_PRESETS.length >= 6);
  const gold = getThemePreset('hifi-gold');
  assert.equal(gold.id, 'hifi-gold');
  assert.equal(gold.isLight, false);

  const light = getThemePreset('studio-light');
  assert.equal(light.isLight, true);

  assert.equal(isValidHexColor('#EAB338'), true);
  assert.equal(isValidHexColor('not-a-color'), false);

  // Bright gold needs dark text; deep navy needs white text
  assert.equal(getContrastForeground('#EAB338'), '#090B10');
  assert.equal(getContrastForeground('#1D4ED8'), '#FFFFFF');

  const derived = deriveAccentScale('#EAB338', false);
  assert.equal(derived.sky400, '#EAB338');
  assert.equal(derived.onAccent, '#090B10');
});

test('changelog popup triggers on unseen or older versions and stays hidden after marking seen', async () => {
  const { APP_VERSION, CHANGELOG_RELEASES, shouldShowChangelogPopup } = await import('./changelog');
  assert.ok(CHANGELOG_RELEASES.length >= 2);
  assert.equal(CHANGELOG_RELEASES[0].version, APP_VERSION);
  assert.ok(CHANGELOG_RELEASES[0].items.length >= 3);
  assert.equal(shouldShowChangelogPopup(null), true);
  assert.equal(shouldShowChangelogPopup('1.3.0'), true);
  assert.equal(shouldShowChangelogPopup(APP_VERSION), false);

  const { normalizeBackendInbox } = await import('./apiClient');
  const norm = normalizeBackendInbox({
    enabled: true,
    folderName: 'New Musik',
    folderPath: '/music/New Musik',
    exists: true,
    watching: true,
    processing: false,
    pendingCount: 0,
    pollIntervalSec: 10,
    totalImportedCount: 2,
    recentImports: [
      {
        fileName: '08 - Get Lucky.flac',
        artist: 'Daft Punk',
        title: 'Get Lucky',
        classification: 'album_track',
        targetPath: 'Lossless/Daft Punk/2013 - Random Access Memories/08 - Get Lucky.flac',
        timestampIso: '2026-12-01T12:00:00Z',
      },
    ],
  });
  assert.ok(norm);
  assert.equal(norm.folderName, 'New Musik');
  assert.equal(norm.totalImportedCount, 2);
  assert.equal(norm.recentImports.length, 1);
  assert.equal(norm.recentImports[0].classification, 'album_track');
});

test('EtaTracker estimates realistic throughput and formatEta shows calm German labels', async () => {
  const { EtaTracker, formatEta } = await import('./eta');
  const tracker = new EtaTracker(0.25);
  assert.equal(tracker.estimate(50), 0);
  let eta = 0;
  for (const rem of [54, 53, 52, 51, 50]) {
    eta = tracker.recordDurationSec(3.5, rem);
  }
  assert.ok(eta >= 165 && eta <= 185, `Expected ~175s, got ${eta}s`);
  assert.equal(formatEta(0, true), 'berechne …');
  assert.equal(formatEta(0, false), '0 s');
  assert.equal(formatEta(42, true), '42 s');
  assert.equal(formatEta(135, true), '2 Min. 15 s');
  assert.equal(formatEta(745, true), '12 Min.');
  assert.equal(formatEta(5100, true), '1 Std. 25 Min.');
});
