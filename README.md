# Lydra

**Self-Hosted Audio-Tagger, Musik-ID-Scanner & Sortierer für deine Homeserver-Musikbibliothek.**

[![Docker Multi-Arch](https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/FinnH2008/Lydra/pkgs/container/lydra)
[![Backend](https://img.shields.io/badge/Backend-FastAPI%20%2B%20Mutagen%20%2B%20FFprobe-009688?style=flat-square&logo=fastapi&logoColor=white)](#architektur--tech-stack)
[![Frontend](https://img.shields.io/badge/Dashboard-React%20%2B%20Tailwind%20CSS-38BDF8?style=flat-square&logo=react&logoColor=white)](#highlights)
[![Port](https://img.shields.io/badge/Port-7070-0F172A?style=flat-square)](#schnellstart-docker-compose--portainer)

Lydra bringt Ordnung in gewachsene Musiksammlungen (FLAC, ALAC, WAV, AIFF, MP3, AAC, OGG, Opus) — komplett selbst gehostet in einem **einzigen Docker-Container** mit geführtem **Compact-Assistenten** und **Advanced-Studio-Dashboard** für Desktop und Smartphone. Statt blind Dateien umzubenennen oder zu löschen, arbeitet Lydra in **drei klar getrennten Sicherheitsstufen** mit echter Audio-Wellenform-Erkennung, Backup-Gate und atomarem Rollback-Journal.

---

## Highlights

- **Echte Musik-ID direkt aus dem Audiosignal:** Erkennt Songs über die Wellenform per **ShazamIO** (funktioniert direkt **ohne API-Key**) und optional **AcoustID / Chromaprint** — ideal, um falsch getaggte Dateien nachträglich sauber zu reparieren.
- **Streng geprüfter Metadaten-Abgleich:** Verifiziert Treffer aus **MusicBrainz**, **Discogs** und **Deezer** über ISRC, Künstler-/Titel-Ähnlichkeit und Spieldauer. Hörspiele/Audiobooks werden bei Musiktiteln herausgefiltert, offizielle Studio-Alben gegenüber Compilations bevorzugt.
- **Echte Codec-Trennung statt Dateiendungs-Raten:** Prüft per `ffprobe` den tatsächlichen Stream (unterscheidet u. a. `.m4a` **ALAC Lossless** sauber von `.m4a` **AAC Lossy**) und trennt Lossless, Lossy sowie optional Low-Quality.
- **Album-bewusste Duplikat-Prüfung (kein automatisches Löschen):** Erkennt echte Duplikate über MBID, Fingerprint oder Titel/Künstler/Dauer, wählt die beste Qualität als Original und verschiebt bestätigte Duplikate sicher nach `_Duplikate/` statt sie zu löschen.
- **Künstler-Check ohne kaputte Bandnamen:** Geschützte Bandnamen (`&`, `,`, `vs.`) werden nicht zerrissen; unsichere Fuzzy-Vorschläge landen immer zur manuellen Prüfung.
- **DJ-Remix-Schutz:** Bootlegs und DJ-Remixes werden in `DJ-Remixes/` geschützt abgelegt, ohne Original-Artist oder Remix-Titel zu überschreiben.
- **Cover Art, Synced Lyrics & Begleitdateien:** Lädt hochauflösende Cover (Cover Art Archive / ShazamIO / Deezer) und synchronisierte `.lrc`-Songtexte (LRCLIB) und nimmt `cover.jpg`, `.cue`, `.log`, `.m3u` und `.pdf`-Booklets beim Verschieben mit.
- **SMB-sicher & atomar mit Rollback:** Bereinigt illegale Dateizeichen, vermeidet Case-Insensitive-Kollisionen, verschiebt atomar per `os.replace()` innerhalb desselben Mounts und protokolliert Original-Tags sowie Pfade in `rollback.json`.

---

## Ziel-Ordnerstruktur

Alle Dateien bleiben innerhalb **eines einzigen gemounteten Musikordners** (`/music`), damit Verschiebungen sofort und atomar ohne Kopier-Overhead laufen:

```text
/music/
├── Lossless/
│   └── <Album-Künstler>/
│       └── <Jahr> - <Album>/
│           ├── 01 - <Titel>.flac
│           └── cover.jpg
├── Lossy/
│   └── <Album-Künstler>/
│       └── <Jahr> - <Album>/
│           └── 01 - <Titel>.mp3
├── DJ-Remixes/
│   └── <Künstler>/
│       └── <Remix-Track>.mp3
├── _Duplikate/
│   └── <Künstler>/
│       └── <Aussortierte Kopie>.mp3
└── _Review/
    ├── Lossless/          # Unsichere / unbekannte Lossless-Tracks
    └── Lossy/             # Unsichere / unbekannte Lossy-Tracks
```

> **Geschützte Inhalte:** Videodateien, `Config`-Ordner sowie Alt-Ordner mit echten Restdateien (z. B. `.pdf`-Booklets) werden niemals automatisch gelöscht. Beim Aufräumen zeigt Lydra genau an, welche Dateiart einen Ordner schützt.

---

## Schnellstart (Docker Compose & Portainer)

Das fertige Multi-Arch-Image (`amd64` + `arm64`) wird automatisch über GitHub Actions in der **GitHub Container Registry (GHCR)** gebaut — kein lokales Bauen auf dem Homeserver nötig.

### 1. `docker-compose.yml`

```yaml
services:
  lydra:
    image: ghcr.io/finnh2008/lydra:latest
    pull_policy: always
    container_name: lydra
    restart: unless-stopped
    ports:
      - "7070:7070"
    environment:
      PUID: "1000"
      PGID: "1000"
      AUTO_ANALYZE_ON_START: "false"
      ENABLE_SHAZAMIO: "true"
      # Optional (alle Grundfunktionen laufen komplett ohne API-Key):
      # ACOUSTID_API_KEY: ""
      # DISCOGS_TOKEN: ""
      # MUSICBRAINZ_CONTACT: "mailto:du@example.de"
    volumes:
      # Wichtig: genau ein Mount fuer atomares Verschieben im selben Dateisystem
      - /pfad/zu/deiner/musik:/music
      - lydra_config:/config

volumes:
  lydra_config:
```

### 2. Starten & Öffnen

```bash
docker compose up -d
```

Anschließend das Web-Dashboard im Browser oder auf dem Smartphone öffnen:

```text
http://<deine-homeserver-ip>:7070
```

> **Tipp für Portainer:** Einfach die `docker-compose.yml` als Stack anlegen, `HOST_MUSIC_DIR` (ohne Anführungszeichen) sowie `PUID`/`PGID` setzen und deployen. Bei Updates genügt **Pull and redeploy** im Portainer-Stack.

---

## Workflow: Die 3 sicheren Schritte + Nach-Taggen

1. **Analyse (100 % Read-Only)**  
   Scannt alle Audiodateien per `ffprobe` & `mutagen`, prüft Metadaten über den SQLite-Cache und erstellt einen vollständigen Bericht (Qualität, Review, Duplikate, Künstlerkonflikte) — **keine Datei wird verändert**.
2. **Taggen (mit Backup-Bestätigung)**  
   Schaltet sich nach der Analyse frei. Sichert vor dem Schreiben die Original-Tags in `rollback.json`, schreibt geprüfte Tags, Cover & Lyrics per `mutagen` und überspringt Tracks mit offenen Künstlerkonflikten.
3. **Sortieren & Aufräumen**  
   Schaltet sich frei, sobald `0` offene Künstlerkonflikte bestehen. Verschiebt Alben, Begleitdateien, `_Duplikate/` und `_Review/` atomar an ihren Zielort und entfernt danach nur wirklich leere Alt-Ordner.
4. **Nach-Taggen mit echter Musik-ID (jederzeit möglich)**  
   Über **`_Review mit Musik-ID`**, **`Alle per Musik-ID`** oder direkt im einzelnen Track (**`Per Musik-ID neu erkennen`**) werden Songs rein über das Audiosignal neu identifiziert (zuerst rein lesend). Erst per Klick auf **`Geänderte schreiben & sortieren`** werden die korrigierten Dateien neu getaggt und einsortiert.

---

## Umgebungsvariablen

Alle Kernfunktionen (**ShazamIO Musik-ID**, **MusicBrainz**, **Cover Art Archive**, **LRCLIB**, **Deezer**) laufen **ohne API-Key**.

| Variable | Standard | Beschreibung |
| :--- | :--- | :--- |
| `HOST_MUSIC_DIR` | `/srv/Music Full Quality` | Pfad zur Musikbibliothek auf dem Host (genau ein Mount nach `/music`) |
| `LYDRA_PORT` | `7070` | Externer Port für das Web-Dashboard |
| `PUID` / `PGID` | `1000` / `1000` | Benutzer- und Gruppen-ID für NAS-/SMB-Dateirechte (`id -u` / `id -g`) |
| `AUTO_ANALYZE_ON_START` | `false` | `false` = sofort startklar; `true` = startet Modus 1 automatisch beim Container-Start |
| `ENABLE_SHAZAMIO` | `true` | Aktiviert die Wellenform-Erkennung per ShazamIO (ohne API-Key) |
| `ACOUSTID_API_KEY` | *(optional)* | Kostenloser API-Key von `acoustid.org` für zusätzliches Chromaprint-Fingerprinting |
| `DISCOGS_TOKEN` | *(optional)* | Kostenloser Token von `discogs.com/settings/developers` für zusätzliche Release-/Remix-Daten |
| `MUSICBRAINZ_CONTACT` | *(optional)* | Kontaktadresse (`mailto:...`) für den MusicBrainz User-Agent |
| `CONFIDENCE_THRESHOLD` | `0.80` | Mindest-Konfidenz für automatisches Tagging (darunter → `_Review/`) |
| `MIN_LOSSY_BITRATE` | `256` | Bitrate-Schwelle (kbps) zur Trennung von regulärem Lossy vs. Low-Quality |
| `KEEP_REVIEW_IN_PLACE` | `false` | `true` lässt unsichere Tracks am Ursprungsort liegen statt `_Review/` |
| `EMBED_COVER` / `FETCH_LYRICS` | `true` / `true` | Cover-Artwork und synchronisierte Lyrics einbetten |
| `WAV_EMBED_MEDIA` | `false` | Schützt WAV-Dateien standardmäßig vor ID3-Cover/Lyrics-Chunks |
| `SMB_CASE_SAFE` | `true` | Bereinigt Sonderzeichen & verhindert Windows/SMB-Kollisionen |

---

## Architektur & Tech-Stack

- **Backend:** Python 3.11, FastAPI, Uvicorn, Mutagen, FFmpeg / FFprobe, Chromaprint (`fpcalc`), ShazamIO, SQLite-Metadaten-Cache & atomares Write-Ahead-Journal (`rollback.json`)
- **Frontend:** React, TypeScript, Tailwind CSS (Mobile-First Touch-Navigation + High-Density Desktop-Ansicht)
- **Packaging:** Single-Container Multi-Stage Docker Build (`node` Build-Stage → schlankes `python:3.11-slim` Runtime-Image) mit automatischem GitHub-Actions Multi-Arch Publish (`linux/amd64`, `linux/arm64`)

---

## Lokal bauen & entwickeln

Falls du Änderungen direkt lokal testen oder bauen möchtest:

```bash
# Docker-Image lokal bauen & starten
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build

# Frontend-Entwicklung, Typprüfung & Unit-Tests
npm install
npx tsx --test src/engine/lydra.test.ts src/engine/wizardState.test.ts
npm run lint
npm run build
```
