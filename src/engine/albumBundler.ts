import { AudioTrack, EvaluatedTrackPlan } from '../types/lydra';
import {
  detectSpeedReverbVariants,
  normalizeTitleForMatch,
} from './classifierAndPlanner';

export interface AlbumTracklistEntry {
  position: number;
  title: string;
  durationSec: number;
}

export type AlbumCompletenessStatus = 'complete' | 'almost_complete' | 'partial' | 'unknown';

export interface AlbumCompletenessSummary {
  key: string;
  albumArtist: string;
  albumTitle: string;
  year: string;
  isCompilation: boolean;
  coverUrl: string;
  trackIds: string[];
  ownedCount: number;
  officialTrackCount: number | null;
  completionPercent: number | null;
  status: AlbumCompletenessStatus;
  missingTrackTitles: string[];
  sourceFolders: string[];
  needsBundling: boolean;
  hasReviewTracks: boolean;
  officialTracklist: AlbumTracklistEntry[];
  trackNumbersByTrackId: Record<string, string>;
}

export interface AlbumMergeProposal {
  key: string;
  albumArtist: string;
  albumTitle: string;
  year: string;
  isCompilation: boolean;
  coverUrl: string;
  trackIds: string[];
  incomingTrackIds: string[];
  sourceFolders: string[];
  sourceAlbumLabels: string[];
  ownedCount: number;
  officialTrackCount: number | null;
  completionPercent: number | null;
  isComplete: boolean;
  missingTrackTitles: string[];
  reason: string;
  officialTracklist: AlbumTracklistEntry[];
  trackNumbersByTrackId: Record<string, string>;
}

export interface AlbumBundleAnalysis {
  mergeProposals: AlbumMergeProposal[];
  completenessList: AlbumCompletenessSummary[];
  summary: {
    totalAlbums: number;
    completeCount: number;
    almostCompleteCount: number;
    partialCount: number;
    mergeProposalCount: number;
  };
}

const ALBUM_EDITION_SUFFIX_RE =
  /\s*(?:[\(\[](?:remaster(?:ed)?(?:\s+\d{4})?|(?:super\s+)?deluxe(?:\s+(?:edition|version))?|(?:\d+(?:st|nd|rd|th)\s+)?(?:expanded|special|anniversary|complete|standard|collector'?s?|digital|limited|international|bonus\s+track(?:s)?)\s*(?:edition|version)?|explicit(?:\s+version)?|clean(?:\s+version)?|disc\s*\d+|cd\s*\d+|single|ep)[\)\]]|\s*[-–—]\s*(?:single|ep|deluxe(?:\s+edition)?|remaster(?:ed)?)\s*$)/gi;

const SINGLE_EP_HINT_RE = /(?:[-–—]\s*(?:single|ep)\s*$|[\(\[]\s*(?:single|ep)\s*[\)\]]\s*$)/i;

function normalizeArtistExact(artist: string): string {
  return String(artist || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function normalizeAlbumBaseKey(album: string): string {
  const cleaned = String(album || '')
    .replace(ALBUM_EDITION_SUFFIX_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalizeTitleForMatch(cleaned || album);
}

function isProtectedNonAlbumTrack(track: AudioTrack, plan?: EvaluatedTrackPlan): boolean {
  if (plan?.classification === 'dj_remix' || plan?.isDuplicateToMove) {
    return true;
  }
  if (track.manualAssignment === 'dj_remix' || track.manualAssignment === 'duplicate') {
    return true;
  }
  const blob = [
    track.artist,
    track.title,
    track.album,
    track.originalTags?.title,
    track.fileName,
    track.sourceDir,
  ]
    .filter(Boolean)
    .join(' ');
  return detectSpeedReverbVariants(blob).length > 0;
}

function isSingleOrLooseAlbumName(album: string): boolean {
  const a = String(album || '').trim();
  if (!a) return true;
  const lower = a.toLowerCase();
  if (
    lower === 'singles & lose tracks' ||
    lower === 'singles' ||
    lower === 'unknown album' ||
    lower === 'unbekanntes album' ||
    lower === 'unbekannt'
  ) {
    return true;
  }
  return SINGLE_EP_HINT_RE.test(a);
}

interface AlbumBucket {
  key: string;
  normArtist: string;
  normBaseAlbum: string;
  albumArtist: string;
  albumTitle: string;
  year: string;
  isCompilation: boolean;
  coverUrl: string;
  tracks: AudioTrack[];
  officialTrackCount: number | null;
  officialTracklist: AlbumTracklistEntry[];
  bestReleaseScore: number;
  sourceFolders: Set<string>;
  rawAlbumNames: Set<string>;
}

function computeTracklistCompleteness(
  bucketTracks: AudioTrack[],
  officialTracklist: AlbumTracklistEntry[],
  officialTrackCount: number | null
): {
  ownedUniqueCount: number;
  effectiveOfficialCount: number | null;
  completionPercent: number | null;
  status: AlbumCompletenessStatus;
  missingTrackTitles: string[];
  trackNumbersByTrackId: Record<string, string>;
} {
  const trackNumbersByTrackId: Record<string, string> = {};
  const matchedPositions = new Set<number>();
  const matchedNormTitles = new Set<string>();

  if (officialTracklist.length > 0) {
    const byNormTitle = new Map<string, AlbumTracklistEntry>();
    for (const entry of officialTracklist) {
      const nt = normalizeTitleForMatch(entry.title);
      if (nt && !byNormTitle.has(nt)) {
        byNormTitle.set(nt, entry);
      }
    }

    for (const trk of bucketTracks) {
      const nt = normalizeTitleForMatch(trk.title || trk.fileName);
      const hit = byNormTitle.get(nt);
      if (hit) {
        matchedPositions.add(hit.position);
        matchedNormTitles.add(nt);
        trackNumbersByTrackId[trk.id] = String(hit.position).padStart(2, '0');
        continue;
      }
      // Substring fallback for titles with "(feat. ...)" differences
      let fuzzyHit: AlbumTracklistEntry | undefined;
      for (const entry of officialTracklist) {
        const entryNorm = normalizeTitleForMatch(entry.title);
        if (
          nt.length >= 3 &&
          entryNorm.length >= 3 &&
          (nt.includes(entryNorm) || entryNorm.includes(nt))
        ) {
          fuzzyHit = entry;
          break;
        }
      }
      if (fuzzyHit) {
        matchedPositions.add(fuzzyHit.position);
        matchedNormTitles.add(normalizeTitleForMatch(fuzzyHit.title));
        trackNumbersByTrackId[trk.id] = String(fuzzyHit.position).padStart(2, '0');
      } else {
        const rawPos = Number(trk.trackNumber);
        if (Number.isInteger(rawPos) && rawPos > 0) {
          matchedPositions.add(rawPos);
          trackNumbersByTrackId[trk.id] = String(rawPos).padStart(2, '0');
        }
      }
    }
  } else {
    for (const trk of bucketTracks) {
      const rawPos = Number(trk.trackNumber);
      if (Number.isInteger(rawPos) && rawPos > 0) {
        matchedPositions.add(rawPos);
        trackNumbersByTrackId[trk.id] = String(rawPos).padStart(2, '0');
      }
      const nt = normalizeTitleForMatch(trk.title || trk.fileName);
      if (nt) matchedNormTitles.add(nt);
    }
  }

  const effectiveOfficialCount =
    officialTrackCount && officialTrackCount >= 2
      ? officialTrackCount
      : officialTracklist.length >= 2
        ? officialTracklist.length
        : null;

  // Unique owned track count (deduplicated by title/position so double files don't fake completeness)
  const ownedByTitle = new Set(
    bucketTracks.map((t) => normalizeTitleForMatch(t.title || t.fileName)).filter(Boolean)
  );
  const ownedUniqueCount =
    officialTracklist.length > 0 && matchedPositions.size > 0
      ? Math.max(matchedPositions.size, Math.min(ownedByTitle.size, effectiveOfficialCount ?? ownedByTitle.size))
      : ownedByTitle.size || bucketTracks.length;

  const missingTrackTitles: string[] = [];
  if (officialTracklist.length > 0) {
    for (const entry of officialTracklist) {
      const en = normalizeTitleForMatch(entry.title);
      if (!matchedPositions.has(entry.position) && !matchedNormTitles.has(en)) {
        missingTrackTitles.push(`${String(entry.position).padStart(2, '0')} – ${entry.title}`);
      }
    }
  }

  if (!effectiveOfficialCount) {
    const seqMax = matchedPositions.size > 0 ? Math.max(...matchedPositions) : 0;
    const isGaplessSeq =
      ownedUniqueCount >= 2 &&
      seqMax === ownedUniqueCount &&
      matchedPositions.size === ownedUniqueCount &&
      Array.from({ length: seqMax }, (_, i) => i + 1).every((n) => matchedPositions.has(n));
    return {
      ownedUniqueCount,
      effectiveOfficialCount: isGaplessSeq ? ownedUniqueCount : null,
      completionPercent: isGaplessSeq ? 100 : null,
      status: isGaplessSeq ? 'complete' : 'unknown',
      missingTrackTitles: [],
      trackNumbersByTrackId,
    };
  }

  const clampedOwned = Math.min(ownedUniqueCount, effectiveOfficialCount);
  const completionPercent = Math.round((clampedOwned / effectiveOfficialCount) * 100);
  const isComplete =
    clampedOwned >= effectiveOfficialCount &&
    (officialTracklist.length < effectiveOfficialCount || missingTrackTitles.length === 0);

  const status: AlbumCompletenessStatus = isComplete
    ? 'complete'
    : completionPercent >= 75
      ? 'almost_complete'
      : 'partial';

  return {
    ownedUniqueCount: clampedOwned,
    effectiveOfficialCount,
    completionPercent: isComplete ? 100 : Math.min(99, completionPercent),
    status,
    missingTrackTitles,
    trackNumbersByTrackId,
  };
}

/**
 * Analyzes the library to:
 * 1. Detect fragmented / split albums (Single + Standard + Deluxe + loose tracks matching an album's tracklist)
 * 2. Compute album completeness (complete / almost complete / partial + missing songs)
 */
export function analyzeAlbumBundleOpportunities(
  tracks: AudioTrack[],
  trackPlans?: Map<string, EvaluatedTrackPlan>
): AlbumBundleAnalysis {
  const buckets = new Map<string, AlbumBucket>();
  const looseTracks: AudioTrack[] = [];

  for (const track of tracks) {
    const plan = trackPlans?.get(track.id);
    if (isProtectedNonAlbumTrack(track, plan)) continue;

    const rawAlbum = (track.matchedRelease?.title || track.album || '').trim();
    const rawArtist = (
      track.compilationFlag || track.matchedRelease?.isCompilation
        ? 'Various Artists'
        : track.matchedRelease?.albumArtist || track.albumArtist || track.artist || ''
    ).trim();
    const normArtist = normalizeArtistExact(rawArtist);
    const normBaseAlbum = normalizeAlbumBaseKey(rawAlbum);

    if (!normArtist || !normBaseAlbum || isSingleOrLooseAlbumName(rawAlbum)) {
      looseTracks.push(track);
      continue;
    }

    const key = `${normArtist}::${normBaseAlbum}`;
    const rel = track.matchedRelease;
    const relScore = rel ? (rel.tracklist?.length || 0) * 10 + (rel.trackCount || 0) : 0;
    const relCover = track.cover?.imageUrl || '';
    const isSingleRel = rel ? (rel.trackCount || 0) <= 1 && (rel.tracklist?.length || 0) <= 1 : false;

    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        key,
        normArtist,
        normBaseAlbum,
        albumArtist: rawArtist,
        albumTitle: rawAlbum,
        year: (rel?.year || track.year || '').slice(0, 4),
        isCompilation: Boolean(track.compilationFlag || rel?.isCompilation || normArtist === 'various artists'),
        coverUrl: relCover,
        tracks: [track],
        officialTrackCount: rel && !isSingleRel && rel.trackCount >= 2 ? rel.trackCount : null,
        officialTracklist: rel && !isSingleRel && (rel.tracklist?.length || 0) >= 2 ? [...rel.tracklist] : [],
        bestReleaseScore: !isSingleRel ? relScore : 0,
        sourceFolders: new Set([track.sourceDir || '(Stammordner)']),
        rawAlbumNames: new Set([track.album || rawAlbum].filter(Boolean)),
      });
    } else {
      existing.tracks.push(track);
      existing.sourceFolders.add(track.sourceDir || '(Stammordner)');
      if (track.album) existing.rawAlbumNames.add(track.album);
      if (rawAlbum) existing.rawAlbumNames.add(rawAlbum);
      if (!existing.coverUrl && relCover) existing.coverUrl = relCover;
      if (!existing.year && (rel?.year || track.year)) {
        existing.year = (rel?.year || track.year || '').slice(0, 4);
      }
      // Prefer fuller studio release over single/partial release
      if (rel && !isSingleRel && relScore > existing.bestReleaseScore) {
        existing.bestReleaseScore = relScore;
        existing.albumTitle = rel.title || existing.albumTitle;
        existing.albumArtist = rel.albumArtist || existing.albumArtist;
        if (rel.year) existing.year = rel.year.slice(0, 4);
        if (rel.trackCount >= 2) existing.officialTrackCount = rel.trackCount;
        if ((rel.tracklist?.length || 0) >= 2) {
          existing.officialTracklist = [...rel.tracklist];
        }
      }
    }
  }

  // Match loose tracks / singles into existing studio albums of the same artist when their title appears in the album's tracklist!
  const absorbedLooseByBucket = new Map<string, AudioTrack[]>();
  const usedLooseIds = new Set<string>();

  const candidateBuckets = Array.from(buckets.values())
    .filter((b) => b.officialTracklist.length >= 2)
    .sort((a, b) => b.tracks.length - a.tracks.length);

  for (const loose of looseTracks) {
    if (usedLooseIds.has(loose.id)) continue;
    const looseArtist = normalizeArtistExact(loose.albumArtist || loose.artist || '');
    const looseTitle = normalizeTitleForMatch(loose.title || loose.fileName);
    if (!looseArtist || !looseTitle) continue;

    for (const bucket of candidateBuckets) {
      if (bucket.normArtist !== looseArtist && !bucket.isCompilation) continue;
      const inTracklist = bucket.officialTracklist.some((entry) => {
        const en = normalizeTitleForMatch(entry.title);
        return en === looseTitle || (looseTitle.length >= 4 && en.length >= 4 && (en.includes(looseTitle) || looseTitle.includes(en)));
      });
      if (!inTracklist) continue;

      // Avoid absorbing if the bucket already owns an identical track title at the same/higher quality
      const alreadyHasTitle = bucket.tracks.some(
        (t) => normalizeTitleForMatch(t.title || t.fileName) === looseTitle
      );
      if (alreadyHasTitle) continue;

      bucket.tracks.push(loose);
      bucket.sourceFolders.add(loose.sourceDir || '(Stammordner)');
      if (loose.album) bucket.rawAlbumNames.add(loose.album);
      const list = absorbedLooseByBucket.get(bucket.key) ?? [];
      list.push(loose);
      absorbedLooseByBucket.set(bucket.key, list);
      usedLooseIds.add(loose.id);
      break;
    }
  }

  const completenessList: AlbumCompletenessSummary[] = [];
  const mergeProposals: AlbumMergeProposal[] = [];

  for (const bucket of buckets.values()) {
    const comp = computeTracklistCompleteness(
      bucket.tracks,
      bucket.officialTracklist,
      bucket.officialTrackCount
    );
    const folders = Array.from(bucket.sourceFolders);
    const hasReviewTracks = bucket.tracks.some((t) => {
      const p = trackPlans?.get(t.id);
      return (
        (t.sourceRelativePath || '').toLowerCase().startsWith('_review/') ||
        p?.classification === 'review_low_confidence' ||
        p?.classification === 'review_no_release_match'
      );
    });
    const absorbedLoose = absorbedLooseByBucket.get(bucket.key) ?? [];
    const distinctAlbumLabels = Array.from(bucket.rawAlbumNames);
    const needsBundling =
      bucket.tracks.length >= 2 &&
      (folders.length >= 2 ||
        absorbedLoose.length > 0 ||
        distinctAlbumLabels.length >= 2 ||
        hasReviewTracks);

    // Show albums with >= 2 tracks OR any album that has an official tracklist with >= 2 tracks
    if (bucket.tracks.length >= 2 || (comp.effectiveOfficialCount !== null && comp.effectiveOfficialCount >= 2)) {
      completenessList.push({
        key: bucket.key,
        albumArtist: bucket.albumArtist,
        albumTitle: bucket.albumTitle,
        year: bucket.year,
        isCompilation: bucket.isCompilation,
        coverUrl: bucket.coverUrl,
        trackIds: bucket.tracks.map((t) => t.id),
        ownedCount: comp.ownedUniqueCount,
        officialTrackCount: comp.effectiveOfficialCount,
        completionPercent: comp.completionPercent,
        status: comp.status,
        missingTrackTitles: comp.missingTrackTitles,
        sourceFolders: folders,
        needsBundling,
        hasReviewTracks,
        officialTracklist: bucket.officialTracklist,
        trackNumbersByTrackId: comp.trackNumbersByTrackId,
      });
    }

    if (needsBundling) {
      // Determine dominant existing folder so we can tell the user how many tracks are pulled in
      const folderCounts = new Map<string, number>();
      for (const trk of bucket.tracks) {
        const f = trk.sourceDir || '(Stammordner)';
        folderCounts.set(f, (folderCounts.get(f) ?? 0) + 1);
      }
      const dominantFolder = Array.from(folderCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
      const incomingTrackIds = bucket.tracks
        .filter((t) => (t.sourceDir || '(Stammordner)') !== dominantFolder || absorbedLoose.some((l) => l.id === t.id))
        .map((t) => t.id);

      const reasons: string[] = [];
      if (absorbedLoose.length > 0) {
        reasons.push(
          `${absorbedLoose.length} ${absorbedLoose.length === 1 ? 'Single/loser Track passt' : 'Singles/lose Tracks passen'} in die Album-Trackliste`
        );
      }
      if (folders.length >= 2) {
        reasons.push(`auf ${folders.length} Ordner verteilt`);
      }
      if (distinctAlbumLabels.length >= 2) {
        reasons.push(`mehrere Schreibweisen/Editionen (${distinctAlbumLabels.slice(0, 2).join(' + ')})`);
      }
      if (hasReviewTracks) {
        reasons.push('enthält Tracks aus _Review/');
      }

      mergeProposals.push({
        key: bucket.key,
        albumArtist: bucket.albumArtist,
        albumTitle: bucket.albumTitle,
        year: bucket.year,
        isCompilation: bucket.isCompilation,
        coverUrl: bucket.coverUrl,
        trackIds: bucket.tracks.map((t) => t.id),
        incomingTrackIds: incomingTrackIds.length > 0 ? incomingTrackIds : bucket.tracks.map((t) => t.id),
        sourceFolders: folders,
        sourceAlbumLabels: distinctAlbumLabels,
        ownedCount: comp.ownedUniqueCount,
        officialTrackCount: comp.effectiveOfficialCount,
        completionPercent: comp.completionPercent,
        isComplete: comp.status === 'complete',
        missingTrackTitles: comp.missingTrackTitles,
        reason: reasons.join(' · '),
        officialTracklist: bucket.officialTracklist,
        trackNumbersByTrackId: comp.trackNumbersByTrackId,
      });
    }
  }

  // Sort completeness: Complete first, then Almost Complete (highest % first), then Partial, then Unknown
  const statusRank: Record<AlbumCompletenessStatus, number> = {
    complete: 0,
    almost_complete: 1,
    partial: 2,
    unknown: 3,
  };
  completenessList.sort((a, b) => {
    if (statusRank[a.status] !== statusRank[b.status]) {
      return statusRank[a.status] - statusRank[b.status];
    }
    if ((b.completionPercent ?? -1) !== (a.completionPercent ?? -1)) {
      return (b.completionPercent ?? -1) - (a.completionPercent ?? -1);
    }
    return b.ownedCount - a.ownedCount || a.albumArtist.localeCompare(b.albumArtist, 'de');
  });

  // Sort merge proposals: complete albums first, then most tracks pulled together
  mergeProposals.sort((a, b) => {
    if (a.isComplete !== b.isComplete) return a.isComplete ? -1 : 1;
    return b.trackIds.length - a.trackIds.length || a.albumArtist.localeCompare(b.albumArtist, 'de');
  });

  const completeCount = completenessList.filter((a) => a.status === 'complete').length;
  const almostCompleteCount = completenessList.filter((a) => a.status === 'almost_complete').length;
  const partialCount = completenessList.filter((a) => a.status === 'partial').length;

  return {
    mergeProposals,
    completenessList,
    summary: {
      totalAlbums: completenessList.length,
      completeCount,
      almostCompleteCount,
      partialCount,
      mergeProposalCount: mergeProposals.length,
    },
  };
}
