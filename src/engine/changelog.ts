export const APP_VERSION = '1.5.1';
export const CHANGELOG_STORAGE_KEY = 'lydra:lastSeenChangelogVersion';

export type ChangelogCategory = 'feature' | 'improvement' | 'fix';

export interface ChangelogItem {
  category: ChangelogCategory;
  title: string;
  description: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  title: string;
  summary: string;
  items: ChangelogItem[];
}

export const CHANGELOG_RELEASES: ChangelogRelease[] = [
  {
    version: '1.5.1',
    date: 'Neu',
    title: 'Alben bündeln & Vollständigkeit, gemerkte Ansicht & schnellere Musik-ID',
    summary:
      'Erkennt zerrissene Alben automatisch, zeigt direkt alle vollständigen Alben (inkl. fehlender Tracks bei fast vollständigen Alben), erlaubt eigenes Album-Erstellen per Katalog-Suche und merkt sich deine gewählte Ansicht.',
    items: [
      {
        category: 'feature',
        title: 'Button „Alben bündeln & Vollständigkeit“ (Desktop & Handy)',
        description:
          'Erkennt verstreute Singles, Deluxe-Editionen und Review-Tracks desselben Albums und bündelt sie per 1-Klick inkl. offizieller Tracknummern, Cover und Rollback-Journal in einen gemeinsamen Ordner.',
      },
      {
        category: 'feature',
        title: 'Vollständige Alben auf einen Blick + eigenes Album erstellen',
        description:
          'Neuer Tab „Vollständigkeit“ zeigt sofort alle vollständigen (100 %), fast vollständigen (≥ 75 %, inkl. fehlender Songtitel) und unvollständigen Alben. Unter „Album erstellen“ lassen sich beliebige Tracks per Katalogsuche oder manuell zu einem neuen Album bündeln.',
      },
      {
        category: 'fix',
        title: 'Gewählte Ansicht wird dauerhaft gespeichert',
        description:
          'Lydra merkt sich deine Entscheidung zwischen Kompakt-Assistent und Vollansicht im Browser — der Auswahlbildschirm erscheint nicht mehr bei jedem Neuladen.',
      },
      {
        category: 'improvement',
        title: 'Schnellere Musik-ID & Ordnernamen-Fallback für ungetaggte Alben',
        description:
          '„_Review mit Musik-ID“ überspringt nach einem vollständigen Shazam-Treffer langsame MusicBrainz-Text-Fallbacks, rettet Geschwister-Tracks im Album-Ordner und ignoriert bereits manuell bestätigte Tracks. Album-First erkennt jetzt auch Album-Ordner ohne ID3-Album-Tag über den Ordnernamen.',
      },
    ],
  },
  {
    version: '1.5.0',
    date: 'Vorherig',
    title: 'Album-First Turbo-Engine, parallele Worker & 1-Klick Review-Sortierung',
    summary:
      'Bis zu 15× schnellere Phase-1-Analyse dank Album-First Vorauflösung, 4 parallelen Workern, parallelen Fallbacks, realistischer Zeitprognose und 1-Klick „Scannen & einsortieren“ direkt aus _Review/.',
    items: [
      {
        category: 'feature',
        title: 'Album-First Turbo-Engine (1 Abfrage pro Album statt pro Song)',
        description:
          'Album-Ordner mit ≥ 2 Tracks werden jetzt vorab mit einer einzigen Katalog-Abfrage (Apple Music / iTunes + Deezer-Fallback) aufgelöst und alle Songs in < 1 ms lokal gegen die vollständige Trackliste verifiziert — spart ~90 % der Einzel-API-Aufrufe bei striktem Slowed/Reverb-Schutz.',
      },
      {
        category: 'improvement',
        title: '4 parallele Analyse-Worker, parallele Cover/Lyrics & 12 s Shazam-Snippet',
        description:
          'Phase 1, Review-Scan und „New Musik“ arbeiten jetzt mit 4 parallelen Workern, parallelen Deezer + Apple Music Fallbacks, parallelem Cover/Lyrics-Abruf (überspringt Cover-Download bei eingebettetem Cover) sowie einem 12-Sekunden-Snippet für ShazamIO statt Voll-Upload.',
      },
      {
        category: 'feature',
        title: '1-Klick „Scannen & einsortieren“ im Review-Panel',
        description:
          'Bei bestätigtem Backup können neu erkannte _Review/-Tracks nach dem schnellen Review-Scan direkt automatisch getaggt und atomar in die Bibliothek einsortiert werden — inkl. vollständigem Rollback-Journal, .lrc-Mitnahme und Handy-Ansicht.',
      },
      {
        category: 'improvement',
        title: 'Einheitliche Album-Kontext-Rettung in „New Musik“ & realistische Restzeit',
        description:
          'Auch der Drop-Ordner „New Musik“ nutzt jetzt Album-First + Album-Kontext-Rettung für hineingezogene Alben. Die ETA misst den echten pausenbereinigten Durchsatz (EWMA) und skaliert dank adaptiver Speicherung sauber für große Bibliotheken.',
      },
    ],
  },
  {
    version: '1.4.1',
    date: 'Vorherig',
    title: 'Schneller Review-Scan, Apple Music-Fallback & Erkennungs-Fixes',
    summary:
      'Deutlich weniger Fehl-Reviews bei bekannten Studio-Alben (z. B. Rock/Metal/Pop) plus blitzschnelles Nach-Scannen einzelner Review-Tracks oder Gruppen — ohne Komplett-Scan.',
    items: [
      {
        category: 'feature',
        title: 'Schneller Review-Only-Scan & Gruppen-Aktionen',
        description:
          'Mit „Nur Review neu scannen“ prüft Lydra gezielt nur Dateien in _Review/ oder ohne sicheren Treffer erneut (inkl. frischer Datei-Tags). Review-Tracks werden jetzt nach Künstler/Album gruppiert mit 1-Klick-Buttons für „Neu scannen“, „Als Album“ und „Als DJ-Remix“.',
      },
      {
        category: 'fix',
        title: 'MusicBrainz- & Deezer-Fallback repariert (inkl. Lucene-Sonderzeichen)',
        description:
          'Titel mit Sonderzeichen (z. B. „</c0de>“, „B.F.B.T.G.: Corpse Nation“) brechen MusicBrainz-Abfragen nicht mehr ab. Wenn die strikte Suche nur unpassende Treffer liefert, läuft der bereinigte Fallback jetzt zuverlässig weiter.',
      },
      {
        category: 'improvement',
        title: 'Apple Music / iTunes-Fallback & ShazamIO als später Fallback',
        description:
          'Zusätzliche kostenlose Katalog-Erkennung über Apple Music / iTunes (inkl. 1200×1200 px Cover, Tracknummer & Genre). ShazamIO läuft erst nach MusicBrainz, Discogs, Deezer & iTunes, um Rate-Limits zu vermeiden.',
      },
      {
        category: 'improvement',
        title: 'Album-Kontext-Rettung & Dateinamen-Parser',
        description:
          'Wenn ≥ 50 % (mind. 2 Tracks) eines Album-Ordners sicher erkannt wurden, bleiben kompatible Geschwister-Tracks im Album statt in _Review/. Fehlende Tags werden automatisch aus Dateinamen wie „01 - Artist - Titel“ ergänzt.',
      },
    ],
  },
  {
    version: '1.4.0',
    date: 'Vorherig',
    title: 'Drop-Ordner „New Musik“, Slowed & Reverb-Schutz & Studio-Themes',
    summary:
      'Neue Musik einfach in den Ordner „New Musik“ ziehen — Lydra erkennt, taggt und sortiert sie vollautomatisch im Hintergrund.',
    items: [
      {
        category: 'feature',
        title: 'Automatischer Drop-Ordner „New Musik“',
        description:
          'Lydra legt automatisch /music/New Musik an und überwacht ihn im Hintergrund. Hineingezogene Songs und ganze Alben werden nach Abschluss des Kopiervorgangs erkannt, mit Tags, Cover & Lyrics versehen und atomar in Lossless/, Lossy/, DJ-Remixes/ oder _Review/ einsortiert — inkl. Rollback-Journal.',
      },
      {
        category: 'improvement',
        title: 'Verbesserter Slowed & Reverb-Filter',
        description:
          'Bidirektionaler Varianten-Schutz für Slowed + Reverb, Sped Up, Nightcore, Daycore, Chopped & Screwed, 8D Audio und Bass Boosted über MusicBrainz, Discogs, Deezer, AcoustID, ShazamIO und LRCLIB — inkl. eigenem „Slowed / Reverb“-Filter und strikter Duplikat-Isolation.',
      },
      {
        category: 'feature',
        title: 'Freier Theme-Wechsler & Akzentfarbe',
        description:
          'Wechsle jederzeit zwischen 6 Studio-Presets (u. a. Hi-Fi Gold & Studio Hell) oder wähle eine eigene Akzentfarbe direkt in der Kopfzeile.',
      },
      {
        category: 'fix',
        title: 'Synchronisierte Songtexte auf dem PC',
        description:
          'Schreibt jetzt standardmäßig ID3 SYLT (Millisekunden-Timestamps) + USLT, Vorbis SYNCEDLYRICS/LYRICS sowie .lrc-Sidecar-Dateien und nutzt den LRCLIB /api/search-Fallback für maximale Sync-Treffer.',
      },
    ],
  },
  {
    version: '1.3.0',
    date: 'Vorherig',
    title: 'Stabilität, Audit & Dateisystem-Sicherheit',
    summary:
      'Umfassende Härtung der Backend-Pipeline für NAS/SMB-Bibliotheken und große Sammlungen.',
    items: [
      {
        category: 'fix',
        title: 'Sicheres atomares Umbenennen (Case-Only & SMB)',
        description:
          'Saubere Groß-/Kleinschreibungs-Umbenennung über Zwischenschritt auf SMB-/Windows-Shares ohne Datenverlust.',
      },
      {
        category: 'improvement',
        title: 'Resilientes ShazamIO- & LRCLIB-Caching',
        description:
          'Temporäre Netzwerk- oder Serverfehler werden nicht mehr negativ gecacht und können sauber nachgeholt werden.',
      },
      {
        category: 'fix',
        title: 'Geschützte Fremdordner bei der Bereinigung',
        description:
          'Leere-Ordner-Cleanup lässt fremde Ordner (z. B. Playlists/, Covers/) unangetastet und entfernt verwaiste Reste nur aus nachweislich geleerten Quellordnern.',
      },
    ],
  },
];

export function shouldShowChangelogPopup(seenVersion: string | null): boolean {
  return seenVersion !== APP_VERSION;
}

export function loadSeenChangelogVersion(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(CHANGELOG_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function markChangelogVersionSeen(version: string = APP_VERSION): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CHANGELOG_STORAGE_KEY, version);
  } catch {
    // ignore storage quota errors
  }
}
