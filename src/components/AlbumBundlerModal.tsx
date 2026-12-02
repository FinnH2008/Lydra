import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Disc3,
  FolderKanban,
  Layers,
  Loader2,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  AlbumCompletenessStatus,
  AlbumCompletenessSummary,
  AlbumMergeProposal,
  AlbumTracklistEntry,
  analyzeAlbumBundleOpportunities,
} from '../engine/albumBundler';
import { AudioTrack, EvaluatedTrackPlan } from '../types/lydra';

export interface BundleAlbumPayload {
  trackIds: string[];
  albumTitle: string;
  albumArtist: string;
  year?: string;
  coverUrl?: string;
  isCompilation?: boolean;
  officialTrackCount?: number;
  officialTracklist?: AlbumTracklistEntry[];
  trackNumbersByTrackId?: Record<string, string>;
  applyNow: boolean;
}

export interface CatalogLookupResult {
  found: boolean;
  bundle?: {
    provider?: string;
    coverUrl?: string;
    year?: string;
    genre?: string;
    release?: {
      releaseId?: string;
      title?: string;
      albumArtist?: string;
      year?: string;
      trackCount?: number;
      isCompilation?: boolean;
      tracklist?: AlbumTracklistEntry[];
    };
  } | null;
}

interface AlbumBundlerModalProps {
  open: boolean;
  onClose: () => void;
  tracks: AudioTrack[];
  trackPlans: Map<string, EvaluatedTrackPlan>;
  backendConnected: boolean;
  backupConfirmed: boolean;
  queueBusy: boolean;
  onBundleAlbum: (payload: BundleAlbumPayload) => Promise<boolean>;
  onBundleAlbumsBatch?: (payloads: BundleAlbumPayload[]) => Promise<boolean>;
  onLookupCatalog?: (artist: string, album: string, expectedTrackCount: number) => Promise<CatalogLookupResult>;
  onDeepScanAlbums?: () => Promise<void>;
  initialTab?: 'proposals' | 'completeness' | 'create';
}

export function AlbumBundlerModal({
  open,
  onClose,
  tracks,
  trackPlans,
  backendConnected,
  backupConfirmed,
  queueBusy,
  onBundleAlbum,
  onBundleAlbumsBatch,
  onLookupCatalog,
  onDeepScanAlbums,
  initialTab,
}: AlbumBundlerModalProps) {
  const analysis = useMemo(
    () => analyzeAlbumBundleOpportunities(tracks, trackPlans),
    [tracks, trackPlans]
  );

  const [activeTab, setActiveTab] = useState<'proposals' | 'completeness' | 'create'>(
    initialTab ?? (analysis.mergeProposals.length > 0 ? 'proposals' : 'completeness')
  );
  const [completenessFilter, setCompletenessFilter] = useState<'all' | AlbumCompletenessStatus>('complete');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedMissingKey, setExpandedMissingKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Manual create tab state
  const [manualFilter, setManualFilter] = useState<'loose' | 'review' | 'all'>('loose');
  const [manualSearch, setManualSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [albumTitle, setAlbumTitle] = useState('');
  const [albumArtist, setAlbumArtist] = useState('');
  const [albumYear, setAlbumYear] = useState('');
  const [albumCoverUrl, setAlbumCoverUrl] = useState('');
  const [isCompilation, setIsCompilation] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogStatus, setCatalogStatus] = useState<string | null>(null);
  const [catalogTracklist, setCatalogTracklist] = useState<AlbumTracklistEntry[]>([]);
  const [catalogTrackCount, setCatalogTrackCount] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    if (initialTab) {
      setActiveTab(initialTab);
    } else if (analysis.mergeProposals.length > 0) {
      setActiveTab('proposals');
    } else {
      setActiveTab('completeness');
    }
    if (analysis.summary.completeCount === 0) {
      setCompletenessFilter('all');
    } else {
      setCompletenessFilter('complete');
    }
  }, [open, initialTab, analysis.mergeProposals.length, analysis.summary.completeCount]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  const filteredCompleteness = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return analysis.completenessList.filter((item) => {
      if (completenessFilter !== 'all' && item.status !== completenessFilter) return false;
      if (!q) return true;
      return (
        item.albumArtist.toLowerCase().includes(q) ||
        item.albumTitle.toLowerCase().includes(q) ||
        item.year.includes(q)
      );
    });
  }, [analysis.completenessList, completenessFilter, searchQuery]);

  const manualCandidates = useMemo(() => {
    const q = manualSearch.trim().toLowerCase();
    return tracks
      .filter((t) => {
        const plan = trackPlans.get(t.id);
        if (plan?.isDuplicateToMove) return false;
        if (manualFilter === 'review') {
          const isRev =
            (t.sourceRelativePath || '').toLowerCase().startsWith('_review/') ||
            plan?.classification === 'review_low_confidence' ||
            plan?.classification === 'review_no_release_match';
          if (!isRev) return false;
        } else if (manualFilter === 'loose') {
          const alb = (t.album || '').trim().toLowerCase();
          const isLoose =
            !alb ||
            alb.includes('single') ||
            alb === 'singles & lose tracks' ||
            (t.matchedRelease?.trackCount ?? 0) <= 1 ||
            (t.sourceRelativePath || '').toLowerCase().startsWith('_review/');
          if (!isLoose) return false;
        }
        if (!q) return true;
        return (
          (t.artist || '').toLowerCase().includes(q) ||
          (t.title || '').toLowerCase().includes(q) ||
          (t.album || '').toLowerCase().includes(q) ||
          (t.fileName || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 120);
  }, [tracks, trackPlans, manualFilter, manualSearch]);

  if (!open) return null;

  const submitPayloads = async (payloads: BundleAlbumPayload[], key: string) => {
    setBusyKey(key);
    try {
      if (backendConnected && onBundleAlbumsBatch) {
        const ok = await onBundleAlbumsBatch(payloads);
        if (ok) onClose();
        return;
      }
      for (const p of payloads) {
        const ok = await onBundleAlbum(p);
        if (!ok) break;
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleApplyProposal = async (proposal: AlbumMergeProposal) => {
    await submitPayloads(
      [
        {
          trackIds: proposal.trackIds,
          albumTitle: proposal.albumTitle,
          albumArtist: proposal.albumArtist,
          year: proposal.year,
          coverUrl: proposal.coverUrl || undefined,
          isCompilation: proposal.isCompilation,
          officialTrackCount: proposal.officialTrackCount ?? undefined,
          officialTracklist:
            proposal.officialTracklist.length > 0 ? proposal.officialTracklist : undefined,
          trackNumbersByTrackId: proposal.trackNumbersByTrackId,
          applyNow: backendConnected && backupConfirmed,
        },
      ],
      proposal.key
    );
  };

  const handleApplyCompletenessBundle = async (item: AlbumCompletenessSummary) => {
    await submitPayloads(
      [
        {
          trackIds: item.trackIds,
          albumTitle: item.albumTitle,
          albumArtist: item.albumArtist,
          year: item.year,
          coverUrl: item.coverUrl || undefined,
          isCompilation: item.isCompilation,
          officialTrackCount: item.officialTrackCount ?? undefined,
          officialTracklist: item.officialTracklist.length > 0 ? item.officialTracklist : undefined,
          trackNumbersByTrackId: item.trackNumbersByTrackId,
          applyNow: backendConnected && backupConfirmed,
        },
      ],
      item.key
    );
  };

  const handleApplyAllProposals = async () => {
    const allPayloads: BundleAlbumPayload[] = analysis.mergeProposals.map((prop) => ({
      trackIds: prop.trackIds,
      albumTitle: prop.albumTitle,
      albumArtist: prop.albumArtist,
      year: prop.year,
      coverUrl: prop.coverUrl || undefined,
      isCompilation: prop.isCompilation,
      officialTrackCount: prop.officialTrackCount ?? undefined,
      officialTracklist: prop.officialTracklist.length > 0 ? prop.officialTracklist : undefined,
      trackNumbersByTrackId: prop.trackNumbersByTrackId,
      applyNow: backendConnected && backupConfirmed,
    }));
    await submitPayloads(allPayloads, '__all__');
  };

  const toggleTrackSelection = (track: AudioTrack) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(track.id)) {
        next.delete(track.id);
      } else {
        next.add(track.id);
        if (!albumArtist && (track.albumArtist || track.artist)) {
          setAlbumArtist(track.albumArtist || track.artist);
        }
        if (!albumTitle && track.album && track.album.toLowerCase() !== 'singles & lose tracks') {
          setAlbumTitle(track.album);
        }
        if (!albumYear && track.year) {
          setAlbumYear(track.year.slice(0, 4));
        }
      }
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = manualCandidates.every((t) => next.has(t.id));
      if (allSelected) {
        for (const t of manualCandidates) next.delete(t.id);
      } else {
        for (const t of manualCandidates) next.add(t.id);
        const first = manualCandidates[0];
        if (first && !albumArtist && (first.albumArtist || first.artist)) {
          setAlbumArtist(first.albumArtist || first.artist);
        }
      }
      return next;
    });
  };

  const handleCatalogLookup = async () => {
    if (!onLookupCatalog || !albumTitle.trim()) return;
    setCatalogLoading(true);
    setCatalogStatus(null);
    try {
      const res = await onLookupCatalog(
        isCompilation ? 'Various Artists' : albumArtist.trim(),
        albumTitle.trim(),
        selectedIds.size
      );
      if (res.found && res.bundle?.release) {
        const rel = res.bundle.release;
        if (rel.title) setAlbumTitle(rel.title);
        if (rel.albumArtist && !isCompilation) setAlbumArtist(rel.albumArtist);
        if (rel.year || res.bundle.year) setAlbumYear((rel.year || res.bundle.year || '').slice(0, 4));
        if (res.bundle.coverUrl) setAlbumCoverUrl(res.bundle.coverUrl);
        if (Array.isArray(rel.tracklist)) setCatalogTracklist(rel.tracklist);
        if (rel.trackCount) setCatalogTrackCount(rel.trackCount);
        setCatalogStatus(
          `Gefunden (${res.bundle.provider === 'deezer' ? 'Deezer' : 'Apple Music / iTunes'}): ${rel.trackCount ?? rel.tracklist?.length ?? 0} Tracks${res.bundle.coverUrl ? ' + Cover' : ''}`
        );
      } else {
        setCatalogStatus('Kein passendes Katalog-Album gefunden — eigene Angaben werden verwendet.');
      }
    } finally {
      setCatalogLoading(false);
    }
  };

  const handleCreateManualAlbum = async () => {
    if (selectedIds.size === 0 || !albumTitle.trim() || (!isCompilation && !albumArtist.trim())) {
      return;
    }
    const payload: BundleAlbumPayload = {
      trackIds: Array.from(selectedIds),
      albumTitle: albumTitle.trim(),
      albumArtist: isCompilation ? 'Various Artists' : albumArtist.trim(),
      year: albumYear.trim() || undefined,
      coverUrl: albumCoverUrl.trim() || undefined,
      isCompilation,
      officialTrackCount: catalogTrackCount,
      officialTracklist: catalogTracklist.length > 0 ? catalogTracklist : undefined,
      applyNow: backendConnected && backupConfirmed,
    };
    setBusyKey('__manual__');
    try {
      const ok =
        backendConnected && onBundleAlbumsBatch
          ? await onBundleAlbumsBatch([payload])
          : await onBundleAlbum(payload);
      if (ok) {
        setSelectedIds(new Set());
        setAlbumTitle('');
        setAlbumArtist('');
        setAlbumYear('');
        setAlbumCoverUrl('');
        setCatalogTracklist([]);
        setCatalogTrackCount(undefined);
        setCatalogStatus(null);
        if (backendConnected && onBundleAlbumsBatch) {
          onClose();
        }
      }
    } finally {
      setBusyKey(null);
    }
  };

  const renderCompletenessBadge = (
    status: AlbumCompletenessStatus,
    owned: number,
    official: number | null,
    percent: number | null
  ) => {
    if (status === 'complete') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-mono text-[11px] font-semibold tabular-nums">
          <CheckCircle2 className="h-3 w-3 shrink-0" />
          Vollständig · {owned}/{official}
        </span>
      );
    }
    if (status === 'almost_complete') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-500/15 border border-sky-500/35 text-sky-300 font-mono text-[11px] font-medium tabular-nums">
          Fast vollständig · {owned}/{official} ({percent}%)
        </span>
      );
    }
    if (status === 'partial') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/12 border border-amber-500/30 text-amber-300 font-mono text-[11px] tabular-nums">
          {owned}/{official} Tracks ({percent}%)
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-studio-bg border border-studio-border text-slate-400 font-mono text-[11px] tabular-nums">
        {owned} Tracks
      </span>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Alben bündeln, erstellen und Vollständigkeit prüfen"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-4xl h-[92vh] sm:h-[85vh] bg-studio-surface border border-studio-border sm:rounded-2xl rounded-t-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3.5 sm:px-6 sm:py-4 border-b border-studio-border flex flex-col sm:flex-row sm:items-start justify-between gap-2.5 bg-studio-bg/60 shrink-0">
          <div className="flex items-start justify-between gap-2 min-w-0 flex-1">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <FolderKanban className="h-5 w-5 text-sky-400 shrink-0" />
                <h2 className="font-display text-base sm:text-lg font-semibold text-slate-100">
                  Alben bündeln &amp; Vollständigkeit
                </h2>
                <span className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 tabular-nums">
                  {analysis.summary.completeCount} vollständig
                </span>
                {analysis.summary.mergeProposalCount > 0 && (
                  <span className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 tabular-nums">
                    {analysis.summary.mergeProposalCount} Vorschläge
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Führt verstreute Singles, Deluxe-Editionen &amp; Review-Tracks zusammen, zeigt vollständige Alben und erstellt eigene Alben.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Schließen"
              className="sm:hidden h-9 w-9 rounded-xl border border-studio-border bg-studio-bg text-slate-400 hover:text-slate-100 inline-flex items-center justify-center shrink-0 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {backendConnected && onDeepScanAlbums && (
              <button
                type="button"
                disabled={queueBusy || busyKey !== null}
                onClick={async () => {
                  setBusyKey('__deepscan__');
                  try {
                    await onDeepScanAlbums();
                    onClose();
                  } finally {
                    setBusyKey(null);
                  }
                }}
                className="w-full sm:w-auto min-h-[40px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl border border-sky-400/40 bg-sky-400/12 text-sky-200 text-xs font-semibold hover:bg-sky-400/20 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                title="Lädt fehlende Katalog-Tracklisten & Tracknummern für alle Alben nach (mit Live-Fortschritt & ETA)"
              >
                {busyKey === '__deepscan__' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                <span>Deep-Scan (Katalog)</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Schließen"
              className="hidden sm:inline-flex h-9 w-9 rounded-xl border border-studio-border bg-studio-bg text-slate-400 hover:text-slate-100 hover:border-slate-500 items-center justify-center shrink-0 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Backup Mode Banner */}
        {backendConnected && !backupConfirmed && (
          <div className="px-4 sm:px-6 py-2 bg-amber-500/10 border-b border-amber-500/25 flex items-center gap-2 text-xs text-amber-200 shrink-0">
            <AlertCircle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
            <span>
              Backup noch nicht bestätigt: Bündelungen werden sicher als Plan gespeichert — erst nach Backup-Bestätigung werden Dateien getaggt &amp; verschoben.
            </span>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="px-4 sm:px-6 pt-3 pb-0 border-b border-studio-border flex items-center gap-1.5 overflow-x-auto shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('proposals')}
            className={`min-h-[40px] px-3 sm:px-4 py-2 text-xs sm:text-sm font-medium rounded-t-xl border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 cursor-pointer ${
              activeTab === 'proposals'
                ? 'border-sky-400 text-sky-300 bg-sky-400/10'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Layers className="h-3.5 w-3.5 shrink-0" />
            <span>Bündeln ({analysis.mergeProposals.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('completeness')}
            className={`min-h-[40px] px-3 sm:px-4 py-2 text-xs sm:text-sm font-medium rounded-t-xl border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 cursor-pointer ${
              activeTab === 'completeness'
                ? 'border-emerald-400 text-emerald-300 bg-emerald-400/10'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>
              Vollständigkeit ({analysis.summary.completeCount}/{analysis.summary.totalAlbums})
            </span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('create')}
            className={`min-h-[40px] px-3 sm:px-4 py-2 text-xs sm:text-sm font-medium rounded-t-xl border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 cursor-pointer ${
              activeTab === 'create'
                ? 'border-sky-400 text-sky-300 bg-sky-400/10'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>Album erstellen</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {/* TAB 1: MERGE PROPOSALS */}
          {activeTab === 'proposals' && (
            <>
              {analysis.mergeProposals.length === 0 ? (
                <div className="py-12 text-center space-y-3">
                  <CheckCircle2 className="h-10 w-10 text-emerald-400 mx-auto" />
                  <h3 className="text-base font-semibold text-slate-100">
                    Keine zerrissenen Alben gefunden
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-400 max-w-md mx-auto">
                    Alle erkannten Alben liegen bereits sauber zusammen. Im Tab „Vollständigkeit“ siehst du deine vollständigen Alben, oder du kannst unter „Album erstellen“ manuell ein Album zusammenstellen.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setActiveTab('completeness')}
                      className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-400 text-slate-950 text-xs font-semibold hover:bg-emerald-300 cursor-pointer"
                    >
                      Vollständige Alben ansehen ({analysis.summary.completeCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('create')}
                      className="min-h-[40px] px-4 py-2 rounded-xl border border-studio-border bg-studio-bg text-slate-200 text-xs font-medium hover:border-sky-400/50 cursor-pointer"
                    >
                      Eigenes Album erstellen
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3.5 rounded-xl bg-studio-bg border border-studio-border">
                    <div className="text-xs text-slate-300">
                      <span className="font-semibold text-slate-100">
                        {analysis.mergeProposals.length} zerrissene{' '}
                        {analysis.mergeProposals.length === 1 ? 'Album-Gruppe' : 'Album-Gruppen'}
                      </span>{' '}
                      können zu sauberen Studio-Alben zusammengeführt werden.
                    </div>
                    <button
                      type="button"
                      disabled={queueBusy || busyKey !== null}
                      onClick={() => void handleApplyAllProposals()}
                      className="w-full sm:w-auto min-h-[42px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-400 text-slate-950 text-xs font-semibold hover:bg-emerald-300 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                    >
                      {busyKey === '__all__' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {backendConnected && backupConfirmed
                          ? `Alle ${analysis.mergeProposals.length} jetzt bündeln`
                          : `Alle ${analysis.mergeProposals.length} als Plan übernehmen`}
                      </span>
                    </button>
                  </div>

                  <div className="space-y-2.5">
                    {analysis.mergeProposals.map((prop) => {
                      const isMissingExpanded = expandedMissingKey === prop.key;
                      return (
                        <div
                          key={prop.key}
                          className="rounded-xl bg-studio-bg border border-studio-border p-3.5 sm:p-4 space-y-2.5"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="flex items-start gap-3 min-w-0">
                              {prop.coverUrl ? (
                                <img
                                  src={prop.coverUrl}
                                  alt={prop.albumTitle}
                                  className="h-12 w-12 rounded-lg object-cover border border-studio-border shrink-0"
                                />
                              ) : (
                                <div className="h-12 w-12 rounded-lg bg-studio-surface border border-studio-border flex items-center justify-center shrink-0">
                                  <Disc3 className="h-5 w-5 text-sky-400" />
                                </div>
                              )}
                              <div className="min-w-0 space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm font-semibold text-slate-100 truncate">
                                    {prop.albumArtist} — {prop.albumTitle}
                                  </span>
                                  {prop.year && (
                                    <span className="font-mono text-[11px] text-slate-400">
                                      ({prop.year})
                                    </span>
                                  )}
                                  {renderCompletenessBadge(
                                    prop.isComplete
                                      ? 'complete'
                                      : (prop.completionPercent ?? 0) >= 75
                                        ? 'almost_complete'
                                        : prop.officialTrackCount
                                          ? 'partial'
                                          : 'unknown',
                                    prop.ownedCount,
                                    prop.officialTrackCount,
                                    prop.completionPercent
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-400">
                                  {prop.trackIds.length} Tracks gesamt · {prop.reason}
                                </div>
                              </div>
                            </div>

                            <button
                              type="button"
                              disabled={queueBusy || busyKey !== null}
                              onClick={() => void handleApplyProposal(prop)}
                              className="w-full sm:w-auto min-h-[42px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-400 text-slate-950 text-xs font-semibold hover:bg-sky-300 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              {busyKey === prop.key ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Layers className="h-3.5 w-3.5" />
                              )}
                              <span>
                                {backendConnected && backupConfirmed
                                  ? 'Jetzt bündeln'
                                  : 'Als Plan bündeln'}
                              </span>
                            </button>
                          </div>

                          {prop.missingTrackTitles.length > 0 && (
                            <div className="pt-1 border-t border-studio-border/60">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedMissingKey(isMissingExpanded ? null : prop.key)
                                }
                                className="text-[11px] text-slate-400 hover:text-sky-300 inline-flex items-center gap-1 cursor-pointer"
                              >
                                <ChevronDown
                                  className={`h-3.5 w-3.5 transition-transform ${
                                    isMissingExpanded ? 'rotate-180' : ''
                                  }`}
                                />
                                <span>
                                  {prop.missingTrackTitles.length} fehlende{' '}
                                  {prop.missingTrackTitles.length === 1 ? 'Track' : 'Tracks'} aus offizieller Trackliste anzeigen
                                </span>
                              </button>
                              {isMissingExpanded && (
                                <div className="mt-2 flex flex-wrap gap-1.5">
                                  {prop.missingTrackTitles.map((t) => (
                                    <span
                                      key={t}
                                      className="text-[11px] px-2 py-0.5 rounded-md bg-studio-surface border border-studio-border text-slate-300"
                                    >
                                      {t}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}

          {/* TAB 2: COMPLETENESS OVERVIEW */}
          {activeTab === 'completeness' && (
            <>
              {/* Filter Pills + Search */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ['complete', `Vollständig (${analysis.summary.completeCount})`],
                      ['almost_complete', `Fast vollständig (${analysis.summary.almostCompleteCount})`],
                      ['partial', `Unvollständig (${analysis.summary.partialCount})`],
                      ['all', `Alle (${analysis.summary.totalAlbums})`],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setCompletenessFilter(id)}
                      className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                        completenessFilter === id
                          ? id === 'complete'
                            ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200'
                            : 'bg-sky-400/20 border-sky-400/50 text-sky-200'
                          : 'bg-studio-bg border-studio-border text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="relative w-full sm:w-64">
                  <Search className="h-3.5 w-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Künstler oder Album filtern …"
                    className="w-full min-h-[38px] pl-8 pr-3 py-1.5 rounded-xl bg-studio-bg border border-studio-border text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60"
                  />
                </div>
              </div>

              {filteredCompleteness.length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <Disc3 className="h-8 w-8 text-slate-600 mx-auto" />
                  <p className="text-sm text-slate-300">
                    Keine Alben für diesen Filter gefunden.
                  </p>
                  {completenessFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setCompletenessFilter('all')}
                      className="text-xs text-sky-400 hover:text-sky-300 cursor-pointer"
                    >
                      Alle {analysis.summary.totalAlbums} Alben anzeigen
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {filteredCompleteness.map((alb) => {
                    const isMissingExpanded = expandedMissingKey === `comp-${alb.key}`;
                    return (
                      <div
                        key={alb.key}
                        className={`rounded-xl bg-studio-bg border p-3.5 sm:p-4 space-y-2.5 ${
                          alb.status === 'complete'
                            ? 'border-emerald-500/30'
                            : 'border-studio-border'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="flex items-start gap-3 min-w-0">
                            {alb.coverUrl ? (
                              <img
                                src={alb.coverUrl}
                                alt={alb.albumTitle}
                                className="h-12 w-12 rounded-lg object-cover border border-studio-border shrink-0"
                              />
                            ) : (
                              <div className="h-12 w-12 rounded-lg bg-studio-surface border border-studio-border flex items-center justify-center shrink-0">
                                <Disc3
                                  className={`h-5 w-5 ${
                                    alb.status === 'complete' ? 'text-emerald-400' : 'text-slate-400'
                                  }`}
                                />
                              </div>
                            )}
                            <div className="min-w-0 space-y-1 flex-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-sm font-semibold text-slate-100 truncate">
                                  {alb.albumArtist} — {alb.albumTitle}
                                </span>
                                {alb.year && (
                                  <span className="font-mono text-[11px] text-slate-400">
                                    ({alb.year})
                                  </span>
                                )}
                                {renderCompletenessBadge(
                                  alb.status,
                                  alb.ownedCount,
                                  alb.officialTrackCount,
                                  alb.completionPercent
                                )}
                              </div>

                              {/* Progress Bar when officialTrackCount is known */}
                              {alb.completionPercent !== null && (
                                <div className="w-full max-w-xs h-1.5 rounded-full bg-studio-surface overflow-hidden">
                                  <div
                                    className={`h-full rounded-full transition-all ${
                                      alb.status === 'complete'
                                        ? 'bg-emerald-400'
                                        : alb.status === 'almost_complete'
                                          ? 'bg-sky-400'
                                          : 'bg-amber-400'
                                    }`}
                                    style={{ width: `${alb.completionPercent}%` }}
                                  />
                                </div>
                              )}

                              <div className="text-[11px] text-slate-400">
                                {alb.needsBundling
                                  ? `Verteilt auf ${alb.sourceFolders.length} Ordner${alb.hasReviewTracks ? ' (inkl. _Review/)' : ''} — bereit zum Bündeln`
                                  : `Sauber in 1 Ordner (${alb.sourceFolders[0]})`}
                              </div>
                            </div>
                          </div>

                          {alb.needsBundling ? (
                            <button
                              type="button"
                              disabled={queueBusy || busyKey !== null}
                              onClick={() => void handleApplyCompletenessBundle(alb)}
                              className={`w-full sm:w-auto min-h-[42px] sm:min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer ${
                                alb.status === 'complete'
                                  ? 'bg-emerald-400 text-slate-950 hover:bg-emerald-300'
                                  : 'bg-sky-400 text-slate-950 hover:bg-sky-300'
                              }`}
                            >
                              {busyKey === alb.key ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Layers className="h-3.5 w-3.5" />
                              )}
                              <span>
                                {alb.status === 'complete' ? 'Vollständiges Album bündeln' : 'Sauber bündeln'}
                              </span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-xs text-emerald-400/90 font-medium shrink-0">
                              <Check className="h-3.5 w-3.5" />
                              Gebündelt
                            </span>
                          )}
                        </div>

                        {alb.missingTrackTitles.length > 0 && (
                          <div className="pt-1 border-t border-studio-border/60">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedMissingKey(isMissingExpanded ? null : `comp-${alb.key}`)
                              }
                              className="text-[11px] text-slate-400 hover:text-sky-300 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <ChevronDown
                                className={`h-3.5 w-3.5 transition-transform ${
                                  isMissingExpanded ? 'rotate-180' : ''
                                }`}
                              />
                              <span>
                                Es {alb.missingTrackTitles.length === 1 ? 'fehlt 1 Track' : `fehlen ${alb.missingTrackTitles.length} Tracks`} zur Vollständigkeit
                              </span>
                            </button>
                            {isMissingExpanded && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {alb.missingTrackTitles.map((t) => (
                                  <span
                                    key={t}
                                    className="text-[11px] px-2 py-0.5 rounded-md bg-studio-surface border border-studio-border text-slate-300"
                                  >
                                    {t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* TAB 3: MANUAL ALBUM CREATION */}
          {activeTab === 'create' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Left: Album Metadata Form */}
              <div className="lg:col-span-5 space-y-3 rounded-xl bg-studio-bg border border-studio-border p-4 h-fit">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100">
                    Ziel-Album festlegen
                  </h3>
                  <span className="font-mono text-[11px] text-sky-300 tabular-nums">
                    {selectedIds.size} gewählt
                  </span>
                </div>

                <div className="space-y-2.5">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Album-Name *
                    </label>
                    <input
                      type="text"
                      value={albumTitle}
                      onChange={(e) => setAlbumTitle(e.target.value)}
                      placeholder="z. B. Scoring the End of the World"
                      className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-studio-surface border border-studio-border text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Album-Künstler *
                    </label>
                    <input
                      type="text"
                      value={isCompilation ? 'Various Artists' : albumArtist}
                      disabled={isCompilation}
                      onChange={(e) => setAlbumArtist(e.target.value)}
                      placeholder="z. B. Motionless in White"
                      className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-studio-surface border border-studio-border text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60 disabled:opacity-60"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        Jahr (optional)
                      </label>
                      <input
                        type="text"
                        maxLength={4}
                        value={albumYear}
                        onChange={(e) => setAlbumYear(e.target.value.replace(/[^0-9]/g, ''))}
                        placeholder="2022"
                        className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-studio-surface border border-studio-border text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60"
                      />
                    </div>
                    <label className="flex items-center gap-2 pt-5 text-xs text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={isCompilation}
                        onChange={(e) => setIsCompilation(e.target.checked)}
                        className="h-4 w-4 rounded border-studio-border bg-studio-surface text-sky-400"
                      />
                      <span>Compilation / Sampler</span>
                    </label>
                  </div>

                  {backendConnected && onLookupCatalog && (
                    <button
                      type="button"
                      disabled={catalogLoading || !albumTitle.trim()}
                      onClick={() => void handleCatalogLookup()}
                      className="w-full min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-sky-400/40 bg-sky-400/10 text-sky-200 text-xs font-medium hover:bg-sky-400/20 disabled:opacity-50 cursor-pointer"
                    >
                      {catalogLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Search className="h-3.5 w-3.5" />
                      )}
                      <span>Im Katalog suchen (Trackliste &amp; Cover laden)</span>
                    </button>
                  )}

                  {catalogStatus && (
                    <p className="text-[11px] text-sky-300/90 leading-relaxed">
                      {catalogStatus}
                    </p>
                  )}

                  {albumCoverUrl && (
                    <div className="flex items-center gap-2.5 p-2 rounded-xl bg-studio-surface border border-studio-border">
                      <img
                        src={albumCoverUrl}
                        alt="Album-Cover"
                        className="h-10 w-10 rounded-lg object-cover shrink-0"
                      />
                      <span className="text-[11px] text-slate-300 truncate">
                        Offizielles Cover wird eingebettet
                      </span>
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={
                      queueBusy ||
                      busyKey !== null ||
                      selectedIds.size === 0 ||
                      !albumTitle.trim() ||
                      (!isCompilation && !albumArtist.trim())
                    }
                    onClick={() => void handleCreateManualAlbum()}
                    className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-400 text-slate-950 text-xs sm:text-sm font-semibold hover:bg-emerald-300 disabled:opacity-45 cursor-pointer"
                  >
                    {busyKey === '__manual__' ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <FolderKanban className="h-4 w-4" />
                    )}
                    <span>
                      {backendConnected && backupConfirmed
                        ? `Album erstellen & einsortieren (${selectedIds.size})`
                        : `Als Album-Plan speichern (${selectedIds.size})`}
                    </span>
                  </button>
                </div>
              </div>

              {/* Right: Selectable Tracks */}
              <div className="lg:col-span-7 space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    {(
                      [
                        ['loose', 'Lose / Singles'],
                        ['review', 'Aus _Review'],
                        ['all', 'Alle Tracks'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setManualFilter(id)}
                        className={`min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-medium border cursor-pointer ${
                          manualFilter === id
                            ? 'bg-sky-400/20 border-sky-400/50 text-sky-200'
                            : 'bg-studio-bg border-studio-border text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleSelectAllFiltered}
                    className="text-[11px] text-sky-400 hover:text-sky-300 font-medium self-start sm:self-center cursor-pointer"
                  >
                    Alle sichtbaren ({manualCandidates.length}) an-/abwählen
                  </button>
                </div>

                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={manualSearch}
                    onChange={(e) => setManualSearch(e.target.value)}
                    placeholder="Tracks suchen (Künstler, Titel, Ordner) …"
                    className="w-full min-h-[38px] pl-8 pr-3 py-1.5 rounded-xl bg-studio-bg border border-studio-border text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60"
                  />
                </div>

                <div className="max-h-[44vh] overflow-y-auto rounded-xl border border-studio-border bg-studio-bg divide-y divide-studio-border/60">
                  {manualCandidates.length === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-400">
                      Keine passenden Tracks gefunden — Filter oben auf „Alle Tracks“ umstellen.
                    </div>
                  ) : (
                    manualCandidates.map((track) => {
                      const checked = selectedIds.has(track.id);
                      return (
                        <button
                          key={track.id}
                          type="button"
                          onClick={() => toggleTrackSelection(track)}
                          className={`w-full px-3 py-2.5 text-left flex items-center gap-3 transition-colors cursor-pointer ${
                            checked ? 'bg-sky-400/12' : 'hover:bg-studio-surface/70'
                          }`}
                        >
                          <span
                            className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 ${
                              checked
                                ? 'bg-sky-400 border-sky-400 text-slate-950'
                                : 'border-slate-600 bg-studio-surface'
                            }`}
                          >
                            {checked && <Check className="h-3 w-3 stroke-[3]" />}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium text-slate-100 truncate">
                              {track.artist || 'Unbekannt'} — {track.title || track.fileName}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate">
                              {track.album || 'Kein Album'} · {track.sourceDir || '(Stammordner)'}
                            </div>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
