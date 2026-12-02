"""
Lydra — Single-Container FastAPI Service & Audio-Pipeline (Port 7070)
Plug-and-Play Container: pullen, Umgebungsvariablen eintragen, laeuft vollstaendig autonom.

Features:
- Liest alle Konfigurationen & API-Keys automatisch aus Environment-Variablen
- Optionaler Read-Only Autostart (AUTO_ANALYZE_ON_START=true) beim Booten
- 3 sequenzielle Betriebsmodi:
    Modus 1 (Read-Only Analyse) -> Modus 2 (Taggen + Backup-Gate) -> Modus 3 (Atomares Verschieben)
    + Gezielter Re-Run (Modus 2 + Modus 3 nacheinander fuer nachsortierte review-Tracks)
- Atomares Write-Ahead-Journal (/config/rollback.json via temp + fsync + os.replace)
- Persistenter SQLite-Cache (/config/cache.db) + Checkpoints + Rate-Limiting (MB 1/s, Discogs 60/min, AcoustID 3/s)
- Echte Codec-Inspektion via ffprobe + Mutagen Tag-Lesen & -Schreiben (ALAC != AAC, Videos immer unberuehrt)
"""

from __future__ import annotations

import asyncio
import base64
import difflib
import gc
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import unicodedata
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from urllib.parse import quote

import requests
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

try:
    from PIL import Image as PILImage  # type: ignore
except Exception:
    PILImage = None

try:
    from mutagen import File as MutagenFile  # type: ignore
    from mutagen.flac import FLAC, Picture  # type: ignore
    from mutagen.id3 import APIC, ID3, SYLT, USLT, ID3NoHeaderError  # type: ignore
    from mutagen.mp4 import MP4, MP4Cover  # type: ignore
except Exception:
    MutagenFile = None
    FLAC = None
    Picture = None
    ID3 = None
    APIC = None
    SYLT = None
    USLT = None
    ID3NoHeaderError = Exception
    MP4 = None
    MP4Cover = None


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw.strip())
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return float(raw.strip())
    except ValueError:
        return default


# Optionale Essentia-Integration (faellt sauber weg, wenn nicht installiert oder deaktiviert)
ENABLE_ESSENTIA = _env_bool("ENABLE_ESSENTIA", False)
try:
    if ENABLE_ESSENTIA:
        import essentia.standard as es  # type: ignore  # noqa: F401

        ESSENTIA_AVAILABLE = True
    else:
        ESSENTIA_AVAILABLE = False
except Exception:
    ESSENTIA_AVAILABLE = False

# Optionale ShazamIO Audio-Fingerprint-Erkennung (funktioniert ohne API-Key ueber ffmpeg)
try:
    from shazamio import Shazam as _ShazamClient  # type: ignore

    SHAZAMIO_AVAILABLE = True
except Exception:
    _ShazamClient = None
    SHAZAMIO_AVAILABLE = False

MUSIC_DIR = Path(os.getenv("MUSIC_DIR", "/music")).resolve()
CONFIG_DIR = Path(os.getenv("CONFIG_DIR", "/config")).resolve()
CACHE_DB_PATH = CONFIG_DIR / "cache.db"
JOURNAL_PATH = CONFIG_DIR / "rollback.json"
STATE_PATH = CONFIG_DIR / "state.json"

PUID = _env_int("PUID", 1000)
PGID = _env_int("PGID", 1000)
HOST_MUSIC_DIR = os.getenv("HOST_MUSIC_DIR", "/srv/Music Full Quality")
AUTO_ANALYZE_ON_START = _env_bool("AUTO_ANALYZE_ON_START", False)


def _path_exists_safe(path: Path) -> bool:
    try:
        return path.exists()
    except OSError:
        return False

CONFIDENCE_THRESHOLD = _env_float("CONFIDENCE_THRESHOLD", 0.80)
MIN_LOSSY_BITRATE = _env_int("MIN_LOSSY_BITRATE", 256)
SEPARATE_LOW_QUALITY_LOSSY = _env_bool("SEPARATE_LOW_QUALITY_LOSSY", True)
MIXED_ALBUM_STRATEGY = os.getenv("MIXED_ALBUM_STRATEGY", "lowest_quality")
DJ_REMIX_LAYOUT = os.getenv("DJ_REMIX_LAYOUT", "root_folder")
ENRICH_REMIX_EMPTY_FIELDS = _env_bool("ENRICH_REMIX_EMPTY_FIELDS", True)
KEEP_REVIEW_IN_PLACE = _env_bool("KEEP_REVIEW_IN_PLACE", False)
KEY_FORMAT = os.getenv("KEY_FORMAT", "both")
EMBED_COVER = _env_bool("EMBED_COVER", True)
COVER_MAX_SIZE = _env_int("COVER_MAX_SIZE", 1000)
SAVE_FOLDER_COVER_JPG = _env_bool("SAVE_FOLDER_COVER_JPG", True)
OVERWRITE_EXISTING_COVER = _env_bool("OVERWRITE_EXISTING_COVER", False)
FETCH_LYRICS = _env_bool("FETCH_LYRICS", True)
PREFER_SYNCED_LRC = _env_bool("PREFER_SYNCED_LRC", True)
EMBED_LYRICS_IN_FILE = _env_bool("EMBED_LYRICS_IN_FILE", True)
WRITE_LRC_SIDECAR = _env_bool("WRITE_LRC_SIDECAR", True)
WRITE_REPLAYGAIN = _env_bool("WRITE_REPLAYGAIN", True)
WAV_EMBED_MEDIA = _env_bool("WAV_EMBED_MEDIA", False)
SMB_CASE_SAFE = _env_bool("SMB_CASE_SAFE", True)
MAX_PATH_LENGTH = _env_int("MAX_PATH_LENGTH", 240)
MOVE_COMPANION_FILES = _env_bool("MOVE_COMPANION_FILES", True)
CLEANUP_EMPTY_DIRS = _env_bool("CLEANUP_EMPTY_DIRS", True)
ENABLE_SHAZAMIO = _env_bool("ENABLE_SHAZAMIO", True)
NEW_MUSIC_DIR_NAME = (
    os.getenv("NEW_MUSIC_DIR_NAME", "New Musik").strip().strip("/\\") or "New Musik"
)
NEW_MUSIC_AUTO_IMPORT = _env_bool("NEW_MUSIC_AUTO_IMPORT", True)
NEW_MUSIC_POLL_INTERVAL = max(5, _env_int("NEW_MUSIC_POLL_INTERVAL", 10))
NEW_MUSIC_SETTLE_SECONDS = max(2, _env_int("NEW_MUSIC_SETTLE_SECONDS", 4))

ACOUSTID_API_KEY = os.getenv("ACOUSTID_API_KEY", "").strip()
DISCOGS_TOKEN = os.getenv("DISCOGS_TOKEN", "").strip()
MUSICBRAINZ_CONTACT = (
    os.getenv("MUSICBRAINZ_CONTACT", "").strip() or "https://github.com/FinnH2008/Lydra"
)
MB_USER_AGENT = f"Lydra/1.4 ({MUSICBRAINZ_CONTACT})"


def get_new_music_dir() -> Path:
    """Liefert den sicheren Pfad zum Drop-Ordner (Standard: /music/New Musik)."""
    safe_name = NEW_MUSIC_DIR_NAME.replace("\\", "/").strip("/")
    if not safe_name or ".." in safe_name.split("/"):
        safe_name = "New Musik"
    candidate = (MUSIC_DIR / safe_name).resolve()
    try:
        candidate.relative_to(MUSIC_DIR.resolve())
        return candidate
    except ValueError:
        return (MUSIC_DIR / "New Musik").resolve()


def ensure_new_music_dir() -> Path:
    """Erstellt den Drop-Ordner 'New Musik' automatisch unter MUSIC_DIR, falls MUSIC_DIR existiert."""
    inbox_dir = get_new_music_dir()
    if _path_exists_safe(MUSIC_DIR):
        try:
            inbox_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            print(f"[Lydra] Konnte Drop-Ordner {inbox_dir} nicht anlegen: {exc}", flush=True)
    return inbox_dir


def build_server_config() -> Dict[str, Any]:
    return {
        "hostMusicDir": HOST_MUSIC_DIR,
        "containerMusicDir": str(MUSIC_DIR),
        "configDir": str(CONFIG_DIR),
        "puid": PUID,
        "pgid": PGID,
        "minLossyBitrateKbps": MIN_LOSSY_BITRATE,
        "separateLowQualityLossy": SEPARATE_LOW_QUALITY_LOSSY,
        "mixedAlbumStrategy": (
            MIXED_ALBUM_STRATEGY
            if MIXED_ALBUM_STRATEGY in ("lowest_quality", "manual_review")
            else "lowest_quality"
        ),
        "djRemixLayout": (
            DJ_REMIX_LAYOUT
            if DJ_REMIX_LAYOUT in ("root_folder", "split_by_quality")
            else "root_folder"
        ),
        "enrichRemixEmptyFields": ENRICH_REMIX_EMPTY_FIELDS,
        "keepReviewTracksInPlace": KEEP_REVIEW_IN_PLACE,
        "confidenceThreshold": CONFIDENCE_THRESHOLD,
        "enableShazamFallback": ENABLE_SHAZAMIO,
        "shazamioAvailable": SHAZAMIO_AVAILABLE,
        "enableEssentia": ENABLE_ESSENTIA,
        "essentiaAvailable": ESSENTIA_AVAILABLE,
        "acoustidKeyConfigured": bool(ACOUSTID_API_KEY),
        "discogsTokenConfigured": bool(DISCOGS_TOKEN),
        "keyFormat": KEY_FORMAT if KEY_FORMAT in ("both", "camelot", "musical") else "both",
        "embedCover": EMBED_COVER,
        "coverMaxSize": COVER_MAX_SIZE,
        "saveFolderCoverJpg": SAVE_FOLDER_COVER_JPG,
        "overwriteExistingCover": OVERWRITE_EXISTING_COVER,
        "fetchLyrics": FETCH_LYRICS,
        "preferSyncedLrc": PREFER_SYNCED_LRC,
        "embedLyricsInFile": EMBED_LYRICS_IN_FILE,
        "writeLrcSidecar": WRITE_LRC_SIDECAR,
        "writeReplayGain": WRITE_REPLAYGAIN,
        "wavEmbedMedia": WAV_EMBED_MEDIA,
        "smbCaseSafe": SMB_CASE_SAFE,
        "maxPathLength": MAX_PATH_LENGTH,
        "moveCompanionFiles": MOVE_COMPANION_FILES,
        "cleanupEmptyDirs": CLEANUP_EMPTY_DIRS,
        "newMusicDirName": NEW_MUSIC_DIR_NAME,
        "newMusicAutoImport": bool(inbox_runtime_state.get("enabled", NEW_MUSIC_AUTO_IMPORT)),
        "newMusicPollIntervalSec": NEW_MUSIC_POLL_INTERVAL,
    }


LOSSLESS_CODECS = {
    "flac",
    "alac",
    "pcm_s16le",
    "pcm_s24le",
    "pcm_s32le",
    "pcm_s16be",
    "pcm_s24be",
    "aiff",
}
AUDIO_EXTS = {
    ".flac",
    ".mp3",
    ".m4a",
    ".mp4",
    ".ogg",
    ".oga",
    ".opus",
    ".wav",
    ".aiff",
    ".aif",
    ".wma",
    ".alac",
}
VIDEO_EXTS = {".mkv", ".avi", ".mov", ".webm", ".wmv", ".m4v", ".ts", ".mpeg", ".mpg"}
COMPANION_EXTS = {
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".cue",
    ".log",
    ".m3u",
    ".m3u8",
    ".pdf",
    ".nfo",
    ".lrc",
    ".txt",
}

inbox_watcher_task: Optional[asyncio.Task] = None
inbox_runtime_state: Dict[str, Any] = {
    "enabled": NEW_MUSIC_AUTO_IMPORT,
    "watching": False,
    "processing": False,
    "pendingCount": 0,
    "lastCheckIso": None,
    "lastImportIso": None,
    "totalImportedCount": 0,
    "recentImports": [],
    "lastError": None,
}
_inbox_seen_files: Dict[str, Tuple[int, int, float]] = {}
_inbox_lock: Optional[asyncio.Lock] = None


@asynccontextmanager
async def _app_lifespan(_app: FastAPI):
    global active_task, inbox_watcher_task
    init_cache_db()
    inbox_dir = ensure_new_music_dir()
    static_ok = (STATIC_DIR / "index.html").is_file()
    print(
        f"[Lydra] Bereit auf Port 7070 | Web-UI={static_ok} | MUSIC_DIR={MUSIC_DIR} (exists={_path_exists_safe(MUSIC_DIR)}) | NEW_MUSIC={inbox_dir} (auto={inbox_runtime_state['enabled']}) | AUTO_ANALYZE_ON_START={AUTO_ANALYZE_ON_START}",
        flush=True,
    )
    if AUTO_ANALYZE_ON_START:
        active_task = asyncio.create_task(_startup_background_pipeline())
    else:
        persisted = await asyncio.to_thread(load_persisted_state)
        if persisted is not None:
            print(
                f"[Lydra] Bestehender Stand geladen ({len(persisted.get('tracks') or [])} Tracks).",
                flush=True,
            )
    inbox_watcher_task = asyncio.create_task(_inbox_watcher_loop())
    try:
        yield
    finally:
        if inbox_watcher_task and not inbox_watcher_task.done():
            inbox_watcher_task.cancel()
        if active_task and not active_task.done():
            active_task.cancel()


app = FastAPI(title="Lydra", version="1.5.1", lifespan=_app_lifespan)

_default_cors = (
    "http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173"
)
cors_origins = [
    o.strip() for o in os.getenv("CORS_ORIGINS", _default_cors).split(",") if o.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(GZipMiddleware, minimum_size=1024)

_HTTP_THREAD_LOCAL = threading.local()
_JOURNAL_LOCK = threading.RLock()
_STATE_LOCK = threading.RLock()


def _get_http_session() -> requests.Session:
    sess = getattr(_HTTP_THREAD_LOCAL, "session", None)
    if sess is None:
        sess = requests.Session()
        _HTTP_THREAD_LOCAL.session = sess
    return sess


# ---------------------------------------------------------------------------
# 1. Atomares Write-Ahead-Journal & State-Persistenz (temp + fsync + os.replace)
# ---------------------------------------------------------------------------
_STATE_CACHE: Optional[Dict[str, Any]] = None


def atomic_write_json(path: Path, payload: Dict[str, Any], compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".{threading.get_ident()}.tmp")
    if compact:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    else:
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    with open(tmp, "wb") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)
    try:
        dir_fd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError:
        pass


def load_journal() -> Dict[str, Any]:
    with _JOURNAL_LOCK:
        if not JOURNAL_PATH.exists():
            return {
                "runId": None,
                "mode": "idle",
                "state": "idle",
                "backupConfirmedAt": None,
                "lastFsyncIso": None,
                "entries": [],
                "removedEmptyDirs": [],
                "movedSourceDirs": [],
            }
        try:
            data = json.loads(JOURNAL_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("entries", [])
                data.setdefault("removedEmptyDirs", [])
                data.setdefault("movedSourceDirs", [])
                return data
        except Exception:
            pass
        return {
            "runId": None,
            "mode": "idle",
            "state": "idle",
            "backupConfirmedAt": None,
            "lastFsyncIso": None,
            "entries": [],
            "removedEmptyDirs": [],
            "movedSourceDirs": [],
        }


def save_journal(journal: Dict[str, Any]) -> None:
    with _JOURNAL_LOCK:
        atomic_write_json(JOURNAL_PATH, journal)


def _normalize_release_obj(rel: Any, fallback_duration: int = 0) -> Optional[Dict[str, Any]]:
    if not isinstance(rel, dict):
        return None
    normalized = dict(rel)
    if normalized.get("matchScore") is None:
        normalized["matchScore"] = 0.85
    if not normalized.get("format"):
        normalized["format"] = "Digital Media"
    raw_tl = normalized.get("tracklist")
    fixed_tl: List[Dict[str, Any]] = []
    if isinstance(raw_tl, list):
        for i, item in enumerate(raw_tl, start=1):
            if isinstance(item, dict):
                fixed_tl.append(
                    {
                        "position": int(item.get("position") or i),
                        "title": str(item.get("title") or ""),
                        "durationSec": int(item.get("durationSec") or fallback_duration or 0),
                    }
                )
            elif isinstance(item, str):
                fixed_tl.append(
                    {
                        "position": i,
                        "title": item,
                        "durationSec": int(fallback_duration or 0),
                    }
                )
    normalized["tracklist"] = fixed_tl
    return normalized


def _normalize_track_obj(t: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(t, dict) or not t.get("id"):
        return None
    dur = int(t.get("durationSec") or 0)
    orig = t.get("originalTags")
    if not isinstance(orig, dict):
        orig = {}
    cov = t.get("cover")
    if not isinstance(cov, dict):
        cov = {}
    lyr = t.get("lyrics")
    if not isinstance(lyr, dict):
        lyr = {}

    t["sourceRelativePath"] = str(t.get("sourceRelativePath") or t.get("fileName") or "")
    t["sourceDir"] = str(t.get("sourceDir") or "")
    t["fileName"] = str(t.get("fileName") or Path(t["sourceRelativePath"]).name or "Unbekannt")
    ext = str(t.get("extension") or Path(t["fileName"]).suffix or ".mp3").lower()
    t["extension"] = ext if ext.startswith(".") else f".{ext}"
    t["codec"] = str(t.get("codec") or "mp3").lower()
    t["sizeBytes"] = int(t.get("sizeBytes") or 0)
    t["mtimeIso"] = str(t.get("mtimeIso") or "1970-01-01T00:00:00+00:00")
    t["durationSec"] = dur
    t["bitrateKbps"] = int(t.get("bitrateKbps") or 0)
    t["sampleRateHz"] = int(t.get("sampleRateHz") or 44100)
    t["artist"] = str(t.get("artist") or orig.get("artist") or "Unbekannter Kuenstler")
    t["albumArtist"] = str(t.get("albumArtist") or orig.get("albumArtist") or t["artist"])
    t["title"] = str(t.get("title") or orig.get("title") or Path(t["fileName"]).stem)
    t["album"] = str(t.get("album") or orig.get("album") or "")
    t["year"] = str(t.get("year") or orig.get("year") or "")
    t["trackNumber"] = str(t.get("trackNumber") or orig.get("trackNumber") or "")
    t["genre"] = str(t.get("genre") or orig.get("genre") or "")
    t["isrc"] = str(t.get("isrc") or "")
    t["compilationFlag"] = bool(t.get("compilationFlag"))
    t["acoustidConfidence"] = float(t.get("acoustidConfidence") or 0.0)
    t["activeSource"] = str(t.get("activeSource") or "musicbrainz")
    t["sourceCandidates"] = t.get("sourceCandidates") if isinstance(t.get("sourceCandidates"), list) else []
    t["musicalKey"] = str(t.get("musicalKey") or "—")
    t["camelotKey"] = str(t.get("camelotKey") or "—")
    t["manualAssignment"] = str(t.get("manualAssignment") or "none")
    t["status"] = str(t.get("status") or "pending")
    t["lookupError"] = str(t["lookupError"]) if t.get("lookupError") else None
    t["originalTags"] = {
        "artist": str(orig.get("artist") or ""),
        "albumArtist": str(orig.get("albumArtist") or ""),
        "title": str(orig.get("title") or ""),
        "album": str(orig.get("album") or ""),
        "year": str(orig.get("year") or ""),
        "trackNumber": str(orig.get("trackNumber") or ""),
        "genre": str(orig.get("genre") or ""),
        "key": str(orig.get("key") or ""),
        "bpm": orig.get("bpm") if isinstance(orig.get("bpm"), (int, float)) else None,
        "compilation": bool(orig.get("compilation")),
    }
    t["cover"] = {
        "status": str(cov.get("status") or "missing"),
        "source": str(cov.get("source") or "Keine"),
        "resolution": str(cov.get("resolution") or "—"),
        "sizeKb": int(cov.get("sizeKb") or 0),
        "embeddedBefore": bool(cov.get("embeddedBefore")),
        "imageUrl": cov.get("imageUrl"),
        "fallbackGradient": str(cov.get("fallbackGradient") or "from-slate-800 to-slate-900"),
    }
    t["lyrics"] = {
        "status": str(lyr.get("status") or "missing"),
        "source": str(lyr.get("source") or "Keine"),
        "syncedLrc": str(lyr.get("syncedLrc") or ""),
        "plainText": str(lyr.get("plainText") or ""),
    }
    if t.get("matchedRelease"):
        t["matchedRelease"] = _normalize_release_obj(t["matchedRelease"], dur)
    else:
        t["matchedRelease"] = None
    if isinstance(t.get("availableReleases"), list):
        t["availableReleases"] = [
            r
            for r in (_normalize_release_obj(x, dur) for x in t["availableReleases"])
            if r is not None
        ]
    else:
        t["availableReleases"] = []
    return t


def _normalize_state_compat(data: Dict[str, Any]) -> Dict[str, Any]:
    tracks = data.get("tracks")
    if isinstance(tracks, list):
        normalized_tracks = []
        for t in tracks:
            nt = _normalize_track_obj(t)
            if nt is not None:
                normalized_tracks.append(nt)
        data["tracks"] = normalized_tracks
    else:
        data["tracks"] = []
    if not isinstance(data.get("companions"), list):
        data["companions"] = []
    if not isinstance(data.get("leftovers"), list):
        data["leftovers"] = []
    return data


def _compact_track_for_bulk_state(t: Dict[str, Any]) -> Dict[str, Any]:
    """Kuerzt schwere Text-Blobs (Lyrics-Volltext, ueberzaehlige Releases) fuer schnelles /api/state auf Mobilgeraeten."""
    lyr = t.get("lyrics") if isinstance(t.get("lyrics"), dict) else {}
    avail = t.get("availableReleases") if isinstance(t.get("availableReleases"), list) else []
    compact_avail = [
        {**r, "tracklist": (r.get("tracklist") or [])[:5]}
        for r in avail[:3]
        if isinstance(r, dict)
    ]
    matched = t.get("matchedRelease")
    if isinstance(matched, dict):
        matched = {**matched, "tracklist": (matched.get("tracklist") or [])[:25]}
    return {
        **t,
        "matchedRelease": matched,
        "availableReleases": compact_avail,
        "lyrics": {
            "status": lyr.get("status", "missing"),
            "source": lyr.get("source", "Keine"),
            "syncedLrc": "",
            "plainText": "",
        },
    }


def load_persisted_state() -> Optional[Dict[str, Any]]:
    global _STATE_CACHE
    with _STATE_LOCK:
        if _STATE_CACHE is not None:
            return _STATE_CACHE
        if not STATE_PATH.exists():
            return None
        try:
            data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                _STATE_CACHE = _normalize_state_compat(data)
                return _STATE_CACHE
            return None
        except Exception:
            return None


def save_persisted_state(state: Dict[str, Any]) -> None:
    global _STATE_CACHE
    with _STATE_LOCK:
        _STATE_CACHE = state
        atomic_write_json(STATE_PATH, state, compact=True)


def safe_resolve_under_music(rel_path: str) -> Path:
    cleaned = rel_path.lstrip("/\\")
    candidate = (MUSIC_DIR / cleaned).resolve()
    try:
        candidate.relative_to(MUSIC_DIR)
    except ValueError as exc:
        raise HTTPException(
            status_code=400, detail=f"Ungueltiger Pfad ausserhalb von MUSIC_DIR: {rel_path}"
        ) from exc
    return candidate


# ---------------------------------------------------------------------------
# 2. Persistenter SQLite-Cache & Fortschritts-Checkpoints
# ---------------------------------------------------------------------------
def _create_cache_tables(db_path: Path) -> None:
    with sqlite3.connect(db_path, timeout=10.0) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS lookup_cache (
                cache_key TEXT PRIMARY KEY,
                namespace TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS job_checkpoints (
                job_id TEXT PRIMARY KEY,
                mode TEXT NOT NULL,
                last_index INTEGER NOT NULL,
                total_count INTEGER NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.commit()


def init_cache_db() -> None:
    global CONFIG_DIR, CACHE_DB_PATH, JOURNAL_PATH, STATE_PATH
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        probe = CONFIG_DIR / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
        _create_cache_tables(CACHE_DB_PATH)
    except (OSError, sqlite3.Error) as exc:
        print(
            f"[Lydra] Warnung: CONFIG_DIR={CONFIG_DIR} nicht nutzbar ({exc}) — weiche auf /tmp/lydra-config aus.",
            flush=True,
        )
        CONFIG_DIR = Path("/tmp/lydra-config")
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        CACHE_DB_PATH = CONFIG_DIR / "cache.db"
        JOURNAL_PATH = CONFIG_DIR / "rollback.json"
        STATE_PATH = CONFIG_DIR / "state.json"
        _create_cache_tables(CACHE_DB_PATH)


def cache_get(namespace: str, cache_key: str) -> Optional[Dict[str, Any]]:
    full_key = f"{namespace}:{cache_key}"
    with sqlite3.connect(CACHE_DB_PATH, timeout=10.0) as conn:
        row = conn.execute(
            "SELECT payload_json FROM lookup_cache WHERE cache_key = ?", (full_key,)
        ).fetchone()
    if not row:
        return None
    try:
        return json.loads(row[0])
    except Exception:
        return None


def cache_put(namespace: str, cache_key: str, payload: Dict[str, Any]) -> None:
    full_key = f"{namespace}:{cache_key}"
    now = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(CACHE_DB_PATH, timeout=10.0) as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO lookup_cache (cache_key, namespace, payload_json, updated_at)
            VALUES (?, ?, ?, ?)
            """,
            (full_key, namespace, json.dumps(payload, ensure_ascii=False), now),
        )
        conn.commit()


def save_checkpoint(mode: str, last_index: int, total_count: int) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(CACHE_DB_PATH, timeout=10.0) as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO job_checkpoints (job_id, mode, last_index, total_count, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (f"latest-{mode}", mode, last_index, total_count, now),
        )
        conn.commit()


def clear_checkpoint(mode: str) -> None:
    with sqlite3.connect(CACHE_DB_PATH, timeout=10.0) as conn:
        conn.execute("DELETE FROM job_checkpoints WHERE mode = ?", (mode,))
        conn.commit()


def read_cache_stats() -> Dict[str, Any]:
    with sqlite3.connect(CACHE_DB_PATH, timeout=10.0) as conn:
        counts = dict(
            conn.execute("SELECT namespace, COUNT(*) FROM lookup_cache GROUP BY namespace").fetchall()
        )
        cp = conn.execute(
            "SELECT last_index, updated_at FROM job_checkpoints WHERE mode = 'analyze' ORDER BY updated_at DESC LIMIT 1"
        ).fetchone()
    return {
        "dbPath": str(CACHE_DB_PATH),
        "fingerprintEntries": counts.get("fingerprint", 0) + counts.get("shazam", 0),
        "mbReleaseEntries": (
            counts.get("mb_release", 0)
            + counts.get("mb_rec_id", 0)
            + counts.get("discogs", 0)
            + counts.get("discogs_rel", 0)
            + counts.get("deezer", 0)
        ),
        "coverEntries": counts.get("cover", 0),
        "lyricsEntries": counts.get("lyrics", 0),
        "lastCheckpointIso": cp[1] if cp else None,
        "interruptedAnalyzeCheckpoint": cp[0] if cp else None,
    }


# ---------------------------------------------------------------------------
# 3. Rate-Limiter mit Backoff (MusicBrainz 1/s, Discogs 60/min, AcoustID 3/s)
# ---------------------------------------------------------------------------
class AsyncRateLimiter:
    def __init__(self, min_interval_sec: float) -> None:
        self.min_interval = min_interval_sec
        self._last = 0.0
        self._lock = asyncio.Lock()

    async def acquire(self) -> None:
        async with self._lock:
            now = time.monotonic()
            wait = self.min_interval - (now - self._last)
            if wait > 0:
                await asyncio.sleep(wait)
            self._last = time.monotonic()


ANALYZE_CONCURRENCY = max(1, min(8, int(os.getenv("LYDRA_CONCURRENCY", "4") or "4")))
mb_limiter = AsyncRateLimiter(1.05)
discogs_limiter = AsyncRateLimiter(1.05)
acoustid_limiter = AsyncRateLimiter(0.35)
deezer_limiter = AsyncRateLimiter(0.20)
itunes_limiter = AsyncRateLimiter(0.30)
shazam_limiter = AsyncRateLimiter(1.2)

_mb_consecutive_failures = 0
_mb_circuit_open_until = 0.0


def _is_mb_circuit_open() -> bool:
    return time.monotonic() < _mb_circuit_open_until


def _record_mb_result(ok: bool) -> None:
    global _mb_consecutive_failures, _mb_circuit_open_until
    if ok:
        _mb_consecutive_failures = 0
        _mb_circuit_open_until = 0.0
    else:
        _mb_consecutive_failures += 1
        if _mb_consecutive_failures >= 3:
            _mb_circuit_open_until = time.monotonic() + 25.0
            _mb_consecutive_failures = 0
            print(
                "[Lydra] MusicBrainz voruebergehend nicht erreichbar — nutze 25 s lang direkt Deezer & Apple Music.",
                flush=True,
            )


# ---------------------------------------------------------------------------
# 4. Echte Codec-Inspektion via ffprobe + Mutagen (nie nur nach Dateiendung!)
# ---------------------------------------------------------------------------
def map_ffprobe_codec(raw_codec: str, ext: str, bit_depth: Optional[int]) -> str:
    c = raw_codec.lower()
    if "flac" in c:
        return "flac"
    if "alac" in c:
        return "alac"
    if "aac" in c or "mp4a" in c:
        return "aac"
    if "mp3" in c:
        return "mp3"
    if "vorbis" in c:
        return "vorbis"
    if "opus" in c:
        return "opus"
    if "wma" in c:
        return "wma"
    if ext in (".aiff", ".aif"):
        return "aiff"
    if "pcm" in c or ext == ".wav":
        return "pcm_s24le" if (bit_depth or 16) >= 24 else "pcm_s16le"
    return "aac"


def probe_media_file(path: Path) -> Dict[str, Any]:
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=15)
    except Exception:
        return {"kind": "other"}
    if res.returncode != 0:
        return {"kind": "other"}
    data = json.loads(res.stdout or "{}")
    streams = data.get("streams", [])
    has_video = any(
        s.get("codec_type") == "video" and s.get("disposition", {}).get("attached_pic", 0) == 0
        for s in streams
    )
    if has_video:
        return {"kind": "video"}
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not audio:
        return {"kind": "other"}
    raw_codec = (audio.get("codec_name") or "").lower()
    bitrate = int(int(audio.get("bit_rate") or data.get("format", {}).get("bit_rate") or 0) / 1000)
    sample_rate = int(audio.get("sample_rate") or 44100)
    bit_depth_raw = audio.get("bits_per_raw_sample") or audio.get("bits_per_sample")
    bit_depth = (
        int(bit_depth_raw)
        if bit_depth_raw and str(bit_depth_raw).isdigit() and int(bit_depth_raw) > 0
        else None
    )
    duration = round(float(data.get("format", {}).get("duration") or 0.0))
    mapped_codec = map_ffprobe_codec(raw_codec, path.suffix.lower(), bit_depth)
    return {
        "kind": "audio",
        "codec": mapped_codec,
        "bitrate_kbps": bitrate,
        "sample_rate_hz": sample_rate,
        "bit_depth": bit_depth,
        "duration_sec": duration,
        "tags": data.get("format", {}).get("tags") or {},
    }


IGNORED_DIR_NAMES = {
    "@eaDir",
    "#recycle",
    "$RECYCLE.BIN",
    "System Volume Information",
    "lost+found",
    ".git",
    ".Trash",
    ".Trash-1000",
}


_CAMELOT_MAP: Dict[Tuple[str, str], str] = {
    ("C", "major"): "8B", ("G", "major"): "9B", ("D", "major"): "10B",
    ("A", "major"): "11B", ("E", "major"): "12B", ("B", "major"): "1B",
    ("F#", "major"): "2B", ("Gb", "major"): "2B", ("C#", "major"): "3B",
    ("Db", "major"): "3B", ("Ab", "major"): "4B", ("G#", "major"): "4B",
    ("Eb", "major"): "5B", ("D#", "major"): "5B", ("Bb", "major"): "6B",
    ("A#", "major"): "6B", ("F", "major"): "7B",
    ("A", "minor"): "8A", ("E", "minor"): "9A", ("B", "minor"): "10A",
    ("F#", "minor"): "11A", ("Gb", "minor"): "11A", ("C#", "minor"): "12A",
    ("Db", "minor"): "12A", ("G#", "minor"): "1A", ("Ab", "minor"): "1A",
    ("D#", "minor"): "2A", ("Eb", "minor"): "2A", ("A#", "minor"): "3A",
    ("Bb", "minor"): "3A", ("F", "minor"): "4A", ("C", "minor"): "5A",
    ("G", "minor"): "6A", ("D", "minor"): "7A",
}


def _detect_embedded_cover(path: Path) -> bool:
    """Prueft zuverlaessig auf eingebettetes Cover ueber alle Formate (FLAC, MP3/ID3, M4A/MP4, OGG/Opus, WAV/AIFF)."""
    if MutagenFile is None:
        return False
    raw_mf = None
    try:
        raw_mf = MutagenFile(str(path), easy=False)
        if raw_mf is None:
            return False
        pics = getattr(raw_mf, "pictures", None)
        if pics:
            return len(pics) > 0
        tags = getattr(raw_mf, "tags", None)
        if not tags:
            return False
        if "covr" in tags and tags.get("covr"):
            return True
        if "metadata_block_picture" in tags and tags.get("metadata_block_picture"):
            return True
        if "METADATA_BLOCK_PICTURE" in tags and tags.get("METADATA_BLOCK_PICTURE"):
            return True
        for key in tags.keys():
            if str(key).startswith("APIC"):
                return True
        return False
    except Exception:
        return False
    finally:
        if raw_mf is not None:
            del raw_mf


def _analyze_with_essentia(path: Path) -> Dict[str, Any]:
    """Optionale lokale Audio-Analyse (Key, Camelot, BPM, ReplayGain, Spektral-Cutoff-Heuristik) via Essentia."""
    if not ESSENTIA_AVAILABLE or not path.exists():
        return {}
    try:
        audio = es.MonoLoader(filename=str(path), sampleRate=44100)()
        if len(audio) < 44100:
            return {}
        key, scale, _strength = es.KeyExtractor()(audio)
        musical_key = f"{key} {'maj' if scale == 'major' else 'min'}" if key else "—"
        camelot_key = _CAMELOT_MAP.get((key, scale), "—")
        bpm_val = None
        try:
            bpm_raw, _beats, _conf, _est, _intervals = es.RhythmExtractor2013(method="multifeature")(audio)
            if bpm_raw and 40 <= float(bpm_raw) <= 240:
                bpm_val = int(round(float(bpm_raw)))
        except Exception:
            pass
        replay_gain_db = None
        try:
            rg = float(es.ReplayGain()(audio))
            replay_gain_db = round(rg, 2)
        except Exception:
            pass
        spectral_cutoff_khz = None
        spectral_warning = False
        try:
            # Einfache Spektral-RollOff-Heuristik fuer Fake-FLAC-Warnung (niemals Umsortierung!)
            rolloff = es.RollOff(cutoff=0.985, sampleRate=44100)
            spectrum = es.Spectrum()
            window = es.Windowing(type="hann")
            cutoffs: List[float] = []
            step = 44100 * 5
            for start in range(0, min(len(audio) - 4096, step * 10), step):
                frame = audio[start : start + 4096]
                spec = spectrum(window(frame))
                cutoffs.append(float(rolloff(spec)))
            if cutoffs:
                avg_khz = round((sum(cutoffs) / len(cutoffs)) / 1000.0, 1)
                spectral_cutoff_khz = avg_khz
                if avg_khz <= 16.5:
                    spectral_warning = True
        except Exception:
            pass
        return {
            "musicalKey": musical_key,
            "camelotKey": camelot_key,
            "bpm": bpm_val,
            "replayGainDb": replay_gain_db,
            "spectralCutoffKhz": spectral_cutoff_khz,
            "spectralWarningOnly": spectral_warning,
        }
    except Exception:
        return {}


def read_tags_from_file(path: Path, ffprobe_tags: Dict[str, Any]) -> Dict[str, Any]:
    tags_lower: Dict[str, str] = {
        str(k).lower(): str(v).strip() for k, v in ffprobe_tags.items() if v is not None
    }
    has_cover = False
    if MutagenFile is not None:
        mf = None
        try:
            mf = MutagenFile(str(path), easy=True)
            if mf is not None and mf.tags:
                for key in (
                    "artist",
                    "albumartist",
                    "title",
                    "album",
                    "date",
                    "tracknumber",
                    "genre",
                    "isrc",
                    "compilation",
                    "bpm",
                    "initialkey",
                    "musicbrainz_trackid",
                    "musicbrainz_artistid",
                    "acoustid_id",
                ):
                    val = mf.tags.get(key)
                    if val:
                        tags_lower[key] = str(val[0]).strip()
                if getattr(mf, "pictures", None):
                    has_cover = len(mf.pictures) > 0
        except Exception:
            pass
        finally:
            if mf is not None:
                del mf
        if not has_cover:
            has_cover = _detect_embedded_cover(path)
    return {"tags": tags_lower, "has_cover": has_cover}


class _NamelessFileObj:
    """Streaming file wrapper without .name so Mutagen inspects binary magic headers instead of a misleading extension."""

    def __init__(self, fh: Any) -> None:
        self._fh = fh

    def read(self, n: int = -1) -> bytes:
        return self._fh.read(n)

    def seek(self, offset: int, whence: int = 0) -> int:
        return self._fh.seek(offset, whence)

    def tell(self) -> int:
        return self._fh.tell()


def inspect_audio_fast(path: Path) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Speicherschonende Codec- & Tag-Inspektion:
    - .m4a/.mp4 werden IMMER via ffprobe geprueft (ALAC vs. AAC & echte MP4-Videos sicher erkennen)
    - Alle uebrigen Audioformate (.flac, .mp3, .ogg, .opus, .wav, .aiff, .wma) laufen direkt
      ueber Mutagen ohne Subprozess-Storm; der erkannte Container-Typ hat Vorrang vor der Dateiendung.
    """
    ext = path.suffix.lower()
    if ext in (".m4a", ".mp4") or MutagenFile is None:
        probed = probe_media_file(path)
        if probed.get("kind") != "audio":
            return probed, {"tags": {}, "has_cover": False}
        meta = read_tags_from_file(path, probed.get("tags") or {})
        return probed, meta

    mf = None
    raw_fh = None
    try:
        try:
            mf = MutagenFile(str(path), easy=True)
        except Exception:
            mf = None
        if mf is None or getattr(mf, "info", None) is None:
            try:
                raw_fh = open(path, "rb")
                mf = MutagenFile(_NamelessFileObj(raw_fh), easy=True)
            except Exception:
                mf = None
        if mf is None or getattr(mf, "info", None) is None:
            probed = probe_media_file(path)
            if probed.get("kind") != "audio":
                return probed, {"tags": {}, "has_cover": False}
            meta = read_tags_from_file(path, probed.get("tags") or {})
            return probed, meta

        cls_name = type(mf).__name__.lower()
        # Falsch benannte MP4/M4A-Dateien immer ueber ffprobe pruefen (ALAC vs AAC / Video-Check)
        if "mp4" in cls_name:
            del mf
            mf = None
            probed = probe_media_file(path)
            if probed.get("kind") != "audio":
                return probed, {"tags": {}, "has_cover": False}
            meta = read_tags_from_file(path, probed.get("tags") or {})
            return probed, meta

        info = mf.info
        duration = round(float(getattr(info, "length", 0.0) or 0.0))
        bitrate = int(round(float(getattr(info, "bitrate", 0) or 0) / 1000.0))
        sample_rate = int(getattr(info, "sample_rate", 44100) or 44100)
        bit_depth_raw = getattr(info, "bits_per_sample", None)
        bit_depth = int(bit_depth_raw) if bit_depth_raw and int(bit_depth_raw) > 0 else None

        # Immer zuerst den echten Mutagen-Container/Codec pruefen, Dateiendung nur als Fallback
        if "flac" in cls_name:
            mapped_codec = "flac"
        elif "mp3" in cls_name or "mpeg" in cls_name:
            mapped_codec = "mp3"
        elif "opus" in cls_name:
            mapped_codec = "opus"
        elif "vorbis" in cls_name or "ogg" in cls_name:
            mapped_codec = "vorbis"
        elif "aiff" in cls_name:
            mapped_codec = "aiff"
        elif "asf" in cls_name:
            mapped_codec = "wma"
        elif "wave" in cls_name:
            mapped_codec = "pcm_s24le" if (bit_depth or 16) >= 24 else "pcm_s16le"
        elif ext == ".flac":
            mapped_codec = "flac"
        elif ext == ".mp3":
            mapped_codec = "mp3"
        elif ext == ".opus":
            mapped_codec = "opus"
        elif ext in (".ogg", ".oga"):
            mapped_codec = "vorbis"
        elif ext in (".aiff", ".aif"):
            mapped_codec = "aiff"
        elif ext == ".wma":
            mapped_codec = "wma"
        elif ext == ".wav":
            mapped_codec = "pcm_s24le" if (bit_depth or 16) >= 24 else "pcm_s16le"
        elif ext == ".alac":
            mapped_codec = "alac"
        else:
            mapped_codec = map_ffprobe_codec(cls_name, ext, bit_depth)

        tags_lower: Dict[str, str] = {}
        if mf.tags:
            for key in (
                "artist",
                "albumartist",
                "title",
                "album",
                "date",
                "tracknumber",
                "genre",
                "isrc",
                "compilation",
                "bpm",
                "initialkey",
                "musicbrainz_trackid",
                "musicbrainz_artistid",
                "acoustid_id",
            ):
                val = mf.tags.get(key)
                if val:
                    tags_lower[key] = str(val[0]).strip()

        has_cover = bool(getattr(mf, "pictures", None)) or _detect_embedded_cover(path)
        probed = {
            "kind": "audio",
            "codec": mapped_codec,
            "bitrate_kbps": bitrate,
            "sample_rate_hz": sample_rate,
            "bit_depth": bit_depth,
            "duration_sec": duration,
            "tags": tags_lower,
        }
        return probed, {"tags": tags_lower, "has_cover": has_cover}
    except Exception:
        probed = probe_media_file(path)
        if probed.get("kind") != "audio":
            return probed, {"tags": {}, "has_cover": False}
        meta = read_tags_from_file(path, probed.get("tags") or {})
        return probed, meta
    finally:
        if mf is not None:
            del mf
        if raw_fh is not None:
            try:
                raw_fh.close()
            except Exception:
                pass


_LEADING_TRACK_NUM_RE = re.compile(r"^\s*(?:\d{1,2}\s*[-.]\s*)?(\d{1,2})\s*[-.)_\s]+\s*(.+)$")


def _parse_filename_artist_title(stem: str) -> Tuple[str, str, str]:
    """Extrahiert (artist, title, track_num) aus Dateinamen wie '01 - Band - Song' oder 'Band - Song'."""
    cleaned = str(stem or "").replace("_", " ").strip()
    track_num = ""
    m_num = _LEADING_TRACK_NUM_RE.match(cleaned)
    if m_num:
        cand_num = m_num.group(1)
        rest = m_num.group(2).strip()
        # Jahre wie '1999 - ...' oder kurze Zahlen-Titel wie '570' nicht als Tracknummer entfernen
        if rest and not (len(cand_num) == 4):
            track_num = cand_num.zfill(2)
            cleaned = rest
    if " - " in cleaned:
        parts = [p.strip() for p in cleaned.split(" - ", 1)]
        if len(parts) == 2 and parts[0] and parts[1]:
            return parts[0], parts[1], track_num
    return "", cleaned, track_num


def _build_track_from_audio_file(
    full_path: Path,
    rel_path: str,
    source_dir: str,
    fname: str,
    stat: os.stat_result,
    probed: Dict[str, Any],
    meta: Dict[str, Any],
) -> Dict[str, Any]:
    stable_id = hashlib.sha1(rel_path.encode("utf-8")).hexdigest()[:12]
    ext = full_path.suffix.lower()
    t = meta["tags"]
    has_cover = bool(meta["has_cover"])

    fn_artist, fn_title, fn_track_num = _parse_filename_artist_title(full_path.stem)
    tag_artist = (t.get("artist") or "").strip()
    tag_title = (t.get("title") or "").strip()

    raw_artist = tag_artist or fn_artist or "Unbekannter Kuenstler"
    raw_album_artist = (t.get("albumartist") or t.get("album_artist") or "").strip() or raw_artist
    raw_title = tag_title or fn_title or full_path.stem
    raw_album = t.get("album") or ""
    raw_year = (t.get("date") or t.get("year") or "")[:4]
    raw_track_num = t.get("tracknumber") or t.get("track") or fn_track_num or ""
    raw_track = raw_track_num.split("/")[0].zfill(2) if raw_track_num else ""
    raw_genre = t.get("genre") or ""
    raw_key = t.get("initialkey") or t.get("key") or ""
    bpm_str = t.get("bpm") or t.get("tbpm") or ""
    raw_bpm = int(round(float(bpm_str))) if bpm_str.replace(".", "", 1).isdigit() else None
    is_comp = t.get("compilation", "").lower() in ("1", "true", "yes")
    mtime_iso = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()

    return {
        "id": f"trk-{stable_id}",
        "sourceRelativePath": rel_path,
        "sourceDir": source_dir,
        "fileName": fname,
        "extension": ext,
        "codec": probed["codec"],
        "sizeBytes": stat.st_size,
        "mtimeIso": mtime_iso,
        "durationSec": probed["duration_sec"],
        "bitrateKbps": probed["bitrate_kbps"],
        "sampleRateHz": probed["sample_rate_hz"],
        "bitDepth": probed["bit_depth"],
        "spectralCutoffKhz": None,
        "spectralWarningOnly": False,
        "originalTags": {
            "artist": t.get("artist", ""),
            "albumArtist": t.get("albumartist") or t.get("album_artist") or "",
            "title": t.get("title", ""),
            "album": raw_album,
            "year": raw_year,
            "trackNumber": raw_track,
            "genre": raw_genre,
            "key": raw_key,
            "bpm": raw_bpm,
            "compilation": is_comp,
        },
        "albumArtist": raw_album_artist,
        "artist": raw_artist,
        "title": raw_title,
        "album": raw_album,
        "year": raw_year,
        "trackNumber": raw_track,
        "genre": raw_genre,
        "isrc": t.get("isrc", ""),
        "compilationFlag": is_comp,
        "mbRecordingId": t.get("musicbrainz_trackid")
        or t.get("musicbrainz_recordingid")
        or None,
        "mbArtistId": t.get("musicbrainz_artistid") or None,
        "acoustidId": t.get("acoustid_id") or None,
        "acoustidConfidence": 0.94
        if (t.get("musicbrainz_trackid") or t.get("musicbrainz_recordingid"))
        else 0.0,
        "activeSource": "musicbrainz",
        "sourceCandidates": [],
        "cachedLookup": False,
        "matchedRelease": None,
        "availableReleases": [],
        "inMatchedReleaseTracklist": False,
        "matchedReleaseTrackPos": int(raw_track) if raw_track.isdigit() else None,
        "isRemixAlbumTrack": False,
        "detachedFromAlbum": False,
        "detachReason": None,
        "musicalKey": raw_key or "—",
        "camelotKey": raw_key or "—",
        "bpm": raw_bpm,
        "replayGainDb": None,
        "cover": {
            "status": "existing" if has_cover else "missing",
            "source": "Eingebettet" if has_cover else "Keine",
            "resolution": "Eingebettet" if has_cover else "—",
            "sizeKb": 0,
            "embeddedBefore": has_cover,
            "fallbackGradient": "from-slate-800 to-slate-900",
        },
        "lyrics": {
            "status": "missing",
            "source": "Keine",
            "syncedLrc": "",
            "plainText": "",
        },
        "isLooseFile": not raw_album and not source_dir,
        "manualAssignment": "none",
        "manualReleaseId": None,
        "pendingReRunTagAndMove": False,
        "status": "pending",
        "taggedAt": None,
        "movedToPath": None,
        "skippedInMode2Reason": None,
    }


def scan_music_directory(
    progress_cb: Optional[Callable[[int, int, str], None]] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
    tracks: List[Dict[str, Any]] = []
    companions: List[Dict[str, Any]] = []
    leftovers: List[Dict[str, Any]] = []

    if not _path_exists_safe(MUSIC_DIR):
        return tracks, companions, leftovers

    inbox_dir_resolved = get_new_music_dir()
    skip_inbox = bool(inbox_runtime_state.get("enabled", NEW_MUSIC_AUTO_IMPORT))

    # Schritt 1: Schnelle Dateiliste sammeln (ohne Dateien zu oeffnen) fuer exakten Fortschritt
    file_entries: List[Tuple[Path, str]] = []
    for root, dirnames, filenames in os.walk(MUSIC_DIR):
        root_path = Path(root)
        next_dirs: List[str] = []
        for d in sorted(dirnames):
            if d.startswith(".") or d in IGNORED_DIR_NAMES:
                continue
            if skip_inbox and (root_path / d).resolve() == inbox_dir_resolved:
                continue
            next_dirs.append(d)
        dirnames[:] = next_dirs
        for fname in sorted(filenames):
            if fname.startswith("."):
                continue
            file_entries.append((root_path / fname, fname))

    total_files = len(file_entries)
    print(f"[Lydra] Starte Dateiscan in {MUSIC_DIR} ({total_files} Dateien gefunden) ...", flush=True)
    if progress_cb:
        progress_cb(0, total_files, f"Scanne {total_files} Dateien in {MUSIC_DIR} ...")

    for idx, (full_path, fname) in enumerate(file_entries, start=1):
        try:
            rel_path = full_path.relative_to(MUSIC_DIR).as_posix()
            stat = full_path.stat()
        except OSError:
            continue

        ext = full_path.suffix.lower()
        source_dir = str(Path(rel_path).parent.as_posix())
        if source_dir == ".":
            source_dir = ""
        stable_id = hashlib.sha1(rel_path.encode("utf-8")).hexdigest()[:12]

        if ext in VIDEO_EXTS:
            leftovers.append(
                {
                    "id": f"vid-{stable_id}",
                    "sourceRelativePath": rel_path,
                    "sourceDir": source_dir,
                    "fileName": fname,
                    "kind": "video",
                    "reason": "Videodatei — wird niemals angefasst.",
                    "sizeBytes": stat.st_size,
                }
            )
        elif ext in COMPANION_EXTS:
            companions.append(
                {
                    "id": f"comp-{stable_id}",
                    "sourceRelativePath": rel_path,
                    "sourceDir": source_dir,
                    "fileName": fname,
                    "extension": ext,
                    "sizeBytes": stat.st_size,
                    "albumKey": source_dir or fname,
                    "targetPath": None,
                    "moved": False,
                }
            )
        elif ext not in AUDIO_EXTS:
            leftovers.append(
                {
                    "id": f"left-{stable_id}",
                    "sourceRelativePath": rel_path,
                    "sourceDir": source_dir,
                    "fileName": fname,
                    "kind": "other",
                    "reason": "Keine Audio- oder Begleitdatei — Quellordner bleibt deshalb erhalten.",
                    "sizeBytes": stat.st_size,
                }
            )
        else:
            probed, meta = inspect_audio_fast(full_path)
            if probed.get("kind") == "video":
                leftovers.append(
                    {
                        "id": f"vid-{stable_id}",
                        "sourceRelativePath": rel_path,
                        "sourceDir": source_dir,
                        "fileName": fname,
                        "kind": "video",
                        "reason": "Echte MP4-Videodatei (Videostream via ffprobe erkannt) — wird niemals angefasst.",
                        "sizeBytes": stat.st_size,
                    }
                )
            elif probed.get("kind") != "audio":
                leftovers.append(
                    {
                        "id": f"left-{stable_id}",
                        "sourceRelativePath": rel_path,
                        "sourceDir": source_dir,
                        "fileName": fname,
                        "kind": "other",
                        "reason": "Datei konnte nicht als gueltige Audiodatei gelesen werden — bleibt unveraendert.",
                        "sizeBytes": stat.st_size,
                    }
                )
            else:
                tracks.append(
                    _build_track_from_audio_file(
                        full_path, rel_path, source_dir, fname, stat, probed, meta
                    )
                )

        if idx % 25 == 0 or idx == total_files:
            if progress_cb:
                progress_cb(idx, total_files, f"Scanne ({idx}/{total_files}): {fname}")
            # GIL kurz freigeben, damit Web-UI & /api/health jederzeit sofort antworten
            time.sleep(0.002)
        if idx % 100 == 0 or idx == total_files:
            print(
                f"[Lydra] Scan: {idx}/{total_files} Dateien ({len(tracks)} Audio, {len(companions)} Begleit, {len(leftovers)} ignoriert)",
                flush=True,
            )
        if idx % 200 == 0:
            gc.collect()

    gc.collect()
    return tracks, companions, leftovers


# ---------------------------------------------------------------------------
# 5. Live-Erkennung (AcoustID + MusicBrainz + Discogs + Cover Art + LRCLIB)
# ---------------------------------------------------------------------------
def _compute_fpcalc(path: Path) -> Optional[Tuple[int, str]]:
    try:
        res = subprocess.run(
            ["fpcalc", "-json", str(path)],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
        if res.returncode != 0:
            return None
        parsed = json.loads(res.stdout or "{}")
        dur = int(round(float(parsed.get("duration") or 0)))
        fp = str(parsed.get("fingerprint") or "").strip()
        return (dur, fp) if dur > 0 and fp else None
    except Exception:
        return None


def _http_get_json_status(
    url: str, headers: Dict[str, str], timeout: int = 7
) -> Tuple[Optional[Dict[str, Any]], int]:
    """Liefert (json_dict | None, http_status_code; 0 bei Netzwerk-/Timeout-Fehler)."""
    sess = _get_http_session()
    req_timeout = (min(4, timeout), timeout)
    for attempt in range(2):
        try:
            resp = sess.get(url, headers=headers, timeout=req_timeout)
            if resp.status_code == 200:
                return resp.json(), 200
            if resp.status_code in (429, 503) and attempt == 0:
                time.sleep(0.9)
                continue
            return None, resp.status_code
        except Exception:
            if attempt == 0:
                time.sleep(0.4)
                continue
            return None, 0
    return None, 0


def _http_get_json(url: str, headers: Dict[str, str], timeout: int = 7) -> Optional[Dict[str, Any]]:
    data, _status = _http_get_json_status(url, headers, timeout=timeout)
    return data


def _http_head_url(url: str, timeout: int = 5) -> Tuple[int, str]:
    sess = _get_http_session()
    resp = sess.head(url, allow_redirects=True, timeout=(min(3, timeout), timeout))
    return resp.status_code, str(resp.url)


_AUDIOBOOK_SEC_TYPES = {"audiobook", "audio drama", "spokenword", "interview", "broadcast"}
_AUDIOBOOK_TITLE_RE = re.compile(
    r"\b(hoerspiel|hörspiel|audiobook|folge\s*\d+|kapitel\s*\d+|teil\s*\d+|geschichten|kinderlieder|pj\s*masks|benjamin\s*bluemchen|bibi\s*blocksberg|die\s*drei\s*\?{3})\b",
    re.IGNORECASE,
)
_SLOWED_VARIANT_RE = re.compile(
    r"(?:"
    r"\b(?:(?:super|ultra|mega|extra|hyper|extreme)\s+)?slowed\b"
    r"|\bs\s+l\s+o\s+w\s+e\s+d\b"
    r"|\breverbed\b"
    r"|[\(\[\-\+&\/]\s*(?:(?:with|w\/|plus)\s+)?(?:(?:heavy|deep|hall|ethereal|extra|super|ultra)\s+)?reverb\b"
    r"|\b(?:with|w\/|plus)\s+(?:(?:heavy|deep|hall|ethereal|extra)\s+)?reverb\b"
    r"|\breverb\s+(?:version|edit|mix|remix|edition|audio|only|boost(?:ed)?|cut|lab|vibes|tunes)\b"
    r"|\bdaycore\b"
    r"|\banti[\s\-]?nightcore\b"
    r"|\bchopped\s*(?:and|&|\+|n|'n')\s*screwed\b"
    r"|\bscrewed\s*(?:and|&|\+|n|'n')\s*chopped\b"
    r"|\bchopped\s+not\s+slopped\b"
    r"|\b(?:pitched|pitch)\s+down\b"
    r"|\b(?:down[\s\-]?pitched|low[\s\-]?pitched)\b"
    r"|[\(\[\-]\s*muffled\b"
    r")",
    re.IGNORECASE,
)
_SPED_UP_VARIANT_RE = re.compile(
    r"(?:"
    r"\bsped[\s\-]*up\b"
    r"|\bspeed[\s\-]*up\b"
    r"|\bnightcore\b"
    r"|\b(?:pitched|pitch)\s+up\b"
    r"|\b(?:up[\s\-]?pitched|high[\s\-]?pitched)\b"
    r"|\bfast(?:er)?\s+(?:version|edit|mix|remix)\b"
    r")",
    re.IGNORECASE,
)
_FX_EDIT_VARIANT_RE = re.compile(
    r"(?:"
    r"\b(?:8d|16d|32d)\s*(?:audio|music|sound|version|edit|mix|remix|surround|tunes|vibes|beats|nation)\b"
    r"|[\(\[\-]\s*(?:8d|16d|32d)\s*[\)\]]"
    r"|\bbass[\s\-]*boost(?:ed)?\b"
    r"|\bdoomer\s+(?:version|edit|mix|wave)\b"
    r"|\b(?:tiktok|tik\s*tok)\s+(?:version|edit|remix|speed|slowed)\b"
    r")",
    re.IGNORECASE,
)
_FEAT_SPLIT_RE = re.compile(r"\s+(?:feat\.?|ft\.?|featuring|with|x)\s+", re.IGNORECASE)
_QUERY_CLEAN_PARENS_RE = re.compile(
    r"\s*[\(\[](?:remaster(?:ed)?(?:\s+\d{4})?|(?:super\s+)?deluxe(?:\s+(?:edition|version))?|(?:expanded|special|anniversary|complete|standard|collector'?s?)\s+(?:edition|version)|explicit(?:\s+version)?|clean(?:\s+version)?|official\s+(?:video|audio|lyric\s+video|music\s+video)|hd|hq|feat\.?[^\)\]]*|ft\.?[^\)\]]*|featuring[^\)\]]*|with\s+[^\)\]]*|radio\s+(?:version|edit)|album\s+version|single\s+version|bonus\s+track(?:s)?(?:\s+version)?|digital\s+edition)[\)\]]",
    re.IGNORECASE,
)
_BARE_FEAT_SUFFIX_RE = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s+.+$", re.IGNORECASE)
_LUCENE_SPECIAL_RE = re.compile(r'([+\-&|!(){}\[\]^"~*?:\\/])')


def _escape_lucene_phrase(text: str) -> str:
    """Bereinigt Lucene-/Solr-Sonderzeichen fuer MusicBrainz-Suchanfragen (z. B. '</c0de>', 'B.F.B.T.G.: ...')."""
    cleaned = str(text or "").replace('"', " ").replace("\\", " ")
    # Slashes und Doppelpunkte koennen in Lucene Regex-/Feld-Syntax ausloesen -> sicher entschärfen
    cleaned = re.sub(r"[/<>|{}^~*?]+", " ", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned


def _escape_lucene_tokens(text: str) -> str:
    """Escaped einzelne Lucene-Keywords fuer unquoted Fallback-Abfragen."""
    cleaned = _escape_lucene_phrase(text)
    cleaned = _LUCENE_SPECIAL_RE.sub(r" ", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned


def _normalize_variant_text(text: str) -> str:
    raw = unicodedata.normalize("NFKD", str(text or ""))
    stripped = "".join(ch for ch in raw if not unicodedata.combining(ch))
    return re.sub(r"[_.\u2013\u2014]+", " ", stripped.lower())


def _detect_speed_reverb_variants(text: str) -> frozenset[str]:
    """Erkennt Slowed/Reverb-, Sped-Up/Nightcore- und 8D/Bass-Boosted-Varianten
    ohne Fehlalarme bei normalen Titeln (z. B. 'Reverb Nation' oder 'Slow Down')."""
    norm = _normalize_variant_text(text)
    if not norm.strip():
        return frozenset()
    found: set[str] = set()
    if _SLOWED_VARIANT_RE.search(norm):
        found.add("slowed")
    if _SPED_UP_VARIANT_RE.search(norm):
        found.add("sped_up")
    if _FX_EDIT_VARIANT_RE.search(norm):
        found.add("fx_edit")
    return frozenset(found)


def _is_speed_reverb_mismatch(orig_blob: str, cand_blob: str) -> bool:
    """Bidirektionaler Schutz gegen Slowed-/Reverb-/Sped-Up-/Nightcore-/8D-Fehlmatches."""
    return _detect_speed_reverb_variants(orig_blob) != _detect_speed_reverb_variants(cand_blob)


def _norm_cmp(text: str) -> str:
    raw = unicodedata.normalize("NFKD", str(text or ""))
    stripped = "".join(ch for ch in raw if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", " ", stripped.lower()).strip()


def _clean_query_artist(artist: str) -> str:
    a = str(artist or "").strip()
    if not a:
        return ""
    a = _FEAT_SPLIT_RE.split(a, maxsplit=1)[0].strip()
    if "," in a:
        a = a.split(",", 1)[0].strip()
    if " & " in a and len(a.split(" & ")[0].strip()) >= 3:
        # Fuer sekundäre Suchanfrage (z. B. "Alan Walker & Ava Max" -> "Alan Walker")
        return a.split(" & ", 1)[0].strip()
    return a


def _clean_query_title(title: str) -> str:
    t = str(title or "").strip()
    if not t:
        return ""
    # Fuehrende Tracknummern im Titel entfernen (z. B. '01 - Disguise' -> 'Disguise')
    m_lead = _LEADING_TRACK_NUM_RE.match(t)
    if m_lead and m_lead.group(2).strip():
        t = m_lead.group(2).strip()
    t = _QUERY_CLEAN_PARENS_RE.sub("", t).strip()
    t = _BARE_FEAT_SUFFIX_RE.sub("", t).strip()
    t = re.sub(r"\s{2,}", " ", t).strip(" -_")
    return t or str(title or "").strip()


def _token_similarity(a: str, b: str) -> float:
    na = _norm_cmp(a)
    nb = _norm_cmp(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    seq = difflib.SequenceMatcher(None, na, nb).ratio()
    ta = set(na.split())
    tb = set(nb.split())
    jaccard = len(ta & tb) / max(1, len(ta | tb))
    # Contained primary artist bonus (e.g. "Alan Walker" in "Alan Walker & Ava Max")
    contain_bonus = 0.0
    if len(na) >= 4 and (na in nb or nb in na):
        contain_bonus = 0.15
    return min(1.0, max(seq, 0.55 * seq + 0.45 * jaccard) + contain_bonus)


def _is_unknown_artist(artist: str) -> bool:
    n = _norm_cmp(artist)
    return (
        not n
        or n in ("unbekannt", "unknown", "unknown artist", "unbekannter kuenstler", "unbekannter kunstler", "various", "va")
    )


def _is_audiobook_or_spokenword(
    sec_types: List[str],
    cand_artist: str,
    cand_title: str,
    cand_album: str,
    orig_artist: str,
    orig_album: str,
) -> bool:
    orig_blob = f"{orig_artist} {orig_album}"
    # Wenn die Originaldatei selbst schon als Hoerspiel/Audiobook getaggt ist, nicht blockieren
    if _AUDIOBOOK_TITLE_RE.search(orig_blob):
        return False
    sec_low = {s.lower() for s in (sec_types or [])}
    if sec_low & _AUDIOBOOK_SEC_TYPES:
        return True
    cand_blob = f"{cand_artist} {cand_title} {cand_album}"
    if _AUDIOBOOK_TITLE_RE.search(cand_blob):
        # Nur ablehnen, wenn Kuenstler nicht wirklich uebereinstimmt
        if _token_similarity(orig_artist, cand_artist) < 0.70:
            return True
    return False


def _score_text_candidate(
    orig_artist: str,
    orig_title: str,
    orig_duration: int,
    cand_artist: str,
    cand_title: str,
    cand_duration: int,
    base_score: float,
    sec_types: Optional[List[str]] = None,
    cand_album: str = "",
    orig_album: str = "",
    orig_context: str = "",
) -> float:
    """Kalibrierte Verifikation fuer Text-Treffer (MusicBrainz / Discogs / Deezer / iTunes).
    Verhindert Fehl-Tags (z. B. Hoerspiele, Slowed/Reverb/Sped-Up-Mismatches oder falsche Interpreten)."""
    if _is_audiobook_or_spokenword(
        sec_types or [], cand_artist, cand_title, cand_album, orig_artist, orig_album
    ):
        return 0.0

    orig_variant_blob = f"{orig_artist} {orig_title} {orig_album} {orig_context}"
    cand_variant_blob = f"{cand_artist} {cand_title} {cand_album}"
    if _is_speed_reverb_mismatch(orig_variant_blob, cand_variant_blob):
        return 0.0

    title_sim = max(
        _token_similarity(orig_title, cand_title),
        _token_similarity(_clean_query_title(orig_title), _clean_query_title(cand_title)),
    )
    if title_sim < 0.50:
        return 0.0

    unknown_artist = _is_unknown_artist(orig_artist)
    if unknown_artist:
        # Ohne bekannten Kuenstler darf eine reine Textsuche NIEMALS >= 0.80 erreichen —
        # fuer unbekannte/kaputte Tags ist zwingend eine echte Musik-ID (AcoustID/ShazamIO) noetig!
        artist_sim = 0.55
    else:
        artist_sim = max(
            _token_similarity(orig_artist, cand_artist),
            _token_similarity(_clean_query_artist(orig_artist), _clean_query_artist(cand_artist)),
        )
        if artist_sim < 0.45:
            return 0.0

    dur_adj = 0.0
    if orig_duration > 0 and cand_duration > 0:
        diff = abs(orig_duration - cand_duration)
        if diff > 45:
            return 0.0
        elif diff > 30:
            dur_adj = -0.18
        elif diff > 18:
            dur_adj = -0.08
        elif diff <= 8:
            dur_adj = 0.05

    album_bonus = 0.0
    if orig_album and cand_album:
        alb_sim = max(
            _token_similarity(orig_album, cand_album),
            _token_similarity(_clean_query_title(orig_album), _clean_query_title(cand_album)),
        )
        if alb_sim >= 0.75:
            album_bonus = 0.05

    combined = (
        (0.45 * title_sim + 0.40 * artist_sim + 0.15 * min(1.0, max(0.0, base_score)))
        + dur_adj
        + album_bonus
    )
    if unknown_artist:
        combined = min(combined, 0.60)
    return round(max(0.0, min(0.98, combined)), 2)


def _pick_best_mb_releases(
    raw_releases: List[Dict[str, Any]],
    track_album: str,
    mb_artist: str,
    track_year: str,
    track_pos: int,
    mb_title: str,
    track_dur: int,
    base_score: float,
    orig_artist: str = "",
    orig_title: str = "",
    orig_context: str = "",
) -> List[Dict[str, Any]]:
    """Bewertet alle MusicBrainz-Releases statt blind releases[0] zu nehmen."""
    expect_comp = bool(
        re.search(r"\b(hits|sampler|various|best of|compilation|charts|bravo|now that)\b", track_album or "", re.IGNORECASE)
    )
    orig_variant_blob = f"{orig_artist or mb_artist} {orig_title or mb_title} {track_album} {orig_context}"
    scored: List[Tuple[float, Dict[str, Any]]] = []
    seen_ids = set()

    for rel in raw_releases or []:
        rel_id = str(rel.get("id") or "").strip()
        if not rel_id or rel_id in seen_ids:
            continue
        seen_ids.add(rel_id)
        rel_title = str(rel.get("title") or track_album or "").strip()
        rg = rel.get("release-group") or {}
        primary_type = str(rg.get("primary-type") or "").lower()
        sec_types = [str(s).lower() for s in (rg.get("secondary-types") or [])]

        if _is_audiobook_or_spokenword(sec_types, mb_artist, mb_title, rel_title, orig_artist or mb_artist, track_album):
            continue
        if _is_speed_reverb_mismatch(orig_variant_blob, f"{mb_artist} {mb_title} {rel_title}"):
            continue

        status = str(rel.get("status") or "").lower()
        is_comp = "compilation" in sec_types or primary_type == "compilation"
        is_remix = (
            "remix" in sec_types
            or "remix" in rel_title.lower()
            or bool(_detect_speed_reverb_variants(rel_title))
        )
        rel_date = str(rel.get("date") or "")[:4]

        rank = base_score
        if status == "official":
            rank += 0.10
        elif status in ("bootleg", "pseudo-release"):
            rank -= 0.25

        if track_album:
            alb_sim = _token_similarity(track_album, rel_title)
            if alb_sim >= 0.80:
                rank += 0.30
            elif alb_sim >= 0.55:
                rank += 0.14

        if not expect_comp:
            if primary_type == "album" and not is_comp:
                rank += 0.14
            elif primary_type in ("single", "ep"):
                rank += 0.05
            elif is_comp:
                rank -= 0.18
        else:
            if is_comp:
                rank += 0.14

        if rel_date:
            rank += 0.03

        # Track-Position aus Media/Tracks extrahieren, falls MusicBrainz sie mitliefert
        pos_found = track_pos
        track_count = int(rel.get("track-count") or 0)
        for media in rel.get("media") or []:
            if not track_count and media.get("track-count"):
                track_count = int(media.get("track-count") or 0)
            for mtrk in media.get("track") or []:
                mnum = str(mtrk.get("number") or "").strip()
                if mnum.isdigit():
                    pos_found = int(mnum)
                    break

        rel_obj = {
            "releaseId": rel_id,
            "title": rel_title or track_album,
            "albumArtist": "Various Artists" if is_comp else mb_artist,
            "year": rel_date or track_year or "",
            "country": rel.get("country") or "XW",
            "format": (
                ((rel.get("media") or [{}])[0].get("format") if rel.get("media") else None)
                or "Digital Media"
            ),
            "trackCount": max(1, track_count),
            "isCompilation": is_comp,
            "isRemixAlbum": is_remix,
            "matchScore": round(min(0.99, max(0.50, base_score)), 2),
            "tracklist": [
                {
                    "position": max(1, pos_found),
                    "title": mb_title,
                    "durationSec": int(track_dur or 0),
                }
            ],
        }
        scored.append((rank, rel_obj))

    scored.sort(key=lambda x: x[0], reverse=True)
    return [item[1] for item in scored[:5]]


def _pick_best_acoustid_recording(
    recordings: List[Dict[str, Any]],
    file_duration: int,
    hint_artist: str = "",
    hint_title: str = "",
    orig_variant_blob: str = "",
) -> Optional[Dict[str, Any]]:
    """Waehlt aus allen AcoustID-Recordings den saubersten Treffer (Dauer + Release-Qualitaet + Varianten-Schutz)."""
    check_variants = bool(orig_variant_blob.strip() or hint_title.strip() or hint_artist.strip())
    orig_check = orig_variant_blob if orig_variant_blob.strip() else f"{hint_artist} {hint_title}"
    best_rec: Optional[Dict[str, Any]] = None
    best_rank = -999.0
    for rec in recordings or []:
        rec_title = str(rec.get("title") or "").strip()
        rec_artists = rec.get("artists") or []
        rec_artist = str(rec_artists[0].get("name") or "").strip() if rec_artists else ""
        if not rec_title and not rec_artist:
            continue
        rgs = rec.get("releasegroups") or []
        sec_all: List[str] = []
        has_album_rg = False
        compatible_rgs = 0
        for rg in rgs:
            sec = [str(s).lower() for s in (rg.get("secondarytypes") or [])]
            sec_all.extend(sec)
            rg_title = str(rg.get("title") or "")
            rg_compatible = not check_variants or not _is_speed_reverb_mismatch(
                orig_check, f"{rec_artist} {rec_title} {rg_title}"
            )
            if rg_compatible:
                compatible_rgs += 1
                if str(rg.get("type") or "").lower() == "album" and "compilation" not in sec:
                    has_album_rg = True
        if _is_audiobook_or_spokenword(sec_all, rec_artist, rec_title, "", hint_artist, ""):
            continue
        if check_variants:
            if _is_speed_reverb_mismatch(orig_check, f"{rec_artist} {rec_title}"):
                continue
            if rgs and compatible_rgs == 0:
                continue

        rank = 0.0
        rec_dur = int(round(float(rec.get("duration") or 0)))
        if file_duration > 0 and rec_dur > 0:
            diff = abs(file_duration - rec_dur)
            if diff <= 5:
                rank += 3.0
            elif diff <= 15:
                rank += 1.5
            elif diff > 40:
                rank -= 4.0
        if has_album_rg:
            rank += 2.0
        rank += min(2.0, (compatible_rgs if rgs else len(rgs)) * 0.25)
        if hint_artist and not _is_unknown_artist(hint_artist):
            rank += _token_similarity(hint_artist, rec_artist) * 1.2
        if hint_title:
            rank += _token_similarity(hint_title, rec_title) * 1.0
        if rank > best_rank:
            best_rank = rank
            best_rec = rec
    return best_rec


def _extract_shazam_snippet(full_path: Path) -> Optional[Path]:
    """Schneidet per ffmpeg in ~150 ms einen 12 s Mono-Snippet (~95 KB) aus grossen FLAC/WAV-Dateien."""
    import tempfile

    try:
        # Kleine MP3/M4A (< 4 MB) direkt nutzen, grosse Lossless-Dateien blitzschnell kuerzen
        if full_path.suffix.lower() in (".mp3", ".m4a", ".aac", ".ogg") and full_path.stat().st_size < 4_000_000:
            return None
    except OSError:
        return None
    tmp_path: Optional[Path] = None
    try:
        fd, raw_name = tempfile.mkstemp(prefix="lydra_shz_", suffix=".mp3")
        os.close(fd)
        tmp_path = Path(raw_name)
        cmd = [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-ss",
            "20",
            "-t",
            "12",
            "-i",
            str(full_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-b:a",
            "64k",
            str(tmp_path),
        ]
        res = subprocess.run(cmd, capture_output=True, check=False, timeout=8)
        if res.returncode == 0 and tmp_path.exists() and tmp_path.stat().st_size > 2048:
            return tmp_path
        # Fallback fuer sehr kurze Tracks (< 20s): ab 0s schneiden
        cmd[5] = "0"
        res2 = subprocess.run(cmd, capture_output=True, check=False, timeout=8)
        if res2.returncode == 0 and tmp_path.exists() and tmp_path.stat().st_size > 2048:
            return tmp_path
    except Exception:
        pass
    if tmp_path and tmp_path.exists():
        try:
            tmp_path.unlink()
        except OSError:
            pass
    return None


async def _recognize_with_shazam(full_path: Path) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Erkennt einen Song direkt ueber die Audio-Wellenform per ShazamIO (ohne API-Key).
    Liefert ('match', data), ('not_found', None) oder ('error', None) — transiente Fehler werden nicht gecacht."""
    if not SHAZAMIO_AVAILABLE or _ShazamClient is None or not full_path.exists():
        return "error", None
    await shazam_limiter.acquire()
    snippet_path: Optional[Path] = None
    try:
        shazam = _ShazamClient()
        rec_fn = getattr(shazam, "recognize", None) or getattr(shazam, "recognize_song", None)
        if rec_fn is None:
            return "error", None
        snippet_path = await asyncio.to_thread(_extract_shazam_snippet, full_path)
        target_audio = str(snippet_path or full_path)
        out = await asyncio.wait_for(rec_fn(target_audio), timeout=12)
        if not isinstance(out, dict):
            return "error", None
        trk = out.get("track")
        if not isinstance(trk, dict):
            return "not_found", None
        sh_title = str(trk.get("title") or "").strip()
        sh_artist = str(trk.get("subtitle") or "").strip()
        if not sh_title or not sh_artist:
            return "not_found", None
        sh_isrc = str(trk.get("isrc") or "").strip()
        sh_genre = str((trk.get("genres") or {}).get("primary") or "").strip()
        images = trk.get("images") or {}
        sh_cover = str(images.get("coverarthq") or images.get("coverart") or "").strip()
        sh_album = ""
        sh_year = ""
        for sec in trk.get("sections") or []:
            if not isinstance(sec, dict):
                continue
            for meta in sec.get("metadata") or []:
                if not isinstance(meta, dict):
                    continue
                mtitle = str(meta.get("title") or "").lower()
                mtext = str(meta.get("text") or "").strip()
                if mtitle == "album" and mtext and not sh_album:
                    sh_album = mtext
                elif mtitle == "released" and mtext and not sh_year:
                    m_yr = re.search(r"(19|20)\d{2}", mtext)
                    if m_yr:
                        sh_year = m_yr.group(0)
        return "match", {
            "artist": sh_artist,
            "title": sh_title,
            "album": sh_album,
            "year": sh_year,
            "genre": sh_genre,
            "isrc": sh_isrc,
            "coverUrl": sh_cover,
            "shazamKey": str(trk.get("key") or ""),
        }
    except Exception:
        return "error", None
    finally:
        if snippet_path and snippet_path.exists():
            try:
                snippet_path.unlink()
            except OSError:
                pass


def _parse_discogs_duration(raw_dur: Any) -> int:
    text = str(raw_dur or "").strip()
    if not text or ":" not in text:
        return 0
    parts = text.split(":")
    try:
        if len(parts) == 2:
            return int(parts[0]) * 60 + int(parts[1])
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
    except ValueError:
        return 0
    return 0


def _score_discogs_candidate(
    orig_artist: str,
    orig_title: str,
    orig_album: str,
    orig_duration: int,
    d_artist: str,
    d_album: str,
    tracklist: Optional[List[Dict[str, Any]]] = None,
    orig_context: str = "",
) -> Tuple[float, Optional[Dict[str, Any]]]:
    """Streng verifizierte Bewertung fuer Discogs-Releases:
    Prueft echte Kuenstler- und Album-/Tracklisten-Uebereinstimmung statt Blind-Matching."""
    if _is_audiobook_or_spokenword([], d_artist, orig_title, d_album, orig_artist, orig_album):
        return 0.0, None
    artist_sim = max(
        _token_similarity(orig_artist, d_artist),
        _token_similarity(_clean_query_artist(orig_artist), _clean_query_artist(d_artist)),
    )
    if artist_sim < 0.65 and d_artist.lower() not in ("various", "various artists"):
        return 0.0, None

    if tracklist:
        best_trk_score = 0.0
        best_trk: Optional[Dict[str, Any]] = None
        for idx, item in enumerate(tracklist, start=1):
            if not isinstance(item, dict):
                continue
            cand_title = str(item.get("title") or "").strip()
            if not cand_title:
                continue
            cand_dur = _parse_discogs_duration(item.get("duration"))
            sc = _score_text_candidate(
                orig_artist,
                orig_title,
                orig_duration,
                d_artist if d_artist.lower() not in ("various", "various artists") else orig_artist,
                cand_title,
                cand_dur,
                0.90,
                cand_album=d_album,
                orig_album=orig_album,
                orig_context=orig_context,
            )
            if orig_album and _token_similarity(orig_album, d_album) >= 0.70 and sc > 0:
                sc = min(0.96, round(sc + 0.04, 2))
            if sc > best_trk_score:
                best_trk_score = sc
                pos_str = str(item.get("position") or "").strip()
                m_pos = re.search(r"\d+", pos_str)
                best_trk = {
                    "position": int(m_pos.group(0)) if m_pos else idx,
                    "title": cand_title,
                    "durationSec": cand_dur or orig_duration,
                }
        return best_trk_score, best_trk

    if _is_speed_reverb_mismatch(
        f"{orig_artist} {orig_title} {orig_album} {orig_context}",
        f"{d_artist} {d_album}",
    ):
        return 0.0, None

    # Ohne Trackliste: nur akzeptieren, wenn Album oder Single-Titel wirklich uebereinstimmt
    album_sim = _token_similarity(orig_album, d_album) if orig_album else 0.0
    title_vs_release_sim = max(
        _token_similarity(orig_title, d_album),
        _token_similarity(_clean_query_title(orig_title), _clean_query_title(d_album)),
    )
    best_rel_sim = max(album_sim, title_vs_release_sim)
    if best_rel_sim < 0.65:
        return 0.0, None
    # Ohne verifizierte Trackliste niemals ueber 0.79 bewerten (kein ungeprueftes Auto-Tagging)
    combined = min(0.79, round(0.45 * artist_sim + 0.45 * best_rel_sim, 2))
    return combined, None


async def _fetch_discogs_release_detail(release_id: Any) -> Optional[Dict[str, Any]]:
    rid = str(release_id or "").strip()
    if not rid or not DISCOGS_TOKEN:
        return None
    cached = cache_get("discogs_rel", rid)
    if cached is not None:
        return cached
    await discogs_limiter.acquire()
    url = f"https://api.discogs.com/releases/{quote(rid)}"
    data, status = await asyncio.to_thread(
        _http_get_json_status,
        url,
        {
            "User-Agent": MB_USER_AGENT,
            "Authorization": f"Discogs token={DISCOGS_TOKEN}",
        },
    )
    if data is not None:
        cache_put("discogs_rel", rid, data)
    elif status == 404:
        cache_put("discogs_rel", rid, {})
    return data


async def _fetch_mb_recording_by_id(mb_recording_id: str) -> Optional[Dict[str, Any]]:
    cached = cache_get("mb_rec_id", mb_recording_id)
    if cached is not None:
        return cached
    await mb_limiter.acquire()
    url = f"https://musicbrainz.org/ws/2/recording/{quote(mb_recording_id)}?inc=artists+releases+release-groups+isrcs+media&fmt=json"
    data = await asyncio.to_thread(
        _http_get_json, url, {"User-Agent": MB_USER_AGENT, "Accept": "application/json"}
    )
    if data and data.get("id"):
        cache_put("mb_rec_id", mb_recording_id, data)
    return data


async def _resolve_album_release_cached(
    artist: str,
    album: str,
    expected_track_count: int = 0,
    force_refresh: bool = False,
) -> Optional[Dict[str, Any]]:
    """Loest ein komplettes Studio-Album mit genau 1 Katalog-Abfrage (iTunes -> Deezer) inkl. voller Trackliste auf.
    Spart bei einem 14-Track-Album 13+ Einzel-API-Calls und verhindert einzelne Review-Ausreisser."""
    clean_artist = _clean_query_artist(artist) or artist.strip()
    clean_album = _clean_query_title(album) or album.strip()
    if not clean_album or _is_unknown_artist(clean_artist):
        return None

    orig_alb_blob = f"{artist} {album}"
    alb_key = hashlib.sha1(
        f"v1|{clean_artist.lower()}|{clean_album.lower()}".encode("utf-8")
    ).hexdigest()
    if not force_refresh:
        cached = cache_get("album_release", alb_key)
        if cached is not None:
            return cached if cached.get("release") else None

    is_va_input = clean_artist.lower() in ("various artists", "various")
    it_search: Optional[Dict[str, Any]] = None
    dz_search: Optional[Dict[str, Any]] = None

    # 1. Apple Music / iTunes Album-Suche + 1x /lookup?entity=song (volle Trackliste + 1200px Cover!)
    term = re.sub(r"\s{2,}", " ", f"{'' if is_va_input else clean_artist} {clean_album}").strip()
    if term:
        await itunes_limiter.acquire()
        it_search_url = f"https://itunes.apple.com/search?term={quote(term)}&entity=album&limit=6"
        it_search = await asyncio.to_thread(
            _http_get_json, it_search_url, {"User-Agent": MB_USER_AGENT}
        )
        best_col: Optional[Tuple[float, Dict[str, Any]]] = None
        for col in (it_search or {}).get("results") or []:
            if not isinstance(col, dict):
                continue
            c_art = str(col.get("artistName") or "").strip()
            c_alb = str(col.get("collectionName") or "").strip()
            if not c_alb:
                continue
            if _is_speed_reverb_mismatch(orig_alb_blob, f"{c_art} {c_alb}"):
                continue
            art_sim = (
                1.0
                if is_va_input and c_art.lower() in ("various artists", "various")
                else max(
                    _token_similarity(artist, c_art),
                    _token_similarity(clean_artist, _clean_query_artist(c_art)),
                )
            )
            alb_sim = max(
                _token_similarity(album, c_alb),
                _token_similarity(clean_album, _clean_query_title(c_alb)),
            )
            if art_sim < 0.72 or alb_sim < 0.72:
                continue
            c_cnt = int(col.get("trackCount") or 0)
            score = 0.45 * art_sim + 0.55 * alb_sim
            if expected_track_count > 0 and c_cnt > 0:
                if c_cnt >= expected_track_count:
                    score += 0.04
                score -= min(0.12, abs(c_cnt - expected_track_count) * 0.008)
            if best_col is None or score > best_col[0]:
                best_col = (score, col)

        if best_col is not None and best_col[1].get("collectionId"):
            col_id = best_col[1]["collectionId"]
            await itunes_limiter.acquire()
            lookup_url = f"https://itunes.apple.com/lookup?id={quote(str(col_id))}&entity=song"
            lookup_data = await asyncio.to_thread(
                _http_get_json, lookup_url, {"User-Agent": MB_USER_AGENT}
            )
            results = (lookup_data or {}).get("results") or []
            col_meta = best_col[1]
            tracklist: List[Dict[str, Any]] = []
            for item in results:
                if not isinstance(item, dict):
                    continue
                if item.get("wrapperType") == "collection":
                    col_meta = item
                elif item.get("wrapperType") == "track" and item.get("kind") in (None, "song"):
                    t_title = str(item.get("trackName") or "").strip()
                    if not t_title:
                        continue
                    tracklist.append(
                        {
                            "position": int(item.get("trackNumber") or (len(tracklist) + 1)),
                            "title": t_title,
                            "artist": str(item.get("artistName") or col_meta.get("artistName") or "").strip(),
                            "durationSec": int(round(float(item.get("trackTimeMillis") or 0) / 1000.0)),
                        }
                    )
            if tracklist:
                c_art = str(col_meta.get("artistName") or artist).strip()
                c_alb = str(col_meta.get("collectionName") or album).strip()
                c_year = str(col_meta.get("releaseDate") or "")[:4]
                c_genre = str(col_meta.get("primaryGenreName") or "").strip()
                raw_art = str(col_meta.get("artworkUrl100") or col_meta.get("artworkUrl60") or "").strip()
                c_cov = re.sub(r"/\d+x\d+bb\.", "/1200x1200bb.", raw_art) if raw_art else ""
                bundle = {
                    "provider": "itunes",
                    "coverUrl": c_cov,
                    "coverSource": "Apple Music / iTunes",
                    "genre": c_genre,
                    "year": c_year,
                    "release": {
                        "releaseId": f"itunes-{col_id}",
                        "title": c_alb,
                        "albumArtist": c_art,
                        "year": c_year,
                        "country": str(col_meta.get("country") or "XW"),
                        "format": "Digital Media (Apple Music / iTunes)",
                        "trackCount": max(len(tracklist), int(col_meta.get("trackCount") or len(tracklist))),
                        "isCompilation": c_art.lower() in ("various artists", "various"),
                        "isRemixAlbum": (
                            "remix" in c_alb.lower()
                            or bool(_detect_speed_reverb_variants(c_alb))
                        ),
                        "matchScore": round(min(0.96, best_col[0]), 2),
                        "tracklist": tracklist,
                    },
                }
                cache_put("album_release", alb_key, bundle)
                return bundle

    # 2. Deezer Album-Suche + 1x /album/<id> Fallback (volle Trackliste + 1000px Cover)
    if term:
        await deezer_limiter.acquire()
        dz_search_url = f"https://api.deezer.com/search/album?q={quote(term)}&limit=6"
        dz_search = await asyncio.to_thread(
            _http_get_json, dz_search_url, {"User-Agent": MB_USER_AGENT}
        )
        best_dz_alb: Optional[Tuple[float, Dict[str, Any]]] = None
        for alb_item in (dz_search or {}).get("data") or []:
            if not isinstance(alb_item, dict):
                continue
            d_art = str((alb_item.get("artist") or {}).get("name") or "").strip()
            d_alb = str(alb_item.get("title") or "").strip()
            if not d_alb:
                continue
            if _is_speed_reverb_mismatch(orig_alb_blob, f"{d_art} {d_alb}"):
                continue
            art_sim = (
                1.0
                if is_va_input and d_art.lower() in ("various artists", "various")
                else max(
                    _token_similarity(artist, d_art),
                    _token_similarity(clean_artist, _clean_query_artist(d_art)),
                )
            )
            alb_sim = max(
                _token_similarity(album, d_alb),
                _token_similarity(clean_album, _clean_query_title(d_alb)),
            )
            if art_sim < 0.72 or alb_sim < 0.72:
                continue
            d_cnt = int(alb_item.get("nb_tracks") or 0)
            score = 0.45 * art_sim + 0.55 * alb_sim
            if expected_track_count > 0 and d_cnt > 0:
                if d_cnt >= expected_track_count:
                    score += 0.04
                score -= min(0.12, abs(d_cnt - expected_track_count) * 0.008)
            if best_dz_alb is None or score > best_dz_alb[0]:
                best_dz_alb = (score, alb_item)

        if best_dz_alb is not None and best_dz_alb[1].get("id"):
            dz_id = best_dz_alb[1]["id"]
            await deezer_limiter.acquire()
            dz_detail_url = f"https://api.deezer.com/album/{quote(str(dz_id))}"
            dz_detail = await asyncio.to_thread(
                _http_get_json, dz_detail_url, {"User-Agent": MB_USER_AGENT}
            )
            raw_trks = ((dz_detail or {}).get("tracks") or {}).get("data") or []
            tracklist = []
            for idx_t, t_item in enumerate(raw_trks, start=1):
                if not isinstance(t_item, dict):
                    continue
                t_title = str(t_item.get("title") or "").strip()
                if not t_title:
                    continue
                tracklist.append(
                    {
                        "position": int(t_item.get("track_position") or idx_t),
                        "title": t_title,
                        "artist": str((t_item.get("artist") or {}).get("name") or "").strip(),
                        "durationSec": int(t_item.get("duration") or 0),
                    }
                )
            if tracklist:
                d_art = str(((dz_detail or {}).get("artist") or {}).get("name") or (best_dz_alb[1].get("artist") or {}).get("name") or artist).strip()
                d_alb = str((dz_detail or {}).get("title") or best_dz_alb[1].get("title") or album).strip()
                d_year = str((dz_detail or {}).get("release_date") or "")[:4]
                genres_data = ((dz_detail or {}).get("genres") or {}).get("data") or []
                d_genre = str(genres_data[0].get("name") or "").strip() if genres_data and isinstance(genres_data[0], dict) else ""
                d_cov = str((dz_detail or {}).get("cover_xl") or best_dz_alb[1].get("cover_xl") or best_dz_alb[1].get("cover_big") or "").strip()
                bundle = {
                    "provider": "deezer",
                    "coverUrl": d_cov,
                    "coverSource": "Deezer High-Res",
                    "genre": d_genre,
                    "year": d_year,
                    "release": {
                        "releaseId": f"deezer-{dz_id}",
                        "title": d_alb,
                        "albumArtist": d_art,
                        "year": d_year,
                        "country": "XW",
                        "format": "Digital Media (Deezer)",
                        "trackCount": max(len(tracklist), int((dz_detail or {}).get("nb_tracks") or len(tracklist))),
                        "isCompilation": d_art.lower() in ("various artists", "various"),
                        "isRemixAlbum": (
                            "remix" in d_alb.lower()
                            or bool(_detect_speed_reverb_variants(d_alb))
                        ),
                        "matchScore": round(min(0.95, best_dz_alb[0]), 2),
                        "tracklist": tracklist,
                    },
                }
                cache_put("album_release", alb_key, bundle)
                return bundle

    # Negativ-Cache nur speichern, wenn mindestens ein Dienst erreichbar war
    if it_search is not None or (term and dz_search is not None):
        cache_put("album_release", alb_key, {})
    return None


def _match_track_against_album_bundle(
    track: Dict[str, Any],
    album_bundle: Dict[str, Any],
    orig_context: str = "",
) -> Optional[Tuple[float, Dict[str, Any]]]:
    """Matcht einen Track lokal in < 1 ms streng gegen eine voraufgeloeste Album-Trackliste."""
    rel = album_bundle.get("release")
    if not isinstance(rel, dict):
        return None
    tracklist = rel.get("tracklist") or []
    if not tracklist:
        return None
    t_artist = str(track.get("artist") or "").strip()
    t_title = str(track.get("title") or "").strip()
    t_album = str(track.get("album") or "").strip()
    t_dur = int(track.get("durationSec") or 0)
    raw_tn = str(track.get("trackNumber") or "").strip()
    t_pos = int(raw_tn) if raw_tn.isdigit() else 0
    alb_artist = str(rel.get("albumArtist") or t_artist).strip()
    alb_title = str(rel.get("title") or t_album).strip()
    is_comp = bool(rel.get("isCompilation"))

    best: Optional[Tuple[float, Dict[str, Any]]] = None
    for item in tracklist:
        if not isinstance(item, dict):
            continue
        cand_title = str(item.get("title") or "").strip()
        if not cand_title:
            continue
        cand_artist = str(item.get("artist") or alb_artist).strip() or t_artist
        cand_dur = int(item.get("durationSec") or 0)
        cand_pos = int(item.get("position") or 0)
        sc = _score_text_candidate(
            t_artist if (is_comp or not _is_unknown_artist(t_artist)) else alb_artist,
            t_title,
            t_dur,
            cand_artist,
            cand_title,
            cand_dur,
            0.94,
            cand_album=alb_title,
            orig_album=t_album,
            orig_context=orig_context,
        )
        if sc <= 0.0:
            continue
        if t_pos > 0 and cand_pos > 0 and t_pos == cand_pos:
            sc = min(0.97, round(sc + 0.03, 2))
        if best is None or sc > best[0]:
            best = (sc, item)
    return best


_GENERIC_DIR_NAMES_LOWER = {
    "",
    ".",
    "music",
    "musik",
    "lossless",
    "lossy",
    "low-quality",
    "_review",
    "_duplikate",
    "dj-remixes",
    "new musik",
    "downloads",
    "download",
    "unsorted",
    "singles",
    "singles & lose tracks",
    "tracks",
    "songs",
    "misc",
    "various",
    "various artists",
    "unknown",
    "unbekannt",
}
_DISC_SUBDIR_RE = re.compile(r"^(?:cd|disc|disk)\s*\d+$", re.IGNORECASE)
_YEAR_PREFIX_DIR_RE = re.compile(r"^(?:19|20)\d{2}\s*[-–—._]\s*(.+)$")


def _infer_album_from_dir(source_dir: str, dominant_artist: str = "") -> str:
    """Leitet einen sauberen Albumnamen aus dem Ordnernamen ab, wenn Dateien keine Album-Tags tragen."""
    parts = [p.strip() for p in str(source_dir or "").replace("\\", "/").split("/") if p.strip()]
    if not parts:
        return ""
    leaf = parts[-1]
    if _DISC_SUBDIR_RE.match(leaf) and len(parts) >= 2:
        leaf = parts[-2]
    if leaf.lower() in _GENERIC_DIR_NAMES_LOWER:
        return ""
    m_yr = _YEAR_PREFIX_DIR_RE.match(leaf)
    if m_yr and m_yr.group(1).strip():
        leaf = m_yr.group(1).strip()
    # Falls Ordner "Artist - Album" heisst und zum dominanten Kuenstler passt, Kuenstler-Praefix abziehen
    if " - " in leaf:
        left, right = leaf.split(" - ", 1)
        if right.strip() and dominant_artist and _token_similarity(left, dominant_artist) >= 0.78:
            leaf = right.strip()
    if dominant_artist and _token_similarity(leaf, dominant_artist) >= 0.90:
        # Ordner heisst nur wie der Kuenstler selbst (z. B. "/music/Daft Punk/") -> kein Albumname
        return ""
    return leaf if len(leaf) >= 2 else ""


async def _pre_resolve_album_folders(
    tracks: List[Dict[str, Any]],
    indices: List[int],
    force_refresh: bool = False,
) -> Dict[int, Dict[str, Any]]:
    """Gruppiert Tracks nach (sourceDir, album) (oder Ordnername-Fallback) und loest jedes Album mit >= 2 Tracks in 1 Katalog-Abfrage auf."""
    # Erst pro Ordner dominanten Kuenstler ermitteln, damit Ordnername-Fallback Artist-Praefixe sauber erkennt
    dir_artist_counts: Dict[str, Dict[str, int]] = {}
    for idx in indices:
        if idx < 0 or idx >= len(tracks):
            continue
        t = tracks[idx]
        if not isinstance(t, dict):
            continue
        sdir = str(t.get("sourceDir") or "").strip()
        if not sdir:
            continue
        a = str(t.get("albumArtist") or t.get("artist") or "").strip()
        if a and not _is_unknown_artist(a):
            dmap = dir_artist_counts.setdefault(sdir.lower(), {})
            dmap[a] = dmap.get(a, 0) + 1

    groups: Dict[Tuple[str, str], List[int]] = {}
    group_sample_album: Dict[Tuple[str, str], str] = {}
    for idx in indices:
        if idx < 0 or idx >= len(tracks):
            continue
        t = tracks[idx]
        if not isinstance(t, dict):
            continue
        sdir = str(t.get("sourceDir") or "").strip()
        if not sdir:
            continue
        alb = str(t.get("album") or "").strip()
        if not alb:
            dmap = dir_artist_counts.get(sdir.lower()) or {}
            dom_a = max(dmap.items(), key=lambda kv: kv[1])[0] if dmap else ""
            alb = _infer_album_from_dir(sdir, dom_a)
        if not alb:
            continue
        norm_alb = _norm_cmp(_clean_query_title(alb) or alb)
        if not norm_alb:
            continue
        key = (sdir.lower(), norm_alb)
        groups.setdefault(key, []).append(idx)
        if key not in group_sample_album:
            group_sample_album[key] = alb

    album_jobs: List[Tuple[str, str, List[int]]] = []
    for key, idxs in groups.items():
        if len(idxs) < 2:
            continue
        # Dominanten Kuenstler des Album-Ordners bestimmen
        artist_counts: Dict[str, int] = {}
        sample_album = group_sample_album.get(key, "")
        for i in idxs:
            t = tracks[i]
            a = str(t.get("albumArtist") or t.get("artist") or "").strip()
            if a and not _is_unknown_artist(a):
                artist_counts[a] = artist_counts.get(a, 0) + 1
        if not artist_counts or not sample_album:
            continue
        dominant_artist = max(artist_counts.items(), key=lambda kv: kv[1])[0]
        if len(artist_counts) >= 4 and dominant_artist.lower() != "various artists":
            dominant_artist = "Various Artists"
        album_jobs.append((dominant_artist, sample_album, idxs))

    if not album_jobs:
        return {}

    result_by_idx: Dict[int, Dict[str, Any]] = {}

    async def _resolve_one(_pos: int, job: Tuple[str, str, List[int]]) -> None:
        dom_artist, alb_name, idxs = job
        bundle = await _resolve_album_release_cached(
            dom_artist, alb_name, expected_track_count=len(idxs), force_refresh=force_refresh
        )
        if bundle and bundle.get("release"):
            for i in idxs:
                result_by_idx[i] = bundle

    await _run_parallel_workers(album_jobs, _resolve_one, concurrency=ANALYZE_CONCURRENCY)
    if result_by_idx:
        print(
            f"[Lydra] Album-First Turbo: {len(set(id(b) for b in result_by_idx.values()))} Alben voraufgeloest ({len(result_by_idx)} Tracks direkt zuordenbar).",
            flush=True,
        )
    return result_by_idx


async def lookup_track_metadata(
    track: Dict[str, Any],
    cfg: Dict[str, Any],
    force_refresh: bool = False,
    use_audio_id: bool = False,
    album_bundle: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, Any], bool, Optional[str]]:
    """Fuehrt gecachte, rate-limitierte Live-Abfragen fuer einen Track aus (Read-Only).
    Mit use_audio_id=True wird die Audio-Wellenform (AcoustID / ShazamIO) priorisiert,
    um auch falsch getaggte Dateien (z. B. falsche Hoerspiel-Tags) sicher zu reparieren."""
    artist = (track.get("artist") or "").strip()
    title = (track.get("title") or "").strip()
    album = (track.get("album") or "").strip()
    duration_sec_track = int(track.get("durationSec") or 0)
    raw_pos = track.get("matchedReleaseTrackPos")
    track_pos = int(raw_pos) if isinstance(raw_pos, int) and raw_pos > 0 else 1

    cache_hit = False
    candidates: List[Dict[str, Any]] = []
    available_releases: List[Dict[str, Any]] = []
    matched_release: Optional[Dict[str, Any]] = None
    acoustid_fallback_release: Optional[Dict[str, Any]] = None
    fallback_cover_url: Optional[str] = None
    fallback_cover_source: str = "Cover Art Archive"
    active_source: str = str(track.get("activeSource") or "musicbrainz")
    mb_recording_id = None if use_audio_id else track.get("mbRecordingId")
    mb_artist_id = None if use_audio_id else track.get("mbArtistId")
    acoustid_id = track.get("acoustidId")
    confidence = 0.0 if use_audio_id else float(track.get("acoustidConfidence") or 0.0)
    threshold = float(cfg.get("confidenceThreshold", CONFIDENCE_THRESHOLD))
    err_msg: Optional[str] = None
    audio_id_verified = False
    verified_artist = artist
    verified_title = title
    verified_album = album
    verified_year = str(track.get("year") or "")
    verified_genre = str(track.get("genre") or "")
    verified_isrc = str(track.get("isrc") or "")

    full_path = safe_resolve_under_music(track["sourceRelativePath"])

    orig_tags = track.get("originalTags") or {}
    orig_context_parts = [
        str(orig_tags.get("artist") or "").strip(),
        str(orig_tags.get("title") or "").strip(),
        str(orig_tags.get("album") or "").strip(),
        str(track.get("fileName") or "").strip(),
        str(track.get("sourceDir") or "").strip(),
    ]
    orig_context = " ".join(p for p in orig_context_parts if p)
    orig_variant_blob = " ".join(p for p in [artist, title, album, orig_context] if p)
    orig_variants = _detect_speed_reverb_variants(orig_variant_blob)
    has_untagged_mystery_audio = (
        use_audio_id
        and not orig_variants
        and _is_unknown_artist(artist)
        and (not title or title.lower() in ("unbekannt", "unknown", "track"))
    )
    active_orig_context = "" if has_untagged_mystery_audio else orig_context

    # 5a-0. Album-First Turbo-Match (0 API-Calls: lokaler Abgleich gegen voraufgeloeste Album-Trackliste!)
    album_prematched = False
    if album_bundle and not use_audio_id:
        alb_match = _match_track_against_album_bundle(
            track, album_bundle, orig_context=active_orig_context
        )
        if alb_match is not None and alb_match[0] >= threshold:
            alb_score, alb_item = alb_match
            rel_obj = album_bundle["release"]
            alb_provider = str(album_bundle.get("provider") or "itunes")
            alb_art = str(alb_item.get("artist") or rel_obj.get("albumArtist") or artist).strip()
            alb_tit = str(alb_item.get("title") or title).strip()
            alb_pos = int(alb_item.get("position") or track_pos or 1)
            alb_year = str(album_bundle.get("year") or rel_obj.get("year") or verified_year).strip()
            alb_genre = str(album_bundle.get("genre") or "").strip()
            alb_cov = str(album_bundle.get("coverUrl") or "").strip()
            if alb_cov and not fallback_cover_url:
                fallback_cover_url = alb_cov
                fallback_cover_source = str(album_bundle.get("coverSource") or "Apple Music / iTunes")
            if alb_genre and not verified_genre:
                verified_genre = alb_genre
            if alb_year and not verified_year:
                verified_year = alb_year
            available_releases.append(rel_obj)
            matched_release = rel_obj
            active_source = alb_provider
            confidence = max(confidence, alb_score)
            candidates.append(
                {
                    "provider": alb_provider,
                    "artist": alb_art,
                    "albumArtist": str(rel_obj.get("albumArtist") or alb_art),
                    "title": alb_tit,
                    "album": str(rel_obj.get("title") or album),
                    "year": alb_year,
                    "genre": alb_genre,
                    "trackNumber": str(alb_pos).zfill(2) if alb_pos > 0 else "",
                    "confidence": alb_score,
                    "notes": "Album-First Turbo-Treffer (volle Album-Trackliste verifiziert)",
                }
            )
            cache_hit = True
            album_prematched = True

    # 5a-1. AcoustID Chromaprint Audio-Fingerprint (echte Wellenform-Erkennung via fpcalc)
    if not album_prematched and ACOUSTID_API_KEY and (use_audio_id or not acoustid_id or force_refresh):
        fp_cache_key = hashlib.sha1(
            f"{track['sourceRelativePath']}|{track.get('sizeBytes', 0)}".encode("utf-8")
        ).hexdigest()
        fp_cached = None if force_refresh else cache_get("fingerprint", fp_cache_key)
        if fp_cached is not None:
            cache_hit = True
            fp_cand_blob = f"{fp_cached.get('artist') or ''} {fp_cached.get('title') or ''} {fp_cached.get('album') or ''}"
            fp_variant_ok = has_untagged_mystery_audio or not _is_speed_reverb_mismatch(
                orig_variant_blob, fp_cand_blob
            )
            if fp_variant_ok:
                acoustid_id = fp_cached.get("acoustidId")
                if fp_cached.get("mbRecordingId"):
                    mb_recording_id = fp_cached["mbRecordingId"]
                if fp_cached.get("score"):
                    sc = float(fp_cached["score"])
                    if sc >= threshold:
                        confidence = max(confidence, sc)
                        audio_id_verified = True
                if isinstance(fp_cached.get("release"), dict):
                    acoustid_fallback_release = fp_cached["release"]
                if fp_cached.get("artist") and fp_cached.get("title"):
                    verified_artist = fp_cached["artist"]
                    verified_title = fp_cached["title"]
                    if fp_cached.get("album"):
                        verified_album = fp_cached["album"]
                    candidates.append(
                        {
                            "provider": "musicbrainz",
                            "artist": verified_artist,
                            "albumArtist": (
                                acoustid_fallback_release["albumArtist"]
                                if acoustid_fallback_release
                                else verified_artist
                            ),
                            "title": verified_title,
                            "album": verified_album,
                            "year": verified_year,
                            "confidence": round(float(fp_cached.get("score") or 0.0), 2),
                            "mbRecordingId": mb_recording_id,
                            "notes": "Chromaprint Audio-Fingerprint via AcoustID (Cache)",
                        }
                    )
        elif full_path.exists():
            fp_res = await asyncio.to_thread(_compute_fpcalc, full_path)
            if fp_res:
                duration_sec, fingerprint = fp_res
                await acoustid_limiter.acquire()
                url = (
                    f"https://api.acoustid.org/v2/lookup?client={quote(ACOUSTID_API_KEY)}"
                    f"&meta=recordings+releasegroups+compress&duration={duration_sec}&fingerprint={quote(fingerprint)}"
                )
                ac_data = await asyncio.to_thread(
                    _http_get_json, url, {"User-Agent": MB_USER_AGENT}
                )
                if ac_data and ac_data.get("results"):
                    best = max(ac_data["results"], key=lambda r: float(r.get("score") or 0.0))
                    acoustid_id = best.get("id")
                    score = round(float(best.get("score") or 0.0), 2)
                    rec0 = _pick_best_acoustid_recording(
                        best.get("recordings") or [],
                        duration_sec_track or duration_sec,
                        "" if use_audio_id else artist,
                        "" if use_audio_id else title,
                        orig_variant_blob="" if has_untagged_mystery_audio else orig_variant_blob,
                    )
                    rec_id = rec0.get("id") if rec0 else None
                    if rec_id:
                        mb_recording_id = rec_id
                    if score >= threshold and rec0:
                        confidence = max(confidence, score)
                        audio_id_verified = True
                    if rec0:
                        rec_artist = ((rec0.get("artists") or [{}])[0].get("name") or artist).strip()
                        rec_title = (rec0.get("title") or title).strip()
                        rgs = rec0.get("releasegroups") or []
                        if not has_untagged_mystery_audio:
                            rgs = [
                                g
                                for g in rgs
                                if not _is_speed_reverb_mismatch(
                                    orig_variant_blob,
                                    f"{rec_artist} {rec_title} {g.get('title') or ''}",
                                )
                            ]
                        # Studio-Album gegenueber Compilation bevorzugen
                        rgs_sorted = sorted(
                            rgs,
                            key=lambda g: (
                                0 if str(g.get("type") or "").lower() == "album" and "compilation" not in [s.lower() for s in (g.get("secondarytypes") or [])] else 1
                            ),
                        )
                        rg_album = album
                        if rgs_sorted:
                            rg0 = rgs_sorted[0]
                            rg_album = rg0.get("title") or album
                            rg_sec = [s.lower() for s in (rg0.get("secondarytypes") or [])]
                            rg_is_comp = "compilation" in rg_sec
                            acoustid_fallback_release = {
                                "releaseId": f"acoustid-{rg0.get('id') or rec_id or 'rg'}",
                                "title": rg_album,
                                "albumArtist": "Various Artists" if rg_is_comp else rec_artist,
                                "year": verified_year,
                                "country": "XW",
                                "format": "Digital Media",
                                "trackCount": 1,
                                "isCompilation": rg_is_comp,
                                "isRemixAlbum": (
                                    "remix" in rg_sec
                                    or "remix" in rg_album.lower()
                                    or bool(_detect_speed_reverb_variants(rg_album))
                                ),
                                "matchScore": score,
                                "tracklist": [
                                    {
                                        "position": track_pos,
                                        "title": rec_title,
                                        "durationSec": duration_sec_track or duration_sec,
                                    }
                                ],
                            }
                        if score >= threshold:
                            verified_artist = rec_artist
                            verified_title = rec_title
                            if rg_album:
                                verified_album = rg_album
                        candidates.append(
                            {
                                "provider": "musicbrainz",
                                "artist": rec_artist,
                                "albumArtist": (
                                    acoustid_fallback_release["albumArtist"]
                                    if acoustid_fallback_release
                                    else rec_artist
                                ),
                                "title": rec_title,
                                "album": rg_album,
                                "year": verified_year,
                                "confidence": score,
                                "mbRecordingId": rec_id,
                                "notes": "Chromaprint Audio-Fingerprint via AcoustID",
                            }
                        )
                        cache_put(
                            "fingerprint",
                            fp_cache_key,
                            {
                                "acoustidId": acoustid_id,
                                "mbRecordingId": mb_recording_id,
                                "score": score,
                                "artist": rec_artist,
                                "title": rec_title,
                                "album": rg_album,
                                "release": acoustid_fallback_release,
                            },
                        )

    shazam_attempted = False

    async def _run_shazam_step() -> None:
        nonlocal cache_hit, fallback_cover_url, fallback_cover_source, audio_id_verified
        nonlocal confidence, verified_artist, verified_title, verified_album
        nonlocal verified_year, verified_genre, verified_isrc, matched_release, active_source
        nonlocal shazam_attempted
        if shazam_attempted or not (
            SHAZAMIO_AVAILABLE
            and bool(cfg.get("enableShazamFallback", True))
            and not audio_id_verified
            and full_path.exists()
        ):
            return
        shazam_attempted = True
        sh_key = hashlib.sha1(
            f"shazam|{track['sourceRelativePath']}|{track.get('sizeBytes', 0)}".encode("utf-8")
        ).hexdigest()
        sh_data = None if force_refresh else cache_get("shazam", sh_key)
        # Leere Negativ-Caches aus frueheren Rate-Limit-Laeufen ignorieren, damit Review-Rescans immer neu pruefen
        if sh_data and sh_data.get("artist") and sh_data.get("title"):
            cache_hit = True
        else:
            sh_status, sh_data = await _recognize_with_shazam(full_path)
            if sh_status == "match" and sh_data:
                cache_put("shazam", sh_key, sh_data)
            else:
                sh_data = None

        if sh_data and sh_data.get("artist") and sh_data.get("title"):
            sh_artist = str(sh_data["artist"]).strip()
            sh_title = str(sh_data["title"]).strip()
            sh_album = str(sh_data.get("album") or "").strip()
            sh_variant_ok = has_untagged_mystery_audio or not _is_speed_reverb_mismatch(
                orig_variant_blob, f"{sh_artist} {sh_title} {sh_album}"
            )
            if sh_variant_ok:
                sh_year = str(sh_data.get("year") or "").strip()
                sh_genre = str(sh_data.get("genre") or "").strip()
                sh_isrc = str(sh_data.get("isrc") or "").strip()
                sh_cov = str(sh_data.get("coverUrl") or "").strip()
                if sh_cov and not fallback_cover_url:
                    fallback_cover_url = sh_cov
                    fallback_cover_source = "ShazamIO"
                sh_conf = 0.94
                audio_id_verified = True
                confidence = max(confidence, sh_conf)
                verified_artist = sh_artist
                verified_title = sh_title
                if sh_album:
                    verified_album = sh_album
                if sh_year:
                    verified_year = sh_year
                if sh_genre:
                    verified_genre = sh_genre
                if sh_isrc:
                    verified_isrc = sh_isrc
                sh_rel = {
                    "releaseId": f"shazam-{sh_data.get('shazamKey') or hashlib.sha1(f'{sh_artist}|{sh_album or sh_title}'.encode('utf-8')).hexdigest()[:10]}",
                    "title": sh_album or sh_title,
                    "albumArtist": sh_artist,
                    "year": sh_year or verified_year,
                    "country": "XW",
                    "format": "Digital Media (ShazamIO Audio-ID)",
                    "trackCount": 1,
                    "isCompilation": False,
                    "isRemixAlbum": (
                        "remix" in (sh_album or "").lower()
                        or bool(_detect_speed_reverb_variants(sh_album))
                    ),
                    "matchScore": sh_conf,
                    "tracklist": [
                        {
                            "position": track_pos,
                            "title": sh_title,
                            "durationSec": duration_sec_track,
                        }
                    ],
                }
                available_releases.append(sh_rel)
                matched_release = sh_rel
                active_source = "shazamio"
                candidates.append(
                    {
                        "provider": "shazamio",
                        "artist": sh_artist,
                        "albumArtist": sh_artist,
                        "title": sh_title,
                        "album": sh_album or verified_album,
                        "year": sh_year or verified_year,
                        "genre": sh_genre,
                        "confidence": sh_conf,
                        "notes": "Echte Audio-Wellenform-Erkennung via ShazamIO (Musik-ID)",
                    }
                )

    # 5a-2. ShazamIO vor der Textsuche NUR bei expliziter Audio-ID-Anforderung oder unbekanntem Kuenstler!
    # Fuer normal getaggte Tracks laufen erst MusicBrainz -> Discogs -> Deezer -> iTunes (kein Shazam-Rate-Limit).
    if not album_prematched and (use_audio_id or _is_unknown_artist(artist)):
        await _run_shazam_step()

    # 5b. MusicBrainz Lookup:
    # (1) Direkter MBID-Lookup, wenn AcoustID eine exakte Recording-ID geliefert hat
    direct_mb_rec: Optional[Dict[str, Any]] = None
    if not album_prematched and mb_recording_id and audio_id_verified:
        direct_mb_rec = await _fetch_mb_recording_by_id(str(mb_recording_id))

    if direct_mb_rec and direct_mb_rec.get("id"):
        ac_list = direct_mb_rec.get("artist-credit") or []
        mb_artist = (
            "".join(
                (item.get("name") or item.get("artist", {}).get("name") or "") + (item.get("joinphrase") or "")
                for item in ac_list
            ).strip()
            or verified_artist
        )
        # Nur bei einzelnem eigenstaendigem Kuenstler/Band die MBID setzen (nicht bei Multi-Artist-Kollabs)
        if len(ac_list) == 1 and ac_list[0].get("artist", {}).get("id"):
            mb_artist_id = ac_list[0]["artist"]["id"]
        mb_title = str(direct_mb_rec.get("title") or verified_title).strip()
        isrcs = direct_mb_rec.get("isrcs") or []
        if isrcs and not verified_isrc:
            verified_isrc = str(isrcs[0])
        mb_rels = _pick_best_mb_releases(
            direct_mb_rec.get("releases") or [],
            verified_album,
            mb_artist,
            verified_year,
            track_pos,
            mb_title,
            duration_sec_track,
            max(0.92, confidence),
            orig_artist=mb_artist,
            orig_title=verified_title,
            orig_context=active_orig_context,
        )
        if mb_rels and (
            has_untagged_mystery_audio
            or not _is_speed_reverb_mismatch(orig_variant_blob, f"{mb_artist} {mb_title} {mb_rels[0]['title']}")
        ):
            available_releases = mb_rels + available_releases
            matched_release = mb_rels[0]
            active_source = "musicbrainz"
            candidates.append(
                {
                    "provider": "musicbrainz",
                    "artist": mb_artist,
                    "albumArtist": matched_release["albumArtist"],
                    "title": mb_title,
                    "album": matched_release["title"],
                    "year": matched_release["year"],
                    "confidence": round(max(0.93, confidence), 2),
                    "mbRecordingId": str(direct_mb_rec["id"]),
                    "mbReleaseId": matched_release["releaseId"],
                    "mbArtistId": mb_artist_id,
                    "notes": "MusicBrainz Direkt-Abruf ueber Audio-ID (MBID)",
                }
            )
    elif not album_prematched:
        # (2) Mehrstufige, Lucene-sichere & streng verifizierte MusicBrainz-Suche
        # (ISRC -> Escaped Strict -> Cleaned Artist+Title -> Unquoted Keyword Fallback)
        search_artist = verified_artist if audio_id_verified else artist
        search_title = verified_title if audio_id_verified else title
        search_album = verified_album if audio_id_verified else album
        cache_key = hashlib.sha1(
            f"v3|{search_artist.lower()}|{search_title.lower()}|{search_album.lower()}|{verified_isrc}|{duration_sec_track}".encode("utf-8")
        ).hexdigest()

        def _eval_mb_recordings(
            recs: List[Dict[str, Any]],
            current_best: Optional[Tuple[float, Dict[str, Any], str, Optional[str], str, List[Dict[str, Any]]]],
        ) -> Optional[Tuple[float, Dict[str, Any], str, Optional[str], str, List[Dict[str, Any]]]]:
            best_local = current_best
            for rec in (recs or [])[:8]:
                ac_list = rec.get("artist-credit") or []
                rec_artist = (
                    "".join(
                        (item.get("name") or item.get("artist", {}).get("name") or "") + (item.get("joinphrase") or "")
                        for item in ac_list
                    ).strip()
                    or search_artist
                )
                rec_artist_id = (
                    ac_list[0].get("artist", {}).get("id") if len(ac_list) == 1 else None
                )
                rec_title = str(rec.get("title") or search_title).strip()
                rec_dur = int(round(float(rec.get("length") or 0) / 1000.0))
                raw_mb_score = min(0.99, float(rec.get("score") or 0) / 100.0)

                sec_union: List[str] = []
                for rel in rec.get("releases") or []:
                    rg = rel.get("release-group") or {}
                    sec_union.extend(str(s).lower() for s in (rg.get("secondary-types") or []))

                verified_score = _score_text_candidate(
                    search_artist,
                    search_title,
                    duration_sec_track,
                    rec_artist,
                    rec_title,
                    rec_dur,
                    raw_mb_score,
                    sec_types=sec_union if sec_union and all(s in _AUDIOBOOK_SEC_TYPES for s in sec_union) else [],
                    orig_album=search_album,
                    orig_context=active_orig_context,
                )
                if verified_isrc and raw_mb_score >= 0.90 and verified_score > 0:
                    verified_score = max(verified_score, 0.95)
                if verified_score <= 0.0:
                    continue

                rels = _pick_best_mb_releases(
                    rec.get("releases") or [],
                    search_album,
                    rec_artist,
                    verified_year,
                    track_pos,
                    rec_title,
                    duration_sec_track or rec_dur,
                    verified_score,
                    orig_artist=search_artist,
                    orig_title=search_title,
                    orig_context=active_orig_context,
                )
                if not rels and (rec.get("releases") or []):
                    continue
                if best_local is None or verified_score > best_local[0] or (
                    abs(verified_score - best_local[0]) < 0.02 and len(rels) > len(best_local[5])
                ):
                    best_local = (verified_score, rec, rec_artist, rec_artist_id, rec_title, rels)
            return best_local

        best_mb: Optional[Tuple[float, Dict[str, Any], str, Optional[str], str, List[Dict[str, Any]]]] = None
        cached_mb = None if force_refresh else cache_get("mb_release", cache_key)
        if cached_mb is not None:
            cache_hit = True
            best_mb = _eval_mb_recordings(cached_mb.get("recordings") or [], best_mb)
        elif (verified_isrc or (search_title and search_title != "Unbekannt")) and not _is_mb_circuit_open():
            collected_mb_recs: List[Dict[str, Any]] = []
            had_mb_response = False
            mb_attempted = False
            mb_network_failed = False
            seen_mb_queries: Set[str] = set()

            # Versuch A: ISRC (falls ShazamIO oder Tag eine echte ISRC hat — 100 % exakt!)
            if verified_isrc:
                mb_attempted = True
                await mb_limiter.acquire()
                isrc_url = f"https://musicbrainz.org/ws/2/recording?query=isrc:{quote(verified_isrc)}&fmt=json&limit=5"
                mb_a = await asyncio.to_thread(
                    _http_get_json, isrc_url, {"User-Agent": MB_USER_AGENT, "Accept": "application/json"}
                )
                if mb_a is not None:
                    had_mb_response = True
                    recs_a = mb_a.get("recordings") or []
                    collected_mb_recs.extend(recs_a)
                    best_mb = _eval_mb_recordings(recs_a, best_mb)
                else:
                    mb_network_failed = True

            shazam_already_complete = bool(
                audio_id_verified
                and confidence >= threshold
                and verified_album
                and fallback_cover_url
            )

            # Versuch B: Streng (Lucene-escaped Titel + Kuenstler + Album)
            if (
                not shazam_already_complete
                and not mb_network_failed
                and (best_mb is None or best_mb[0] < threshold)
                and search_title
            ):
                esc_t = _escape_lucene_phrase(search_title)
                if esc_t:
                    q_parts = [f'recording:"{esc_t}"']
                    if not _is_unknown_artist(search_artist):
                        esc_a = _escape_lucene_phrase(search_artist)
                        if esc_a:
                            q_parts.append(f'artist:"{esc_a}"')
                    if search_album:
                        esc_alb = _escape_lucene_phrase(search_album)
                        if esc_alb:
                            q_parts.append(f'release:"{esc_alb}"')
                    q_b = " AND ".join(q_parts)
                    seen_mb_queries.add(q_b.lower())
                    mb_attempted = True
                    await mb_limiter.acquire()
                    mb_url = f"https://musicbrainz.org/ws/2/recording?query={quote(q_b)}&fmt=json&limit=8"
                    mb_b = await asyncio.to_thread(
                        _http_get_json, mb_url, {"User-Agent": MB_USER_AGENT, "Accept": "application/json"}
                    )
                    if mb_b is not None:
                        had_mb_response = True
                        recs_b = mb_b.get("recordings") or []
                        collected_mb_recs.extend(recs_b)
                        best_mb = _eval_mb_recordings(recs_b, best_mb)
                    else:
                        mb_network_failed = True

            # Versuch C: Bereinigter Fallback OHNE starres release:"..." (nur wenn Query sich von B unterscheidet!)
            if (
                not shazam_already_complete
                and not mb_network_failed
                and (best_mb is None or best_mb[0] < threshold)
                and search_title
                and not _is_unknown_artist(search_artist)
            ):
                clean_t = _escape_lucene_phrase(_clean_query_title(search_title))
                clean_a = _escape_lucene_phrase(_clean_query_artist(search_artist))
                if clean_t and clean_a:
                    q_fb = f'recording:"{clean_t}" AND artist:"{clean_a}"'
                    if q_fb.lower() not in seen_mb_queries:
                        seen_mb_queries.add(q_fb.lower())
                        mb_attempted = True
                        await mb_limiter.acquire()
                        mb_url_fb = f"https://musicbrainz.org/ws/2/recording?query={quote(q_fb)}&fmt=json&limit=8"
                        mb_c = await asyncio.to_thread(
                            _http_get_json, mb_url_fb, {"User-Agent": MB_USER_AGENT, "Accept": "application/json"}
                        )
                        if mb_c is not None:
                            had_mb_response = True
                            recs_c = mb_c.get("recordings") or []
                            collected_mb_recs.extend(recs_c)
                            best_mb = _eval_mb_recordings(recs_c, best_mb)
                        else:
                            mb_network_failed = True

            # Versuch D: Keyword-Fallback ohne Phrase-Anfuehrungszeichen (nur bei Sonderzeichen-Titeln wie '</c0de>')
            if (
                not shazam_already_complete
                and not mb_network_failed
                and (best_mb is None or best_mb[0] < threshold)
                and search_title
                and not _is_unknown_artist(search_artist)
            ):
                kw_t = _escape_lucene_tokens(_clean_query_title(search_title))
                kw_a = _escape_lucene_tokens(_clean_query_artist(search_artist))
                if kw_t and kw_a and (kw_t != _escape_lucene_phrase(search_title) or ":" in search_title or "/" in search_title or "." in search_title):
                    q_kw = f"recording:({kw_t}) AND artist:({kw_a})"
                    if q_kw.lower() not in seen_mb_queries:
                        seen_mb_queries.add(q_kw.lower())
                        mb_attempted = True
                        await mb_limiter.acquire()
                        mb_url_kw = f"https://musicbrainz.org/ws/2/recording?query={quote(q_kw)}&fmt=json&limit=8"
                        mb_d = await asyncio.to_thread(
                            _http_get_json, mb_url_kw, {"User-Agent": MB_USER_AGENT, "Accept": "application/json"}
                        )
                        if mb_d is not None:
                            had_mb_response = True
                            recs_d = mb_d.get("recordings") or []
                            collected_mb_recs.extend(recs_d)
                            best_mb = _eval_mb_recordings(recs_d, best_mb)
                        else:
                            mb_network_failed = True

            if mb_attempted:
                _record_mb_result(had_mb_response)

            if had_mb_response:
                # Deduplizierte Recordings im Cache speichern (max 16)
                seen_rid: Set[str] = set()
                uniq_recs: List[Dict[str, Any]] = []
                for r in collected_mb_recs:
                    rid = str(r.get("id") or "")
                    if rid and rid not in seen_rid:
                        seen_rid.add(rid)
                        uniq_recs.append(r)
                    if len(uniq_recs) >= 16:
                        break
                cache_put("mb_release", cache_key, {"recordings": uniq_recs})
            else:
                err_msg = "MusicBrainz nicht erreichbar (übersprungen)."

        if best_mb is not None:
            mb_score, top, mb_artist, found_artist_id, mb_title, mb_rels = best_mb
            confidence = max(confidence, mb_score)
            mb_recording_id = top.get("id") or mb_recording_id
            if found_artist_id:
                mb_artist_id = found_artist_id
            if mb_rels:
                available_releases = mb_rels + [
                    r for r in available_releases if r["releaseId"] not in {x["releaseId"] for x in mb_rels}
                ]
                if not audio_id_verified or mb_score >= threshold:
                    matched_release = mb_rels[0]
                    active_source = "musicbrainz"
            candidates.append(
                {
                    "provider": "musicbrainz",
                    "artist": mb_artist,
                    "albumArtist": (mb_rels[0]["albumArtist"] if mb_rels else mb_artist),
                    "title": mb_title,
                    "album": (mb_rels[0]["title"] if mb_rels else search_album),
                    "year": (mb_rels[0]["year"] if mb_rels else verified_year),
                    "confidence": mb_score,
                    "mbRecordingId": mb_recording_id,
                    "mbReleaseId": mb_rels[0]["releaseId"] if mb_rels else None,
                    "mbArtistId": mb_artist_id,
                    "notes": "Verifizierter MusicBrainz Release-Treffer",
                }
            )

    # 5c. Discogs Fallback (streng verifiziert — nie blind results[0]!)
    fallback_artist = verified_artist if audio_id_verified else artist
    fallback_title = verified_title if audio_id_verified else title
    fallback_album = verified_album if audio_id_verified else album
    fb_cache_key = hashlib.sha1(
        f"v3|{fallback_artist.lower()}|{fallback_title.lower()}|{fallback_album.lower()}|{duration_sec_track}".encode("utf-8")
    ).hexdigest()

    if (
        DISCOGS_TOKEN
        and (matched_release is None or confidence < threshold)
        and fallback_title
        and not _is_unknown_artist(fallback_artist)
    ):
        cached_discogs = None if force_refresh else cache_get("discogs", fb_cache_key)
        d_data = cached_discogs
        if d_data is not None:
            cache_hit = True
        else:
            await discogs_limiter.acquire()
            q = f"{_clean_query_artist(fallback_artist)} {_clean_query_title(fallback_title)}".strip()
            d_url = f"https://api.discogs.com/database/search?q={quote(q)}&type=release&per_page=5"
            d_data = await asyncio.to_thread(
                _http_get_json,
                d_url,
                {
                    "User-Agent": MB_USER_AGENT,
                    "Authorization": f"Discogs token={DISCOGS_TOKEN}",
                },
            )
            if d_data is not None:
                cache_put("discogs", fb_cache_key, d_data)

        if d_data and d_data.get("results"):
            best_d: Optional[Tuple[float, Dict[str, Any], str, str, str, str, str]] = None
            for r_idx, r_item in enumerate((d_data.get("results") or [])[:3]):
                d_title_full = str(r_item.get("title") or "")
                d_artist, d_album = (
                    d_title_full.split(" - ", 1) if " - " in d_title_full else (fallback_artist, d_title_full)
                )
                d_artist = d_artist.strip() or fallback_artist
                d_album = d_album.strip() or fallback_album
                # Vorpruefung auf Kuenstler-Aehnlichkeit bevor Detail-Trackliste geholt wird
                prelim_artist_sim = max(
                    _token_similarity(fallback_artist, d_artist),
                    _token_similarity(_clean_query_artist(fallback_artist), _clean_query_artist(d_artist)),
                )
                if prelim_artist_sim < 0.65 and d_artist.lower() not in ("various", "various artists"):
                    continue
                rel_detail = await _fetch_discogs_release_detail(r_item.get("id"))
                d_tracklist_raw = (
                    rel_detail.get("tracklist") if isinstance(rel_detail, dict) else None
                )
                d_score, matched_d_trk = _score_discogs_candidate(
                    fallback_artist,
                    fallback_title,
                    fallback_album,
                    duration_sec_track,
                    d_artist,
                    d_album,
                    d_tracklist_raw if isinstance(d_tracklist_raw, list) else None,
                    orig_context=active_orig_context,
                )
                if d_score < 0.65:
                    continue
                d_year = str(
                    (rel_detail.get("year") if isinstance(rel_detail, dict) else None)
                    or r_item.get("year")
                    or verified_year
                    or ""
                )
                d_formats = [str(f) for f in (r_item.get("format") or [])]
                d_fmt_str = " · ".join(d_formats[:2]) if d_formats else "Digital Media"
                d_is_comp = any("compilation" in f.lower() for f in d_formats) or d_artist.lower() == "various"
                d_trk_title = matched_d_trk["title"] if matched_d_trk else fallback_title
                d_trk_pos = matched_d_trk["position"] if matched_d_trk else track_pos
                d_trk_dur = matched_d_trk["durationSec"] if matched_d_trk else duration_sec_track
                d_track_count = (
                    len(d_tracklist_raw) if isinstance(d_tracklist_raw, list) and d_tracklist_raw else 1
                )
                d_rel = {
                    "releaseId": f"discogs-{r_item.get('id') or r_idx}",
                    "title": d_album,
                    "albumArtist": "Various Artists" if d_is_comp else d_artist,
                    "year": d_year,
                    "country": str(r_item.get("country") or "XW"),
                    "format": d_fmt_str,
                    "trackCount": d_track_count,
                    "isCompilation": d_is_comp,
                    "isRemixAlbum": (
                        "remix" in d_album.lower()
                        or bool(_detect_speed_reverb_variants(d_album))
                    ),
                    "matchScore": d_score,
                    "tracklist": [
                        {
                            "position": d_trk_pos,
                            "title": d_trk_title,
                            "durationSec": d_trk_dur,
                        }
                    ],
                }
                available_releases.append(d_rel)
                if best_d is None or d_score > best_d[0]:
                    best_d = (
                        d_score,
                        d_rel,
                        d_artist,
                        d_trk_title,
                        d_album,
                        d_year,
                        str(r_item.get("cover_image") or ""),
                    )
            if best_d is not None:
                d_score, d_rel, d_artist, d_trk_title, d_album, d_year, cov_img = best_d
                if cov_img and "spacer.gif" not in cov_img and not fallback_cover_url:
                    fallback_cover_url = cov_img
                    fallback_cover_source = "Discogs"
                candidates.append(
                    {
                        "provider": "discogs",
                        "artist": d_artist,
                        "albumArtist": d_rel["albumArtist"],
                        "title": d_trk_title,
                        "album": d_album,
                        "year": d_year,
                        "confidence": d_score,
                        "notes": "Verifizierter Discogs Tracklisten-Treffer"
                        if d_score >= 0.80
                        else "Discogs Katalog-Vorschlag (Review)",
                    }
                )
                if matched_release is None and d_score >= threshold:
                    matched_release = d_rel
                    active_source = "discogs"
                confidence = max(confidence, d_score)

    # 5c-2 + 5c-3. Deezer & Apple Music / iTunes Public API Fallbacks PARALLEL ausfuehren
    if (
        (matched_release is None or confidence < threshold)
        and fallback_title
        and fallback_title != "Unbekannt"
        and not _is_unknown_artist(fallback_artist)
    ):
        def _eval_deezer_items(
            items: List[Dict[str, Any]],
            current_best: Optional[Tuple[float, Dict[str, Any], str, str, str, str]],
        ) -> Optional[Tuple[float, Dict[str, Any], str, str, str, str]]:
            best_local = current_best
            for dz_item in (items or [])[:8]:
                dz_artist = str((dz_item.get("artist") or {}).get("name") or "").strip()
                dz_title = str(dz_item.get("title") or "").strip()
                dz_alb = dz_item.get("album") or {}
                dz_album = str(dz_alb.get("title") or fallback_album or "").strip()
                dz_dur = int(dz_item.get("duration") or 0)
                dz_score = _score_text_candidate(
                    fallback_artist,
                    fallback_title,
                    duration_sec_track,
                    dz_artist,
                    dz_title,
                    dz_dur,
                    0.90,
                    cand_album=dz_album,
                    orig_album=fallback_album,
                    orig_context=active_orig_context,
                )
                if dz_score < 0.70:
                    continue
                dz_cov = str(dz_alb.get("cover_xl") or dz_alb.get("cover_big") or dz_alb.get("cover_medium") or "")
                dz_rel = {
                    "releaseId": f"deezer-{dz_alb.get('id') or dz_item.get('id') or '0'}",
                    "title": dz_album,
                    "albumArtist": dz_artist,
                    "year": verified_year,
                    "country": "XW",
                    "format": "Digital Media (Deezer)",
                    "trackCount": 1,
                    "isCompilation": dz_artist.lower() in ("various artists", "various"),
                    "isRemixAlbum": (
                        "remix" in dz_album.lower()
                        or bool(_detect_speed_reverb_variants(dz_album))
                    ),
                    "matchScore": dz_score,
                    "tracklist": [
                        {
                            "position": track_pos,
                            "title": dz_title,
                            "durationSec": dz_dur or duration_sec_track,
                        }
                    ],
                }
                if best_local is None or dz_score > best_local[0]:
                    best_local = (dz_score, dz_rel, dz_artist, dz_title, dz_album, dz_cov)
            return best_local

        async def _fetch_deezer_step() -> Tuple[Optional[Tuple[float, Dict[str, Any], str, str, str, str]], bool]:
            best_dz_local: Optional[Tuple[float, Dict[str, Any], str, str, str, str]] = None
            cached_dz = None if force_refresh else cache_get("deezer", fb_cache_key)
            if cached_dz is not None:
                return _eval_deezer_items(cached_dz.get("data") or [], best_dz_local), True
            collected_dz: List[Dict[str, Any]] = []
            had_dz_resp = False
            await deezer_limiter.acquire()
            dz_q = f'artist:"{fallback_artist.replace(chr(34), "")}" track:"{fallback_title.replace(chr(34), "")}"'
            dz_url = f"https://api.deezer.com/search?q={quote(dz_q)}&limit=8"
            dz_1 = await asyncio.to_thread(
                _http_get_json, dz_url, {"User-Agent": MB_USER_AGENT}
            )
            if dz_1 is not None:
                had_dz_resp = True
                items_1 = dz_1.get("data") or []
                collected_dz.extend(items_1)
                best_dz_local = _eval_deezer_items(items_1, best_dz_local)

            if dz_1 is not None and (best_dz_local is None or best_dz_local[0] < threshold):
                clean_a = _clean_query_artist(fallback_artist)
                clean_t = _clean_query_title(fallback_title)
                if clean_a and clean_t:
                    await deezer_limiter.acquire()
                    dz_url_fb = f"https://api.deezer.com/search?q={quote(f'{clean_a} {clean_t}')}&limit=8"
                    dz_2 = await asyncio.to_thread(
                        _http_get_json, dz_url_fb, {"User-Agent": MB_USER_AGENT}
                    )
                    if dz_2 is not None:
                        had_dz_resp = True
                        items_2 = dz_2.get("data") or []
                        collected_dz.extend(items_2)
                        best_dz_local = _eval_deezer_items(items_2, best_dz_local)
            if had_dz_resp:
                cache_put("deezer", fb_cache_key, {"data": collected_dz[:16]})
            return best_dz_local, False

        async def _fetch_itunes_step() -> Tuple[Optional[Tuple[float, Dict[str, Any], str, str, str, str, str, str, int]], bool]:
            cached_it = None if force_refresh else cache_get("itunes", fb_cache_key)
            it_data = cached_it
            it_hit = it_data is not None
            if it_data is None:
                clean_a = _clean_query_artist(fallback_artist) or fallback_artist
                clean_t = _clean_query_title(fallback_title) or fallback_title
                term = re.sub(r"\s{2,}", " ", f"{clean_a} {clean_t}").strip()
                if term:
                    await itunes_limiter.acquire()
                    it_url = f"https://itunes.apple.com/search?term={quote(term)}&entity=song&limit=8"
                    it_data = await asyncio.to_thread(
                        _http_get_json, it_url, {"User-Agent": MB_USER_AGENT}
                    )
                    if it_data is not None:
                        cache_put("itunes", fb_cache_key, it_data)

            best_it_local: Optional[Tuple[float, Dict[str, Any], str, str, str, str, str, str, int]] = None
            if it_data and it_data.get("results"):
                for it_item in (it_data.get("results") or [])[:8]:
                    if not isinstance(it_item, dict):
                        continue
                    it_artist = str(it_item.get("artistName") or "").strip()
                    it_title = str(it_item.get("trackName") or "").strip()
                    it_album = str(it_item.get("collectionName") or fallback_album or "").strip()
                    it_dur = int(round(float(it_item.get("trackTimeMillis") or 0) / 1000.0))
                    it_score = _score_text_candidate(
                        fallback_artist,
                        fallback_title,
                        duration_sec_track,
                        it_artist,
                        it_title,
                        it_dur,
                        0.92,
                        cand_album=it_album,
                        orig_album=fallback_album,
                        orig_context=active_orig_context,
                    )
                    if it_score < 0.72:
                        continue
                    it_year = str(it_item.get("releaseDate") or "")[:4]
                    it_genre = str(it_item.get("primaryGenreName") or "").strip()
                    it_pos = int(it_item.get("trackNumber") or track_pos or 1)
                    it_count = int(it_item.get("trackCount") or 1)
                    raw_art = str(it_item.get("artworkUrl100") or it_item.get("artworkUrl60") or "").strip()
                    it_cov = re.sub(r"/\d+x\d+bb\.", "/1200x1200bb.", raw_art) if raw_art else ""
                    it_rel = {
                        "releaseId": f"itunes-{it_item.get('collectionId') or it_item.get('trackId') or '0'}",
                        "title": it_album,
                        "albumArtist": it_artist,
                        "year": it_year or verified_year,
                        "country": str(it_item.get("country") or "XW"),
                        "format": "Digital Media (Apple Music / iTunes)",
                        "trackCount": max(1, it_count),
                        "isCompilation": it_artist.lower() in ("various artists", "various"),
                        "isRemixAlbum": (
                            "remix" in it_album.lower()
                            or bool(_detect_speed_reverb_variants(it_album))
                        ),
                        "matchScore": it_score,
                        "tracklist": [
                            {
                                "position": max(1, it_pos),
                                "title": it_title,
                                "durationSec": it_dur or duration_sec_track,
                            }
                        ],
                    }
                    if best_it_local is None or it_score > best_it_local[0]:
                        best_it_local = (it_score, it_rel, it_artist, it_title, it_album, it_year, it_genre, it_cov, it_pos)
            return best_it_local, it_hit

        (best_dz, dz_hit), (best_it, it_hit) = await asyncio.gather(
            _fetch_deezer_step(), _fetch_itunes_step()
        )
        if dz_hit or it_hit:
            cache_hit = True

        # iTunes zuerst anwenden wenn es gleich gut oder besser ist (liefert zusaetzlich Jahr, Genre & Tracknummer)
        if best_it is not None:
            it_score, it_rel, it_artist, it_title, it_album, it_year, it_genre, it_cov, it_pos = best_it
            if it_cov and not fallback_cover_url:
                fallback_cover_url = it_cov
                fallback_cover_source = "Apple Music / iTunes"
            if it_genre and not verified_genre:
                verified_genre = it_genre
            if it_year and not verified_year:
                verified_year = it_year
            available_releases.append(it_rel)
            candidates.append(
                {
                    "provider": "itunes",
                    "artist": it_artist,
                    "albumArtist": it_artist,
                    "title": it_title,
                    "album": it_album,
                    "year": it_year or verified_year,
                    "genre": it_genre,
                    "trackNumber": str(it_pos).zfill(2) if it_pos > 0 else "",
                    "confidence": it_score,
                    "notes": "Verifizierter Apple Music / iTunes Katalog-Treffer",
                }
            )
            if (matched_release is None or it_score > confidence) and it_score >= threshold:
                matched_release = it_rel
                active_source = "itunes"
            confidence = max(confidence, it_score)

        if best_dz is not None:
            dz_score, dz_rel, dz_artist, dz_title, dz_album, dz_cov = best_dz
            if dz_cov and not fallback_cover_url:
                fallback_cover_url = dz_cov
                fallback_cover_source = "Deezer High-Res"
            available_releases.append(dz_rel)
            candidates.append(
                {
                    "provider": "deezer",
                    "artist": dz_artist,
                    "albumArtist": dz_artist,
                    "title": dz_title,
                    "album": dz_album,
                    "year": verified_year,
                    "confidence": dz_score,
                    "notes": "Verifizierter Deezer Katalog-Treffer",
                }
            )
            if (matched_release is None or dz_score > confidence) and dz_score >= threshold:
                matched_release = dz_rel
                active_source = "deezer"
            confidence = max(confidence, dz_score)

    # 5c-4. ShazamIO echter spaeter Fallback (nur wenn MusicBrainz + Discogs + Deezer + iTunes keinen Treffer fanden!)
    if (matched_release is None or confidence < threshold) and not shazam_attempted:
        await _run_shazam_step()

    # 5c-5. AcoustID Release-Group Fallback, falls AcoustID Treffer hatte aber kein anderer Dienst
    if matched_release is None and acoustid_fallback_release is not None and confidence >= threshold:
        available_releases.append(acoustid_fallback_release)
        matched_release = acoustid_fallback_release
        active_source = "musicbrainz"

    # Wenn MusicBrainz kurz nicht erreichbar war, aber ShazamIO/Discogs/Deezer/iTunes/AcoustID sauber gerettet hat -> kein Fehler!
    if err_msg and matched_release is not None and confidence >= threshold:
        err_msg = None

    best_cand = (
        max(candidates, key=lambda c: float(c.get("confidence") or 0.0))
        if candidates
        else None
    )

    final_artist = (best_cand["artist"] if best_cand and confidence >= threshold and best_cand.get("artist") else artist)
    final_title = (best_cand["title"] if best_cand and confidence >= threshold and best_cand.get("title") else title)
    final_album = (best_cand.get("album") if best_cand and confidence >= threshold and best_cand.get("album") else album)

    # 5d + 5e. Cover Art Archive & LRCLIB Lyrics PARALLEL ausfuehren (halbiert Netzwerklatenz!)
    async def _resolve_cover_step() -> Dict[str, Any]:
        c_patch = dict(track.get("cover") or {})
        if not cfg.get("embedCover", True):
            return c_patch
        max_cov = int(cfg.get("coverMaxSize", 1000) or 1000)
        already_embedded = bool(c_patch.get("embeddedBefore")) or c_patch.get("status") == "existing"
        needs_remote_cover = (
            not already_embedded
            or bool(cfg.get("overwriteExistingCover", False))
            or use_audio_id
        )
        rel_id = str(matched_release.get("releaseId") or "") if matched_release else ""
        is_mb_uuid = bool(rel_id) and not rel_id.startswith(
            ("discogs-", "deezer-", "itunes-", "acoustid-", "shazam-")
        )
        if is_mb_uuid and needs_remote_cover:
            cached_cov = None if force_refresh else cache_get("cover", rel_id)
            if cached_cov is not None:
                if cached_cov.get("url"):
                    c_patch = {
                        **c_patch,
                        "status": "fetched",
                        "source": "Cover Art Archive",
                        "resolution": f"<= {max_cov} px",
                        "imageUrl": cached_cov["url"],
                    }
            else:
                caa_variants = ["front-1200", "front-500"] if max_cov >= 1000 else ["front-500"]
                resolved_caa_url: Optional[str] = None
                had_404 = False
                for variant in caa_variants:
                    caa_url = f"https://coverartarchive.org/release/{rel_id}/{variant}"
                    try:
                        status_code, final_url = await asyncio.to_thread(_http_head_url, caa_url, 5)
                        if status_code == 200:
                            resolved_caa_url = final_url
                            break
                        if status_code == 404:
                            had_404 = True
                    except Exception:
                        break
                if resolved_caa_url:
                    cache_put("cover", rel_id, {"url": resolved_caa_url})
                    c_patch = {
                        **c_patch,
                        "status": "fetched",
                        "source": "Cover Art Archive",
                        "resolution": f"<= {max_cov} px",
                        "imageUrl": resolved_caa_url,
                    }
                elif had_404:
                    cache_put("cover", rel_id, {"url": None})

        if (
            fallback_cover_url
            and (use_audio_id or c_patch.get("status") not in ("fetched", "existing"))
        ):
            c_patch = {
                **c_patch,
                "status": "fetched",
                "source": fallback_cover_source,
                "resolution": f"<= {max_cov} px",
                "imageUrl": fallback_cover_url,
            }
        return c_patch

    async def _resolve_lyrics_step() -> Dict[str, Any]:
        l_patch = dict(track.get("lyrics") or {})
        if not (cfg.get("fetchLyrics", True) and final_title):
            return l_patch
        lyr_orig_blob = f"{final_artist} {final_title} {final_album} {active_orig_context}"
        lyr_variants = _detect_speed_reverb_variants(lyr_orig_blob)
        lyr_variant_tag = ",".join(sorted(lyr_variants))
        lyr_key = hashlib.sha1(
            f"v2|{final_artist.lower()}|{final_title.lower()}|{lyr_variant_tag}".encode("utf-8")
        ).hexdigest()
        cached_lyr = None if force_refresh else cache_get("lyrics", lyr_key)
        lyr_data = cached_lyr
        if lyr_data is None:
            lyr_url = f"https://lrclib.net/api/get?artist_name={quote(final_artist)}&track_name={quote(final_title)}"
            if final_album:
                lyr_url += f"&album_name={quote(final_album)}"
            if duration_sec_track and duration_sec_track > 0:
                lyr_url += f"&duration={int(round(duration_sec_track))}"
            lyr_data, lyr_status = await asyncio.to_thread(
                _http_get_json_status, lyr_url, {"User-Agent": MB_USER_AGENT}, 6
            )
            if isinstance(lyr_data, dict):
                get_blob = f"{lyr_data.get('artistName') or ''} {lyr_data.get('trackName') or ''} {lyr_data.get('albumName') or ''}"
                if _is_speed_reverb_mismatch(lyr_orig_blob, get_blob):
                    if not lyr_variants:
                        lyr_data = None
                        lyr_status = 404
                    else:
                        lyr_data = {**lyr_data, "syncedLyrics": ""}
            needs_search_fallback = (
                (lyr_data is None and lyr_status == 404)
                or (
                    isinstance(lyr_data, dict)
                    and not lyr_data.get("instrumental")
                    and not lyr_data.get("syncedLyrics")
                )
            )
            if needs_search_fallback:
                clean_art_q = _clean_query_artist(final_artist) or final_artist
                clean_tit_q = _clean_query_title(final_title) or final_title
                search_url = (
                    f"https://lrclib.net/api/search?artist_name={quote(clean_art_q)}"
                    f"&track_name={quote(clean_tit_q)}"
                )
                search_res, search_status = await asyncio.to_thread(
                    _http_get_json_status, search_url, {"User-Agent": MB_USER_AGENT}, 6
                )
                if isinstance(search_res, list) and search_res:
                    best_item: Optional[Dict[str, Any]] = None
                    best_rank = -1.0
                    for item in search_res:
                        if not isinstance(item, dict):
                            continue
                        s_art = str(item.get("artistName") or "")
                        s_tit = str(item.get("trackName") or "")
                        s_alb = str(item.get("albumName") or "")
                        if _is_speed_reverb_mismatch(lyr_orig_blob, f"{s_art} {s_tit} {s_alb}"):
                            continue
                        art_sim = max(
                            _token_similarity(final_artist, s_art),
                            _token_similarity(clean_art_q, _clean_query_artist(s_art)),
                        )
                        tit_sim = max(
                            _token_similarity(final_title, s_tit),
                            _token_similarity(clean_tit_q, _clean_query_title(s_tit)),
                        )
                        if art_sim < 0.65 or tit_sim < 0.70:
                            continue
                        item_dur = float(item.get("duration") or 0)
                        if duration_sec_track and duration_sec_track > 0 and item_dur > 0:
                            dur_diff = abs(item_dur - duration_sec_track)
                            if dur_diff > 6:
                                continue
                            dur_bonus = max(0.0, 0.25 - (dur_diff * 0.04))
                        else:
                            dur_bonus = 0.0
                        has_synced = bool((item.get("syncedLyrics") or "").strip())
                        has_plain = bool((item.get("plainLyrics") or "").strip())
                        is_inst = bool(item.get("instrumental"))
                        if not (has_synced or has_plain or is_inst):
                            continue
                        rank = art_sim + tit_sim + dur_bonus + (1.5 if has_synced else 0.0)
                        if rank > best_rank:
                            best_rank = rank
                            best_item = item
                    if best_item is not None and (
                        best_item.get("syncedLyrics") or lyr_data is None
                    ):
                        lyr_data = best_item
                        lyr_status = 200
                elif lyr_data is None and search_status not in (200, 404):
                    lyr_status = search_status

            if lyr_data is not None:
                cache_put("lyrics", lyr_key, lyr_data)
            elif lyr_status == 404:
                cache_put("lyrics", lyr_key, {})

        if lyr_data:
            if lyr_data.get("instrumental"):
                l_patch = {
                    "status": "instrumental",
                    "source": "LRCLIB",
                    "syncedLrc": "",
                    "plainText": "",
                }
            elif lyr_data.get("syncedLyrics"):
                l_patch = {
                    "status": "synced",
                    "source": "LRCLIB",
                    "syncedLrc": lyr_data["syncedLyrics"],
                    "plainText": lyr_data.get("plainLyrics") or "",
                }
            elif lyr_data.get("plainLyrics"):
                l_patch = {
                    "status": "plain",
                    "source": "LRCLIB",
                    "syncedLrc": "",
                    "plainText": lyr_data["plainLyrics"],
                }
        return l_patch

    cover_patch, lyrics_patch = await asyncio.gather(_resolve_cover_step(), _resolve_lyrics_step())

    # 5f. Optionale Essentia Audio-Analyse (Key, BPM, ReplayGain, Spektral-Heuristik)
    essentia_patch: Dict[str, Any] = {}
    if ESSENTIA_AVAILABLE and bool(cfg.get("enableEssentia", False)) and full_path.exists():
        essentia_patch = await asyncio.to_thread(_analyze_with_essentia, full_path)

    updated = dict(track)
    updated["activeSource"] = active_source
    updated["sourceCandidates"] = candidates
    updated["availableReleases"] = available_releases
    updated["matchedRelease"] = matched_release
    updated["inMatchedReleaseTracklist"] = bool(matched_release)
    updated["mbRecordingId"] = mb_recording_id
    updated["mbArtistId"] = mb_artist_id
    updated["acoustidId"] = acoustid_id
    updated["acoustidConfidence"] = confidence
    updated["cachedLookup"] = cache_hit
    updated["cover"] = cover_patch
    updated["lyrics"] = lyrics_patch
    updated["lookupError"] = err_msg
    updated["status"] = "analyzed" if track.get("status") == "pending" else track.get("status", "analyzed")
    if essentia_patch:
        if essentia_patch.get("musicalKey") and updated.get("musicalKey") in ("", "—", None):
            updated["musicalKey"] = essentia_patch["musicalKey"]
        if essentia_patch.get("camelotKey") and updated.get("camelotKey") in ("", "—", None):
            updated["camelotKey"] = essentia_patch["camelotKey"]
        if essentia_patch.get("bpm") is not None and updated.get("bpm") is None:
            updated["bpm"] = essentia_patch["bpm"]
        if essentia_patch.get("replayGainDb") is not None:
            updated["replayGainDb"] = essentia_patch["replayGainDb"]
        if essentia_patch.get("spectralCutoffKhz") is not None:
            updated["spectralCutoffKhz"] = essentia_patch["spectralCutoffKhz"]
            updated["spectralWarningOnly"] = bool(
                essentia_patch.get("spectralWarningOnly")
                and str(updated.get("codec") or "").lower() in LOSSLESS_CODECS
            )

    if best_cand and confidence >= threshold:
        in_review_folder = str(updated.get("sourceRelativePath") or "").startswith("_Review/")
        changed_core = (
            (best_cand.get("artist") and best_cand["artist"] != updated.get("artist"))
            or (best_cand.get("title") and best_cand["title"] != updated.get("title"))
            or (best_cand.get("album") and best_cand["album"] != updated.get("album"))
            or (in_review_folder and matched_release is not None)
        )
        updated["artist"] = best_cand["artist"] or updated["artist"]
        updated["albumArtist"] = best_cand["albumArtist"] or updated["albumArtist"]
        updated["title"] = best_cand["title"] or updated["title"]
        if best_cand.get("album"):
            updated["album"] = best_cand["album"]
        if best_cand.get("year"):
            updated["year"] = best_cand["year"]
        if best_cand.get("trackNumber") and not updated.get("trackNumber"):
            updated["trackNumber"] = str(best_cand["trackNumber"])
        if (verified_genre or best_cand.get("genre")) and not updated.get("genre"):
            updated["genre"] = str(verified_genre or best_cand.get("genre"))
        if verified_isrc:
            updated["isrc"] = verified_isrc
        if (use_audio_id or in_review_folder) and changed_core:
            updated["pendingReRunTagAndMove"] = True

    return updated, cache_hit, err_msg


# ---------------------------------------------------------------------------
# 6. Mutagen-Tagging (Modus 2) & Atomares Verschieben (Modus 3)
# ---------------------------------------------------------------------------
def _resize_and_convert_cover(
    img_bytes: bytes, mime: str, max_size: int, force_jpeg: bool = False
) -> Tuple[bytes, str]:
    """Skaliert Cover-Artwork per Pillow auf max_size px und konvertiert optional nach JPEG."""
    if PILImage is None or not img_bytes:
        return img_bytes, mime
    try:
        with PILImage.open(io.BytesIO(img_bytes)) as im:
            w, h = im.size
            needs_resize = max_size > 0 and (w > max_size or h > max_size)
            is_png = "png" in mime.lower() and not force_jpeg
            if not needs_resize and not force_jpeg and mime.lower() in ("image/jpeg", "image/png"):
                return img_bytes, mime
            if needs_resize:
                im.thumbnail((max_size, max_size), PILImage.Resampling.LANCZOS)
            out = io.BytesIO()
            if is_png:
                im.save(out, format="PNG", optimize=True)
                return out.getvalue(), "image/png"
            rgb = im.convert("RGB") if im.mode not in ("RGB", "L") else im
            rgb.save(out, format="JPEG", quality=90, optimize=True)
            return out.getvalue(), "image/jpeg"
    except Exception:
        return img_bytes, mime


def _format_key_tag(track: Dict[str, Any], cfg: Dict[str, Any]) -> str:
    fmt = str(cfg.get("keyFormat") or "both")
    musical = str(track.get("musicalKey") or "").strip()
    camelot = str(track.get("camelotKey") or "").strip()
    if musical in ("—", "-"):
        musical = ""
    if camelot in ("—", "-"):
        camelot = ""
    if fmt == "camelot":
        return camelot or musical
    if fmt == "musical":
        return musical or camelot
    if camelot and musical and camelot.lower() != musical.lower():
        return f"{camelot} · {musical}"
    return camelot or musical


_LRC_TS_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_LRC_OFFSET_RE = re.compile(r"^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$", re.IGNORECASE)


def _parse_lrc_to_sylt(lrc_text: str) -> List[Tuple[str, int]]:
    """Konvertiert Standard-LRC-Text ([mm:ss.xx] Zeile) in ID3v2-SYLT-Tupel (text, timestamp_ms)."""
    if not lrc_text:
        return []
    offset_ms = 0
    entries: List[Tuple[int, int, str]] = []
    order = 0
    for raw_line in lrc_text.splitlines():
        m_off = _LRC_OFFSET_RE.match(raw_line)
        if m_off:
            try:
                offset_ms = int(m_off.group(1))
            except ValueError:
                pass
            continue
        matches = list(_LRC_TS_RE.finditer(raw_line))
        if not matches:
            continue
        lyric_body = _LRC_TS_RE.sub("", raw_line).strip()
        for m in matches:
            mins = int(m.group(1))
            secs = int(m.group(2))
            frac = m.group(3) or "0"
            if len(frac) == 1:
                ms_frac = int(frac) * 100
            elif len(frac) == 2:
                ms_frac = int(frac) * 10
            else:
                ms_frac = int(frac[:3])
            ts_ms = max(0, (mins * 60 + secs) * 1000 + ms_frac + offset_ms)
            entries.append((ts_ms, order, lyric_body))
            order += 1
    entries.sort(key=lambda item: (item[0], item[1]))
    return [(text, ts_ms) for ts_ms, _, text in entries]


def _embed_vorbis_picture(path: Path, img_bytes: bytes, mime: str) -> None:
    """Bettet ein Front-Cover als METADATA_BLOCK_PICTURE in OGG/Opus ein."""
    if MutagenFile is None or Picture is None:
        return
    mf = MutagenFile(str(path), easy=False)
    if mf is None or mf.tags is None:
        return
    pic = Picture()
    pic.data = img_bytes
    pic.type = 3
    pic.mime = mime
    encoded = base64.b64encode(pic.write()).decode("ascii")
    mf.tags["metadata_block_picture"] = [encoded]
    mf.save()


def write_tags_to_audio_file(
    full_path: Path,
    track: Dict[str, Any],
    cfg: Dict[str, Any],
    is_dj_remix: bool = False,
    cover_cache: Optional[Dict[str, Optional[Tuple[bytes, str]]]] = None,
) -> Dict[str, Any]:
    """Schreibt Tags via Mutagen. Bei DJ-Remixes bleiben Artist/Titel unveraendert."""
    if MutagenFile is None or not full_path.exists():
        return {"tagged": False, "reason": "Mutagen oder Datei nicht verfuegbar"}

    orig = track.get("originalTags") or {}
    ext = full_path.suffix.lower()
    is_wav = ext == ".wav"

    try:
        easy = MutagenFile(str(full_path), easy=True)
    except Exception as exc:
        return {"tagged": False, "reason": f"Mutagen-Lesefehler ({ext}): {exc}"}
    if easy is None:
        return {"tagged": False, "reason": f"Nicht unterstuetztes Tag-Format ({ext})"}

    if easy.tags is None:
        try:
            easy.add_tags()
        except Exception:
            pass

    def _set_if_allowed(tag_key: str, value: str, allow_overwrite: bool) -> None:
        if not value or easy.tags is None:
            return
        existing = easy.tags.get(tag_key)
        if allow_overwrite or not existing or not str(existing[0]).strip():
            try:
                easy.tags[tag_key] = [value]
            except Exception:
                pass

    key_val = _format_key_tag(track, cfg)
    bpm_val = str(track["bpm"]) if isinstance(track.get("bpm"), (int, float)) and track["bpm"] else ""

    if is_dj_remix:
        # DJ-Remix-Regel: Artist & Titel NIE ueberschreiben; nur leere Zusatzfelder ergaenzen
        if cfg.get("enrichRemixEmptyFields", True):
            _set_if_allowed("genre", str(track.get("genre") or ""), False)
            _set_if_allowed("date", str(track.get("year") or ""), False)
            _set_if_allowed("bpm", bpm_val, False)
            _set_if_allowed("initialkey", key_val, False)
    else:
        _set_if_allowed("artist", str(track.get("artist") or orig.get("artist") or ""), True)
        _set_if_allowed(
            "albumartist",
            str(track.get("albumArtist") or track.get("artist") or ""),
            True,
        )
        _set_if_allowed("title", str(track.get("title") or orig.get("title") or ""), True)
        _set_if_allowed("album", str(track.get("album") or ""), True)
        _set_if_allowed("date", str(track.get("year") or ""), True)
        _set_if_allowed("tracknumber", str(track.get("trackNumber") or ""), True)
        _set_if_allowed("genre", str(track.get("genre") or ""), True)
        _set_if_allowed("isrc", str(track.get("isrc") or ""), True)
        if track.get("compilationFlag"):
            _set_if_allowed("compilation", "1", True)
        if bpm_val:
            _set_if_allowed("bpm", bpm_val, True)
        if key_val:
            _set_if_allowed("initialkey", key_val, True)
        if track.get("mbRecordingId"):
            _set_if_allowed("musicbrainz_trackid", str(track["mbRecordingId"]), True)
        if track.get("mbArtistId"):
            _set_if_allowed("musicbrainz_artistid", str(track["mbArtistId"]), True)
        if track.get("acoustidId"):
            _set_if_allowed("acoustid_id", str(track["acoustidId"]), True)

    try:
        easy.save()
    except Exception as exc:
        return {"tagged": False, "reason": f"Mutagen-Speicherfehler ({ext}): {exc}"}

    # Cover Art einbetten (WAV nur wenn WAV_EMBED_MEDIA=true)
    cover = track.get("cover") or {}
    cover_url = cover.get("imageUrl")
    has_existing_cover = bool(cover.get("embeddedBefore")) or _detect_embedded_cover(full_path)
    should_embed_cover = (
        cfg.get("embedCover", True)
        and cover_url
        and (not is_wav or cfg.get("wavEmbedMedia", False))
        and (cfg.get("overwriteExistingCover", False) or not has_existing_cover)
    )
    if should_embed_cover:
        try:
            max_cov = int(cfg.get("coverMaxSize", 1000) or 1000)
            cache_k = f"{cover_url}|{max_cov}"
            cached_img = cover_cache.get(cache_k) if cover_cache is not None else None
            img_bytes: Optional[bytes] = None
            mime = "image/jpeg"
            if cover_cache is not None and cache_k in cover_cache:
                if cached_img is not None:
                    img_bytes, mime = cached_img
            else:
                resp = _get_http_session().get(
                    cover_url, headers={"User-Agent": MB_USER_AGENT}, timeout=12
                )
                if resp.status_code == 200 and resp.content:
                    raw_mime = resp.headers.get("content-type", "image/jpeg").split(";")[0]
                    img_bytes, mime = _resize_and_convert_cover(
                        resp.content, raw_mime, max_cov, force_jpeg=False
                    )
                    if cover_cache is not None:
                        if len(cover_cache) > 120:
                            cover_cache.clear()
                        cover_cache[cache_k] = (img_bytes, mime)
                elif cover_cache is not None:
                    cover_cache[cache_k] = None

            if img_bytes:
                if ext == ".flac" and FLAC is not None and Picture is not None:
                    fl = FLAC(str(full_path))
                    pic = Picture()
                    pic.data = img_bytes
                    pic.type = 3
                    pic.mime = mime
                    fl.clear_pictures()
                    fl.add_picture(pic)
                    fl.save()
                elif ext in (".mp3", ".aiff", ".aif", ".wav") and ID3 is not None and APIC is not None:
                    raw_mf = MutagenFile(str(full_path), easy=False)
                    if raw_mf is not None:
                        if raw_mf.tags is None:
                            try:
                                raw_mf.add_tags()
                            except Exception:
                                pass
                        if raw_mf.tags is not None and hasattr(raw_mf.tags, "delall"):
                            raw_mf.tags.delall("APIC")
                            raw_mf.tags.add(
                                APIC(encoding=3, mime=mime, type=3, desc="Cover", data=img_bytes)
                            )
                            raw_mf.save()
                elif ext in (".m4a", ".mp4") and MP4 is not None and MP4Cover is not None:
                    mp4 = MP4(str(full_path))
                    fmt = MP4Cover.FORMAT_PNG if "png" in mime else MP4Cover.FORMAT_JPEG
                    mp4["covr"] = [MP4Cover(img_bytes, imageformat=fmt)]
                    mp4.save()
                elif ext in (".ogg", ".oga", ".opus"):
                    _embed_vorbis_picture(full_path, img_bytes, mime)

                if cfg.get("saveFolderCoverJpg", True):
                    folder_cover = full_path.parent / "cover.jpg"
                    if not folder_cover.exists():
                        jpg_bytes, _ = _resize_and_convert_cover(
                            img_bytes, mime, max_cov, force_jpeg=True
                        )
                        folder_cover.write_bytes(jpg_bytes)
        except Exception:
            pass

    # Lyrics einbetten (ID3 SYLT + USLT, Vorbis SYNCEDLYRICS + LYRICS, MP4 ©lyr) & .lrc Sidecar
    lyrics = track.get("lyrics") or {}
    synced_lrc = (lyrics.get("syncedLrc") or "").strip()
    plain_text = (lyrics.get("plainText") or "").strip()
    prefer_synced = bool(cfg.get("preferSyncedLrc", True))
    use_synced = bool(prefer_synced and synced_lrc)
    chosen_lyrics = synced_lrc if use_synced else (plain_text or synced_lrc)
    if chosen_lyrics and cfg.get("fetchLyrics", True):
        if cfg.get("writeLrcSidecar", True) and synced_lrc:
            try:
                normalized_lrc = synced_lrc.replace("\r\n", "\n").replace("\r", "\n") + "\n"
                full_path.with_suffix(".lrc").write_text(normalized_lrc, encoding="utf-8")
            except Exception:
                pass
        if cfg.get("embedLyricsInFile", True) and (not is_wav or cfg.get("wavEmbedMedia", False)):
            try:
                if ext in (".mp3", ".aiff", ".aif", ".wav") and ID3 is not None and USLT is not None:
                    raw_mf = MutagenFile(str(full_path), easy=False)
                    if raw_mf is not None:
                        if raw_mf.tags is None:
                            try:
                                raw_mf.add_tags()
                            except Exception:
                                pass
                        if raw_mf.tags is not None and hasattr(raw_mf.tags, "delall"):
                            raw_mf.tags.delall("USLT")
                            raw_mf.tags.delall("SYLT")
                            if use_synced and SYLT is not None:
                                sylt_entries = _parse_lrc_to_sylt(synced_lrc)
                                if sylt_entries:
                                    raw_mf.tags.add(
                                        SYLT(
                                            encoding=3,
                                            lang="eng",
                                            format=2,
                                            type=1,
                                            desc="",
                                            text=sylt_entries,
                                        )
                                    )
                            raw_mf.tags.add(
                                USLT(encoding=3, lang="eng", desc="", text=chosen_lyrics)
                            )
                            raw_mf.save()
                elif ext in (".flac", ".ogg", ".oga", ".opus"):
                    raw_mf = MutagenFile(str(full_path), easy=False)
                    if raw_mf is not None and raw_mf.tags is not None:
                        raw_mf.tags["LYRICS"] = [chosen_lyrics]
                        if use_synced:
                            raw_mf.tags["SYNCEDLYRICS"] = [synced_lrc]
                            if plain_text:
                                raw_mf.tags["UNSYNCEDLYRICS"] = [plain_text]
                        elif plain_text:
                            raw_mf.tags["UNSYNCEDLYRICS"] = [plain_text]
                        raw_mf.save()
                elif ext in (".m4a", ".mp4") and MP4 is not None:
                    mp4 = MP4(str(full_path))
                    mp4["\xa9lyr"] = [chosen_lyrics]
                    mp4.save()
            except Exception:
                pass

    return {"tagged": True}


def restore_original_tags_to_audio_file(full_path: Path, orig: Dict[str, Any]) -> bool:
    """Stellt Original-Tags beim Rollback exakt wieder her — inkl. Loeschen urspruenglich leerer Felder."""
    if MutagenFile is None or not full_path.exists():
        return False
    try:
        easy = MutagenFile(str(full_path), easy=True)
        if easy is None or easy.tags is None:
            return False
        mapping = {
            "artist": str(orig.get("artist") or ""),
            "albumartist": str(orig.get("albumArtist") or ""),
            "title": str(orig.get("title") or ""),
            "album": str(orig.get("album") or ""),
            "date": str(orig.get("year") or ""),
            "tracknumber": str(orig.get("trackNumber") or ""),
            "genre": str(orig.get("genre") or ""),
            "initialkey": str(orig.get("key") or ""),
            "bpm": str(orig["bpm"]) if orig.get("bpm") is not None else "",
            "compilation": "1" if orig.get("compilation") else "",
        }
        for key, val in mapping.items():
            try:
                if val:
                    easy.tags[key] = [val]
                elif key in easy.tags:
                    del easy.tags[key]
            except Exception:
                pass
        easy.save()
        return True
    except Exception:
        return False


_OS_JUNK_NAMES = {".ds_store", "thumbs.db", "desktop.ini", ".picasa.ini"}
_TARGET_ROOT_DIRS = {"lossless", "lossy", "_duplikate", "_review", "dj-remixes", "config"}


def _protected_root_dirs() -> Set[str]:
    return _TARGET_ROOT_DIRS | {NEW_MUSIC_DIR_NAME.lower(), "new musik", "new music"}


def _clean_os_junk_in_dir(dir_path: Path) -> None:
    try:
        for child in list(dir_path.iterdir()):
            name_low = child.name.lower()
            if child.is_file() and (name_low in _OS_JUNK_NAMES or child.name.startswith("._")):
                try:
                    child.unlink()
                except OSError:
                    pass
            elif child.is_dir() and name_low in ("@eadir", ".appledouble"):
                try:
                    if not any(child.iterdir()):
                        child.rmdir()
                except OSError:
                    pass
    except OSError:
        pass


def remove_truly_empty_dirs(dirs_to_check: List[Path]) -> List[str]:
    removed: List[str] = []
    seen = set()
    protected_roots = _protected_root_dirs()
    # Tiefste Ordner zuerst pruefen
    sorted_dirs = sorted(
        {d.resolve() for d in dirs_to_check},
        key=lambda p: len(p.parts),
        reverse=True,
    )
    for d in sorted_dirs:
        cur = d
        while cur != MUSIC_DIR and MUSIC_DIR in cur.parents:
            if cur in seen:
                break
            seen.add(cur)
            try:
                if not cur.exists() or not cur.is_dir():
                    break
                # Ziel- & Drop-Wurzelordner selbst niemals entfernen
                rel_parts = cur.relative_to(MUSIC_DIR).parts
                if len(rel_parts) == 1 and rel_parts[0].lower() in protected_roots:
                    break
                _clean_os_junk_in_dir(cur)
                if not any(cur.iterdir()):
                    cur.rmdir()
                    removed.append(cur.relative_to(MUSIC_DIR).as_posix())
                    cur = cur.parent
                else:
                    break
            except OSError:
                break
    return removed


_ORPHAN_CLEANUP_EXTS = {
    ".jpg",
    ".jpeg",
    ".jfif",
    ".png",
    ".webp",
    ".gif",
    ".bmp",
    ".tif",
    ".tiff",
    ".nfo",
    ".lrc",
    ".log",
    ".accurip",
    ".cue",
    ".sfv",
    ".md5",
    ".ffp",
}


def cleanup_residual_source_dirs(
    allowed_orphan_dirs: Optional[Set[str]] = None,
) -> Tuple[List[str], int, List[str]]:
    """Entfernt leere Alt-Ordner ausserhalb der Zielwurzeln (Lossless/Lossy/_Review/_Duplikate/DJ-Remixes/New Musik).
    Verwaiste Begleitdateien (.nfo/.jpg/.lrc/.log/.cue) werden AUSSCHLIESSLICH in Ordnern entfernt,
    aus denen Lydra nachweislich Audiodateien verschoben hat (allowed_orphan_dirs).
    Fremde Ordner (z. B. /music/Playlists, /music/Covers, /music/Notizen) bleiben vollstaendig geschuetzt!"""
    if not _path_exists_safe(MUSIC_DIR):
        return [], 0, []
    allowed_set: Set[str] = set(allowed_orphan_dirs or set())
    protected_roots = _protected_root_dirs()
    removed_dirs: List[str] = []
    removed_files = 0
    kept_dirs: List[str] = []
    try:
        top_children = sorted(MUSIC_DIR.iterdir(), key=lambda p: p.name.lower())
    except OSError:
        return [], 0, []

    for top in top_children:
        if not top.is_dir() or top.name.lower() in protected_roots:
            continue
        # Bottom-up walk inside this legacy source folder
        for root_str, _dirnames, _filenames in os.walk(str(top), topdown=False):
            cur = Path(root_str)
            _clean_os_junk_in_dir(cur)
            try:
                remaining = list(cur.iterdir())
            except OSError:
                continue

            # Wenn noch Unterordner existieren, ist darunter noch eine geschuetzte Datei -> behalten
            if any(c.is_dir() for c in remaining):
                continue

            cur_rel = cur.relative_to(MUSIC_DIR).as_posix()
            # Verwaiste Begleitdateien NUR in nachweislich geleerten Audio-Quellordnern entfernen!
            if (
                cur_rel in allowed_set
                and remaining
                and all(
                    c.is_file()
                    and c.suffix.lower() in _ORPHAN_CLEANUP_EXTS
                    and c.suffix.lower() not in AUDIO_EXTS
                    and c.suffix.lower() not in VIDEO_EXTS
                    for c in remaining
                )
            ):
                for orphan in remaining:
                    try:
                        orphan.unlink()
                        removed_files += 1
                    except OSError:
                        pass
                try:
                    remaining = list(cur.iterdir())
                except OSError:
                    remaining = []

            if not remaining:
                try:
                    cur.rmdir()
                    removed_dirs.append(cur_rel)
                except OSError:
                    pass

        if top.exists():
            kept_dirs.append(top.name)

    return removed_dirs, removed_files, kept_dirs


# ---------------------------------------------------------------------------
# 7. Hintergrund-Queue & 3-Modi API-Endpunkte
# ---------------------------------------------------------------------------
@dataclass
class QueueStatus:
    activeMode: Optional[str] = None
    status: str = "idle"
    processedCount: int = 0
    totalCount: int = 0
    errorCount: int = 0
    cacheHitCount: int = 0
    etaSeconds: int = 0
    currentTrackLabel: str = ""
    checkpointIndex: int = 0
    errors: List[Dict[str, Any]] = field(default_factory=list)


queue_state = QueueStatus()
pause_event = asyncio.Event()
pause_event.set()
active_task: Optional[asyncio.Task[Any]] = None


def ensure_state_loaded(
    force_rescan: bool = False,
    progress_cb: Optional[Callable[[int, int, str], None]] = None,
) -> Dict[str, Any]:
    if not force_rescan:
        persisted = load_persisted_state()
        if persisted and isinstance(persisted.get("tracks"), list):
            return persisted
    tracks, companions, leftovers = scan_music_directory(progress_cb=progress_cb)
    state = {
        "tracks": tracks,
        "companions": companions,
        "leftovers": leftovers,
        "mode1Completed": False,
        "mode2Completed": False,
        "mode3Completed": False,
        "scannedAt": datetime.now(timezone.utc).isoformat(),
    }
    save_persisted_state(state)
    return state


_pause_started_at: Optional[float] = None
_paused_accum_sec: float = 0.0


def _mark_queue_paused() -> None:
    global _pause_started_at
    if _pause_started_at is None:
        _pause_started_at = time.monotonic()


def _mark_queue_resumed() -> None:
    global _pause_started_at, _paused_accum_sec
    if _pause_started_at is not None:
        _paused_accum_sec += max(0.0, time.monotonic() - _pause_started_at)
        _pause_started_at = None


def _active_monotonic() -> float:
    now = time.monotonic()
    extra = (now - _pause_started_at) if _pause_started_at is not None else 0.0
    return now - _paused_accum_sec - extra


class _EtaTracker:
    """Pause-bereinigter, geglaetteter ETA-Rechner auf Basis real gemessener Durchsatzzeiten."""

    def __init__(self, alpha: float = 0.22) -> None:
        self._alpha = alpha
        self._completed = 0
        self._active_elapsed = 0.0
        self._ewma_sec: Optional[float] = None
        self._last_mark: Optional[float] = None

    def mark_step_start(self) -> float:
        now = _active_monotonic()
        self._last_mark = now
        return now

    def record_step(self, started_at: float, remaining: int, items: int = 1) -> int:
        dt = max(0.001, _active_monotonic() - started_at)
        return self.record_duration(dt, remaining, items)

    def record_progress(self, done: int, total: int) -> int:
        now = _active_monotonic()
        if self._last_mark is None:
            self._last_mark = now
            return 0
        delta_items = max(0, done - self._completed)
        if delta_items <= 0:
            return self.estimate(max(0, total - done))
        dt = max(0.001, now - self._last_mark)
        self._last_mark = now
        return self.record_duration(dt, max(0, total - done), delta_items)

    def record_duration(self, dt: float, remaining: int, items: int = 1) -> int:
        if items <= 0:
            return self.estimate(remaining)
        safe_dt = max(0.001, float(dt))
        per_item = safe_dt / items
        self._completed += items
        self._active_elapsed += safe_dt
        if self._ewma_sec is None:
            self._ewma_sec = per_item
        else:
            capped = min(per_item, max(self._ewma_sec * 3.0, 15.0))
            self._ewma_sec = self._alpha * capped + (1.0 - self._alpha) * self._ewma_sec
        return self.estimate(remaining)

    def estimate(self, remaining: int) -> int:
        if remaining <= 0 or self._completed <= 0 or self._ewma_sec is None:
            return 0
        overall_avg = self._active_elapsed / self._completed
        rate = overall_avg if self._completed < 3 else (0.65 * self._ewma_sec + 0.35 * overall_avg)
        raw_eta = remaining * rate
        if raw_eta < 1.0:
            return 1
        return int(round(raw_eta))


async def _run_parallel_workers(
    items: List[Any],
    worker_fn: Callable[[int, Any], Any],
    concurrency: int = ANALYZE_CONCURRENCY,
) -> None:
    """Verarbeitet eine Liste parallel mit N Coroutines (respektiert pause_event und alle Rate-Limiter)."""
    total = len(items)
    if total == 0:
        return
    cursor = 0

    async def _worker() -> None:
        nonlocal cursor
        while True:
            await pause_event.wait()
            if cursor >= total:
                return
            pos = cursor
            cursor += 1
            await worker_fn(pos, items[pos])

    worker_count = max(1, min(int(concurrency), total))
    await asyncio.gather(*(_worker() for _ in range(worker_count)))


_scan_eta_tracker = _EtaTracker(alpha=0.15)


def _update_scan_progress(scanned: int, total: int, label: str) -> None:
    global _scan_eta_tracker
    if scanned <= 1:
        _scan_eta_tracker = _EtaTracker(alpha=0.15)
        _scan_eta_tracker.mark_step_start()
    queue_state.processedCount = scanned
    queue_state.totalCount = total
    queue_state.currentTrackLabel = label
    if total > 0 and scanned > 0:
        queue_state.etaSeconds = _scan_eta_tracker.record_progress(scanned, total)
    else:
        queue_state.etaSeconds = 0


async def _run_analyze_job(
    start_index: int = 0,
    cfg_override: Optional[Dict[str, Any]] = None,
    preloaded_state: Optional[Dict[str, Any]] = None,
) -> None:
    global queue_state
    _mark_queue_resumed()
    try:
        cfg = {**build_server_config(), **(cfg_override or {})}
        if preloaded_state is not None:
            state = preloaded_state
        else:
            queue_state = QueueStatus(
                activeMode="analyze",
                status="running",
                processedCount=0,
                totalCount=0,
                errorCount=0,
                cacheHitCount=0,
                etaSeconds=0,
                currentTrackLabel=f"Scanne Musikordner ({MUSIC_DIR}) …",
                checkpointIndex=start_index,
                errors=[],
            )
            existing_state = await asyncio.to_thread(load_persisted_state)
            if existing_state and len(existing_state.get("tracks") or []) > 0:
                state = existing_state
                if start_index == 0:
                    cp_stats = await asyncio.to_thread(read_cache_stats)
                    cp_idx = cp_stats.get("interruptedAnalyzeCheckpoint")
                    if isinstance(cp_idx, int) and 0 < cp_idx < len(state.get("tracks") or []):
                        start_index = cp_idx
                        print(
                            f"[Lydra] Setze gespeicherten Analyse-Fortschritt ab Track #{start_index} fort.",
                            flush=True,
                        )
            else:
                state = await asyncio.to_thread(
                    ensure_state_loaded, True, _update_scan_progress
                )

        tracks: List[Dict[str, Any]] = state.get("tracks") or []
        total_tracks = len(tracks)

        queue_state = QueueStatus(
            activeMode="analyze",
            status="running",
            processedCount=start_index,
            totalCount=total_tracks,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="",
            checkpointIndex=start_index,
            errors=[],
        )

        pending_indices = list(range(start_index, total_tracks))
        print(
            f"[Lydra] Modus 1 (Read-Only Analyse) gestartet fuer {total_tracks} Tracks (ab #{start_index}, {ANALYZE_CONCURRENCY} parallele Worker).",
            flush=True,
        )
        queue_state.currentTrackLabel = "Album-First Turbo: Loese Album-Ordner auf …"
        album_bundles = await _pre_resolve_album_folders(tracks, pending_indices, force_refresh=False)
        save_interval = 50 if len(pending_indices) > 500 else 25
        eta_tracker = _EtaTracker(alpha=0.20)
        eta_tracker.mark_step_start()
        state_save_lock = asyncio.Lock()
        done_count = 0
        done_flags: Dict[int, bool] = {}
        contiguous_checkpoint = start_index

        async def _process_one(_pos: int, idx: int) -> None:
            nonlocal done_count, contiguous_checkpoint
            track = tracks[idx]
            queue_state.currentTrackLabel = f"{track.get('artist', '')} — {track.get('title', '')}"
            bundle = album_bundles.get(idx)
            updated_track, hit, err_msg = await (
                lookup_track_metadata(track, cfg, album_bundle=bundle)
                if bundle is not None
                else lookup_track_metadata(track, cfg)
            )
            tracks[idx] = updated_track
            done_flags[idx] = True
            while contiguous_checkpoint < total_tracks and done_flags.pop(contiguous_checkpoint, False):
                contiguous_checkpoint += 1
            done_count += 1
            queue_state.processedCount = start_index + done_count
            queue_state.checkpointIndex = contiguous_checkpoint
            queue_state.etaSeconds = eta_tracker.record_progress(done_count, len(pending_indices))
            if hit:
                queue_state.cacheHitCount += 1
            if err_msg:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"err-{idx}",
                        "stage": "MusicBrainz",
                        "trackLabel": track.get("fileName", ""),
                        "message": err_msg,
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]
            if done_count % 5 == 0 or done_count == len(pending_indices):
                await asyncio.to_thread(save_checkpoint, "analyze", contiguous_checkpoint, total_tracks)
            if done_count % save_interval == 0 or done_count == len(pending_indices):
                async with state_save_lock:
                    state["tracks"] = tracks
                    snapshot = {**state, "tracks": list(tracks)}
                    await asyncio.to_thread(save_persisted_state, snapshot)
                    print(
                        f"[Lydra] Analyse: {start_index + done_count}/{total_tracks} Tracks (Cache-Hits: {queue_state.cacheHitCount}, Hinweise: {queue_state.errorCount})",
                        flush=True,
                    )

        await _run_parallel_workers(pending_indices, _process_one, concurrency=ANALYZE_CONCURRENCY)

        state["tracks"] = tracks
        state["mode1Completed"] = True
        snapshot = {**state, "tracks": list(tracks)}
        await asyncio.to_thread(save_persisted_state, snapshot)
        await asyncio.to_thread(clear_checkpoint, "analyze")

        queue_state.status = "completed"
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(f"[Lydra] Modus 1 abgeschlossen ({total_tracks} Tracks).", flush=True)
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Analyse-Fehler: {exc}"
        print(f"[Lydra] Fehler in Modus 1: {exc}", flush=True)


async def _run_retry_failed_job(
    track_ids: Optional[List[str]] = None,
    include_unmatched: bool = False,
    req_cfg: Optional[Dict[str, Any]] = None,
) -> None:
    global queue_state
    _mark_queue_resumed()
    cfg = {**build_server_config(), **(req_cfg or {})}
    try:
        state = await asyncio.to_thread(load_persisted_state)
        if not state or not (state.get("tracks") or []):
            queue_state = QueueStatus(
                activeMode="retry_failed",
                status="completed",
                processedCount=0,
                totalCount=0,
                errorCount=0,
                cacheHitCount=0,
                etaSeconds=0,
                currentTrackLabel="",
                checkpointIndex=0,
                errors=[],
            )
            return

        tracks: List[Dict[str, Any]] = state.get("tracks") or []
        explicit_set = set(track_ids) if track_ids else None
        target_indices: List[int] = []
        for idx, t in enumerate(tracks):
            if not isinstance(t, dict):
                continue
            if explicit_set is not None:
                if t.get("id") in explicit_set:
                    target_indices.append(idx)
            elif t.get("lookupError"):
                target_indices.append(idx)
            elif include_unmatched and not t.get("matchedRelease") and not t.get("mbRecordingId"):
                target_indices.append(idx)

        total_targets = len(target_indices)
        queue_state = QueueStatus(
            activeMode="retry_failed",
            status="running" if total_targets > 0 else "completed",
            processedCount=0,
            totalCount=total_targets,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="",
            checkpointIndex=0,
            errors=[],
        )

        if total_targets == 0:
            return

        print(
            f"[Lydra] Nachpruefung (MusicBrainz-Retry) gestartet fuer {total_targets} Tracks ({ANALYZE_CONCURRENCY} parallele Worker).",
            flush=True,
        )
        eta_tracker = _EtaTracker(alpha=0.22)
        eta_tracker.mark_step_start()
        state_save_lock = asyncio.Lock()
        done_count = 0

        async def _process_retry(_pos: int, track_idx: int) -> None:
            nonlocal done_count
            track = tracks[track_idx]
            queue_state.currentTrackLabel = f"{track.get('artist', '')} — {track.get('title', '')}"
            updated_track, hit, err_msg = await lookup_track_metadata(
                track, cfg, force_refresh=True
            )
            tracks[track_idx] = updated_track
            done_count += 1
            queue_state.processedCount = done_count
            queue_state.checkpointIndex = done_count
            queue_state.etaSeconds = eta_tracker.record_progress(done_count, total_targets)
            if hit:
                queue_state.cacheHitCount += 1
            if err_msg:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"retry-err-{track_idx}",
                        "stage": "MusicBrainz",
                        "trackLabel": track.get("fileName", ""),
                        "message": err_msg,
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]

            if done_count % 15 == 0 or done_count == total_targets:
                async with state_save_lock:
                    state["tracks"] = tracks
                    snapshot = {**state, "tracks": list(tracks)}
                    await asyncio.to_thread(save_persisted_state, snapshot)
                    print(
                        f"[Lydra] Nachpruefung: {done_count}/{total_targets} Tracks (noch offen: {queue_state.errorCount})",
                        flush=True,
                    )

        await _run_parallel_workers(target_indices, _process_retry, concurrency=ANALYZE_CONCURRENCY)

        state["tracks"] = tracks
        snapshot = {**state, "tracks": list(tracks)}
        await asyncio.to_thread(save_persisted_state, snapshot)
        queue_state.status = "completed"
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Nachpruefung abgeschlossen ({total_targets} Tracks, verbleibende Fehler: {queue_state.errorCount}).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Nachpruefung-Fehler: {exc}"
        print(f"[Lydra] Fehler in Nachpruefung: {exc}", flush=True)


async def _startup_background_pipeline() -> None:
    global queue_state
    try:
        # Erst kurz warten, bis Uvicorn Port 7070 offen und Healthcheck gruen ist
        await asyncio.sleep(2.5)
        persisted = await asyncio.to_thread(load_persisted_state)
        if persisted is not None:
            print(
                f"[Lydra] Bestehender Stand geladen ({len(persisted.get('tracks') or [])} Tracks).",
                flush=True,
            )

        if not AUTO_ANALYZE_ON_START:
            print(
                "[Lydra] Web-UI aktiv (AUTO_ANALYZE_ON_START=false) — Scan/Modus 1 im Dashboard starten.",
                flush=True,
            )
            return

        if not _path_exists_safe(MUSIC_DIR):
            print(
                f"[Lydra] AUTO_ANALYZE_ON_START uebersprungen: MUSIC_DIR {MUSIC_DIR} nicht gefunden.",
                flush=True,
            )
            return

        if persisted is None:
            queue_state = QueueStatus(
                activeMode="analyze",
                status="running",
                currentTrackLabel=f"Scanne Musikordner ({MUSIC_DIR}) …",
            )
            state = await asyncio.to_thread(ensure_state_loaded, False, _update_scan_progress)
        else:
            state = persisted

        if len(state.get("tracks") or []) > 0 and not state.get("mode1Completed"):
            await _run_analyze_job(0, preloaded_state=state)
        elif queue_state.status == "running":
            queue_state.status = "idle"
            queue_state.currentTrackLabel = ""
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Startup-Scan fehlgeschlagen: {exc}"
        print(f"[Lydra] Startup-Hintergrundfehler: {exc}", flush=True)


def _wait_if_paused_sync() -> None:
    while not pause_event.is_set():
        time.sleep(0.15)


def _is_job_running() -> bool:
    return bool(
        (active_task and not active_task.done())
        or queue_state.status in ("running", "paused")
    )


def _execute_tag_entries(
    items: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    mode_name: str,
    progress_cb: Optional[Callable[[int, int, str, bool], None]] = None,
) -> Tuple[int, int, Set[str]]:
    journal = load_journal()
    if not journal.get("backupConfirmedAt"):
        raise HTTPException(
            status_code=400,
            detail="Backup-Bestaetigung erforderlich, bevor Modus 2 Dateien beschreibt.",
        )

    now_iso = datetime.now(timezone.utc).isoformat()
    run_id = f"run-{int(time.time())}"
    journal["runId"] = run_id
    journal["mode"] = mode_name
    journal["state"] = "in_progress"
    journal["lastFsyncIso"] = now_iso

    entries: List[Dict[str, Any]] = list(journal.get("entries") or [])
    planned_ops: List[Tuple[Dict[str, Any], Path, Dict[str, Any]]] = []
    skipped_count = 0

    for idx, item in enumerate(items):
        rel_path = item.get("sourceRelativePath")
        if not rel_path:
            skipped_count += 1
            continue
        try:
            full_path = safe_resolve_under_music(rel_path)
        except HTTPException:
            skipped_count += 1
            continue
        if not full_path.exists():
            skipped_count += 1
            continue
        entry = {
            "id": f"tag-{item.get('id', idx)}-{int(time.time())}",
            "kind": "tag_track",
            "trackId": item.get("id"),
            "fromPath": rel_path,
            "toPath": rel_path,
            "originalTagsSnapshot": item.get("originalTags") or {},
            "status": "planned",
            "timestampIso": now_iso,
        }
        entries.append(entry)
        planned_ops.append((entry, full_path, item))

    # Write-Ahead-Journal EINMAL vor der ersten Dateiaenderung mit allen Original-Tags schreiben
    journal["entries"] = entries
    journal["lastFsyncIso"] = datetime.now(timezone.utc).isoformat()
    save_journal(journal)

    tagged_count = 0
    succeeded_ids: Set[str] = set()
    total_ops = len(planned_ops)
    cover_cache: Dict[str, Optional[Tuple[bytes, str]]] = {}

    for idx, (entry, full_path, item) in enumerate(planned_ops):
        _wait_if_paused_sync()
        res = write_tags_to_audio_file(
            full_path,
            item,
            cfg,
            is_dj_remix=bool(item.get("isDjRemix", False)),
            cover_cache=cover_cache,
        )
        ok = bool(res.get("tagged"))
        if ok:
            entry["status"] = "done"
            tagged_count += 1
            if item.get("id"):
                succeeded_ids.add(str(item["id"]))
        else:
            entry["status"] = "failed"
            skipped_count += 1
        entry["timestampIso"] = datetime.now(timezone.utc).isoformat()

        if progress_cb:
            label = f"{item.get('artist', '')} — {item.get('title', item.get('fileName', ''))}"
            progress_cb(idx + 1, total_ops, label, ok)

        if (idx + 1) % 25 == 0 or (idx + 1) == total_ops:
            journal["lastFsyncIso"] = entry["timestampIso"]
            save_journal(journal)

    journal["state"] = "completed"
    journal["lastFsyncIso"] = datetime.now(timezone.utc).isoformat()
    save_journal(journal)
    return tagged_count, skipped_count, succeeded_ids


def _unique_non_overwriting_path(dst_p: Path) -> Path:
    """Haengt bei existierender Zieldatei ' (2)', ' (3)' an, statt still zu ueberschreiben."""
    if not dst_p.exists():
        return dst_p
    stem = dst_p.stem
    suffix = dst_p.suffix
    parent = dst_p.parent
    for idx in range(2, 10_000):
        cand = parent / f"{stem} ({idx}){suffix}"
        if not cand.exists():
            return cand
    return dst_p


def _is_same_file_case_rename(src_p: Path, dst_p: Path) -> bool:
    """Erkennt reine Gross-/Kleinschreibungs-Umbenennung derselben Datei auf Case-Insensitive-SMB-Mounts."""
    if str(src_p) == str(dst_p):
        return False
    if not src_p.exists() or not dst_p.exists():
        return False
    try:
        return os.path.samefile(src_p, dst_p)
    except OSError:
        return False


def _atomic_move_file(src_p: Path, dst_p: Path) -> Path:
    """Verschiebt atomar ohne Ueberschreiben; beherrscht Case-only-Renames auf SMB/CIFS."""
    if _is_same_file_case_rename(src_p, dst_p):
        tmp_p = src_p.with_name(f".lydra_rename_{int(time.time() * 1000)}_{src_p.name}")
        os.replace(src_p, tmp_p)
        dst_p.parent.mkdir(parents=True, exist_ok=True)
        os.replace(tmp_p, dst_p)
        return dst_p

    final_dst = _unique_non_overwriting_path(dst_p)
    final_dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.replace(src_p, final_dst)
    except OSError:
        shutil.move(str(src_p), str(final_dst))
    return final_dst


def _execute_move_entries(
    moves: List[Dict[str, Any]],
    companion_moves: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    mode_name: str,
    progress_cb: Optional[Callable[[int, int, str, bool], None]] = None,
    resume: bool = False,
) -> Tuple[int, List[str], Dict[str, str]]:
    journal = load_journal()
    if not journal.get("backupConfirmedAt"):
        raise HTTPException(
            status_code=400,
            detail="Backup-Bestaetigung erforderlich, bevor Modus 3 Dateien verschiebt.",
        )

    done_from_paths: Set[str] = set()
    if resume:
        for prev_e in journal.get("entries") or []:
            if (
                isinstance(prev_e, dict)
                and prev_e.get("kind") in ("move_track", "move_companion")
                and prev_e.get("status") == "done"
                and prev_e.get("fromPath")
            ):
                done_from_paths.add(str(prev_e["fromPath"]))

    now_iso = datetime.now(timezone.utc).isoformat()
    journal["runId"] = f"run-{int(time.time())}"
    journal["mode"] = mode_name
    journal["state"] = "in_progress"
    journal["lastFsyncIso"] = now_iso

    entries: List[Dict[str, Any]] = list(journal.get("entries") or [])
    planned_ops: List[Tuple[Dict[str, Any], Path, Path]] = []

    for mv in moves:
        src_rel = mv.get("fromPath")
        dst_rel = mv.get("toPath")
        if not src_rel or not dst_rel or src_rel == dst_rel:
            continue
        if resume and src_rel in done_from_paths:
            continue
        try:
            src_p = safe_resolve_under_music(src_rel)
            dst_p = safe_resolve_under_music(dst_rel)
        except HTTPException:
            continue
        entry = {
            "id": f"mv-{mv.get('trackId', len(entries))}-{int(time.time())}",
            "kind": "move_track",
            "trackId": mv.get("trackId"),
            "fromPath": src_rel,
            "toPath": dst_rel,
            "status": "planned",
            "timestampIso": now_iso,
        }
        entries.append(entry)
        planned_ops.append((entry, src_p, dst_p))

    if cfg.get("moveCompanionFiles", True):
        for cm in companion_moves:
            src_rel = cm.get("fromPath")
            dst_rel = cm.get("toPath")
            if not src_rel or not dst_rel or src_rel == dst_rel:
                continue
            if resume and src_rel in done_from_paths:
                continue
            try:
                src_p = safe_resolve_under_music(src_rel)
                dst_p = safe_resolve_under_music(dst_rel)
            except HTTPException:
                continue
            entry = {
                "id": f"cmv-{cm.get('id', len(entries))}-{int(time.time())}",
                "kind": "move_companion",
                "fromPath": src_rel,
                "toPath": dst_rel,
                "status": "planned",
                "timestampIso": now_iso,
            }
            entries.append(entry)
            planned_ops.append((entry, src_p, dst_p))

    # Write-Ahead-Journal VOR dem ersten os.replace() schreiben
    journal["entries"] = entries
    journal["lastFsyncIso"] = datetime.now(timezone.utc).isoformat()
    save_journal(journal)

    moved_count = 0
    total_ops = len(planned_ops)
    touched_source_dirs: List[Path] = []
    src_to_dst_dirs: Dict[Path, Path] = {}
    actual_track_moves: Dict[str, str] = {}

    for idx, (entry, src_p, dst_p) in enumerate(planned_ops):
        _wait_if_paused_sync()
        ok = False
        try:
            if not src_p.exists():
                if resume and dst_p.exists():
                    entry["status"] = "done"
                    ok = True
                else:
                    entry["status"] = "failed"
            elif str(src_p.resolve()) == str(dst_p.resolve()):
                entry["status"] = "done"
                ok = True
            else:
                final_dst = _atomic_move_file(src_p, dst_p)
                touched_source_dirs.append(src_p.parent)
                if src_p.parent != MUSIC_DIR:
                    src_to_dst_dirs.setdefault(src_p.parent, final_dst.parent)

                # Zugehoerige .lrc-Sidecar-Datei aus Modus 2 direkt mitverschieben + journalisieren
                if entry.get("kind") == "move_track":
                    src_lrc = src_p.with_suffix(".lrc")
                    if src_lrc.exists() and src_lrc.is_file():
                        try:
                            dst_lrc = _atomic_move_file(src_lrc, final_dst.with_suffix(".lrc"))
                            entries.append(
                                {
                                    "id": f"lrc-{entry.get('trackId', idx)}-{int(time.time())}",
                                    "kind": "move_companion",
                                    "fromPath": src_lrc.relative_to(MUSIC_DIR).as_posix(),
                                    "toPath": dst_lrc.relative_to(MUSIC_DIR).as_posix(),
                                    "status": "done",
                                    "timestampIso": datetime.now(timezone.utc).isoformat(),
                                }
                            )
                        except OSError:
                            pass

                final_rel = final_dst.relative_to(MUSIC_DIR).as_posix()
                entry["toPath"] = final_rel
                entry["status"] = "done"
                entry["timestampIso"] = datetime.now(timezone.utc).isoformat()
                moved_count += 1
                ok = True
                if entry.get("kind") == "move_track" and entry.get("trackId"):
                    actual_track_moves[str(entry["trackId"])] = final_rel
        except Exception:
            entry["status"] = "failed"

        if progress_cb:
            progress_cb(idx + 1, total_ops, str(entry.get("toPath") or entry.get("fromPath") or ""), ok)

        if (idx + 1) % 25 == 0 or (idx + 1) == total_ops:
            journal["lastFsyncIso"] = datetime.now(timezone.utc).isoformat()
            save_journal(journal)

    # Von Modus 2 erzeugte cover.jpg-Dateien in den Zielordner uebernehmen + journalisieren
    for src_dir_p, dst_dir_p in src_to_dst_dirs.items():
        if src_dir_p == MUSIC_DIR or not src_dir_p.exists() or not src_dir_p.is_dir():
            continue
        src_cover = src_dir_p / "cover.jpg"
        if not src_cover.exists() or not src_cover.is_file():
            continue
        try:
            has_remaining_audio = any(
                c.is_file() and c.suffix.lower() in AUDIO_EXTS for c in src_dir_p.iterdir()
            )
        except OSError:
            has_remaining_audio = True
        if has_remaining_audio:
            continue
        dst_cover = dst_dir_p / "cover.jpg"
        try:
            dst_top = dst_dir_p.relative_to(MUSIC_DIR).parts[0].lower() if dst_dir_p != MUSIC_DIR else ""
        except ValueError:
            dst_top = ""
        if dst_top not in ("_duplikate", "_review") and not dst_cover.exists():
            try:
                dst_dir_p.mkdir(parents=True, exist_ok=True)
                os.replace(src_cover, dst_cover)
                entries.append(
                    {
                        "id": f"cov-{int(time.time())}-{len(entries)}",
                        "kind": "move_companion",
                        "fromPath": src_cover.relative_to(MUSIC_DIR).as_posix(),
                        "toPath": dst_cover.relative_to(MUSIC_DIR).as_posix(),
                        "status": "done",
                        "timestampIso": datetime.now(timezone.utc).isoformat(),
                    }
                )
                continue
            except OSError:
                pass

    # Nachweislich geleerte Quellordner im Journal festhalten (nur dort duerfen Orphan-Reste entfernt werden)
    touched_rels: Set[str] = set()
    for p in touched_source_dirs:
        try:
            rel = p.resolve().relative_to(MUSIC_DIR).as_posix()
            if rel and rel != ".":
                touched_rels.add(rel)
        except ValueError:
            pass
    prev_moved_dirs = set(journal.get("movedSourceDirs") or [])
    all_allowed_orphan_dirs = prev_moved_dirs | touched_rels
    journal["movedSourceDirs"] = sorted(all_allowed_orphan_dirs)

    removed_dirs: List[str] = []
    if cfg.get("cleanupEmptyDirs", True):
        if touched_source_dirs:
            removed_dirs.extend(remove_truly_empty_dirs(touched_source_dirs))
        residual_dirs, _residual_files, _kept = cleanup_residual_source_dirs(
            allowed_orphan_dirs=all_allowed_orphan_dirs
        )
        removed_dirs.extend(residual_dirs)
        removed_dirs = list(dict.fromkeys(removed_dirs))
        journal["removedEmptyDirs"] = list(
            dict.fromkeys((journal.get("removedEmptyDirs") or []) + removed_dirs)
        )

    journal["entries"] = entries
    journal["state"] = "completed"
    journal["lastFsyncIso"] = datetime.now(timezone.utc).isoformat()
    save_journal(journal)
    return moved_count, removed_dirs, actual_track_moves


class BackupConfirmRequest(BaseModel):
    confirmed: bool


class ModeAnalyzeRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    resumeFrom: int = 0


class ModeRetryFailedRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    trackIds: Optional[List[str]] = None
    includeUnmatched: bool = False


class ModeTagRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    tracks: Optional[List[Dict[str, Any]]] = None


class ModeMoveRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    moves: List[Dict[str, Any]] = []
    companionMoves: List[Dict[str, Any]] = []
    resume: bool = False


class ModeRerunRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    trackIds: List[str] = []
    tracks: List[Dict[str, Any]] = []
    moves: List[Dict[str, Any]] = []


class ModeRetagAudioIdRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    scope: str = "review"  # "review" | "all" | "selected"
    trackIds: Optional[List[str]] = None
    useAudioId: bool = True


class ModeRescanReviewRequest(BaseModel):
    config: Optional[Dict[str, Any]] = None
    trackIds: Optional[List[str]] = None
    useAudioId: bool = False
    rereadTagsFromDisk: bool = True
    autoApply: bool = False


class BatchAssignTracksRequest(BaseModel):
    trackIds: List[str] = []
    manualAssignment: str = "album_track"  # "album_track" | "dj_remix" | "duplicate" | "none"


class AlbumCatalogLookupRequest(BaseModel):
    artist: str = ""
    album: str = ""
    expectedTrackCount: int = 0


class AlbumBundleRequest(BaseModel):
    trackIds: List[str] = []
    albumTitle: str = ""
    albumArtist: str = ""
    year: Optional[str] = None
    coverUrl: Optional[str] = None
    isCompilation: bool = False
    officialTrackCount: Optional[int] = None
    officialTracklist: Optional[List[Dict[str, Any]]] = None
    trackNumbersByTrackId: Optional[Dict[str, str]] = None
    applyNow: bool = True
    config: Optional[Dict[str, Any]] = None


class AlbumBundleBatchRequest(BaseModel):
    bundles: List[AlbumBundleRequest] = []
    config: Optional[Dict[str, Any]] = None


_INBOX_TEMP_EXTS = {
    ".part",
    ".tmp",
    ".crdownload",
    ".downloading",
    ".!qb",
    ".filepart",
    ".partial",
}
_REMIX_KEYWORD_PY_RE = re.compile(
    r"\b(remix|edit|bootleg|mashup|rework|flip|vip\s+mix)\b",
    re.IGNORECASE,
)
_WINDOWS_RESERVED_PY = {
    "con", "prn", "aux", "nul",
    "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
}
_inbox_lock_loop: Optional[asyncio.AbstractEventLoop] = None


def _get_inbox_lock() -> asyncio.Lock:
    global _inbox_lock, _inbox_lock_loop
    loop = asyncio.get_running_loop()
    if _inbox_lock is None or _inbox_lock_loop is not loop:
        _inbox_lock = asyncio.Lock()
        _inbox_lock_loop = loop
    return _inbox_lock


def _sanitize_path_segment_py(raw: str, fallback: str = "Unbekannt") -> str:
    text = unicodedata.normalize("NFC", str(raw or ""))
    text = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", text)
    text = re.sub(r"\s+", " ", text).strip(" .")
    if not text:
        text = fallback
    if text.lower() in _WINDOWS_RESERVED_PY:
        text = f"_{text}"
    if len(text) > 110:
        text = text[:110].rstrip(" .")
    return text or fallback


def _classify_quality_py(codec: str, bitrate_kbps: int, cfg: Dict[str, Any]) -> str:
    if str(codec or "").lower() in LOSSLESS_CODECS:
        return "lossless"
    min_br = int(cfg.get("minLossyBitrateKbps", 256) or 256)
    if cfg.get("separateLowQualityLossy", True) and bitrate_kbps > 0 and bitrate_kbps < min_br:
        return "lossy_low"
    return "lossy_high"


def _quality_rank_py(track: Dict[str, Any]) -> int:
    codec = str(track.get("codec") or "").lower()
    if codec in LOSSLESS_CODECS:
        bit_depth = int(track.get("bitDepth") or 16)
        sr = int(track.get("sampleRateHz") or 44100)
        return 10000 + bit_depth * 100 + (sr // 1000)
    return int(track.get("bitrateKbps") or 0)


def _ensure_unique_target_rel(rel_path: str, used_rel_lower: Set[str]) -> str:
    p = Path(rel_path)
    parent = p.parent.as_posix()
    stem = p.stem
    suffix = p.suffix
    candidate = rel_path
    counter = 2
    while candidate.lower() in used_rel_lower or (MUSIC_DIR / candidate).exists():
        numbered = f"{stem} ({counter}){suffix}"
        candidate = f"{parent}/{numbered}" if parent and parent != "." else numbered
        counter += 1
    used_rel_lower.add(candidate.lower())
    return candidate


def _apply_verified_candidate_to_track(track: Dict[str, Any], cfg: Dict[str, Any]) -> None:
    """Uebernimmt verifizierte Lookup-Metadaten auf einen neuen Inbox-Track (ausser bei DJ-Remix/Slowed)."""
    threshold = float(cfg.get("confidenceThreshold", CONFIDENCE_THRESHOLD))
    conf = float(track.get("acoustidConfidence") or 0.0)
    cands = track.get("sourceCandidates") or []
    if conf < threshold or not cands:
        return
    best = max(cands, key=lambda c: float(c.get("confidence") or 0.0))
    if float(best.get("confidence") or 0.0) < threshold:
        return

    orig_tags = track.get("originalTags") or {}
    orig_blob = " ".join(
        str(x or "")
        for x in (
            track.get("artist"),
            track.get("title"),
            track.get("album"),
            orig_tags.get("title"),
            track.get("fileName"),
            track.get("sourceDir"),
        )
    )
    if _detect_speed_reverb_variants(orig_blob):
        # Bei Slowed/Reverb/Sped-Up nur uebernehmen, wenn Kandidat exakt dieselbe Variante hat
        cand_blob = f"{best.get('artist') or ''} {best.get('title') or ''} {best.get('album') or ''}"
        if _is_speed_reverb_mismatch(orig_blob, cand_blob):
            return

    if best.get("artist"):
        track["artist"] = str(best["artist"]).strip()
    if best.get("albumArtist"):
        track["albumArtist"] = str(best["albumArtist"]).strip()
    elif best.get("artist"):
        track["albumArtist"] = str(best["artist"]).strip()
    if best.get("title"):
        track["title"] = str(best["title"]).strip()
    if best.get("album"):
        track["album"] = str(best["album"]).strip()
    if best.get("year"):
        track["year"] = str(best["year"]).strip()[:4]
    matched_rel = track.get("matchedRelease")
    if isinstance(matched_rel, dict):
        if matched_rel.get("title"):
            track["album"] = str(matched_rel["title"]).strip()
        if matched_rel.get("albumArtist"):
            track["albumArtist"] = str(matched_rel["albumArtist"]).strip()
        if matched_rel.get("year"):
            track["year"] = str(matched_rel["year"]).strip()[:4]
        if matched_rel.get("isCompilation"):
            track["compilationFlag"] = True
        tl = matched_rel.get("tracklist") or []
        if tl and isinstance(tl[0], dict) and tl[0].get("position"):
            pos = int(tl[0]["position"])
            if pos > 0:
                track["trackNumber"] = str(pos).zfill(2)
                track["matchedReleaseTrackPos"] = pos


def _plan_inbox_track_destination(
    track: Dict[str, Any],
    rel_under_inbox: str,
    album_quality: str,
    is_mixed_manual_review: bool,
    existing_tracks: List[Dict[str, Any]],
    used_rel_lower: Set[str],
    cfg: Dict[str, Any],
) -> Tuple[str, str, str]:
    """Berechnet Klassifizierung und sicheren Zielpfad fuer eine Datei aus 'New Musik'."""
    ext = str(track.get("extension") or Path(track.get("fileName") or "track.mp3").suffix or ".mp3").lower()
    threshold = float(cfg.get("confidenceThreshold", CONFIDENCE_THRESHOLD))
    conf = float(track.get("acoustidConfidence") or 0.0)
    matched_rel = track.get("matchedRelease") if isinstance(track.get("matchedRelease"), dict) else None
    orig_tags = track.get("originalTags") or {}
    codec_quality = _classify_quality_py(
        str(track.get("codec") or ""), int(track.get("bitrateKbps") or 0), cfg
    )

    track_blob = " ".join(
        str(x or "")
        for x in (
            track.get("artist"),
            track.get("title"),
            track.get("album"),
            orig_tags.get("artist"),
            orig_tags.get("title"),
            orig_tags.get("album"),
            track.get("fileName"),
            track.get("sourceDir"),
        )
    )
    track_variants = _detect_speed_reverb_variants(track_blob)
    is_slowed_reverb = bool(track_variants)
    has_remix_kw = bool(_REMIX_KEYWORD_PY_RE.search(str(track.get("title") or orig_tags.get("title") or "")))
    low_conf = conf < threshold
    missing_mb = not track.get("mbRecordingId")

    # Pruefen, ob das gematchte Release explizit dieselbe Slowed/Reverb-Variante traegt
    rel_matches_variant = False
    if matched_rel and not low_conf:
        rel_title_blob = f"{matched_rel.get('title') or ''} {matched_rel.get('albumArtist') or ''}"
        tl_titles = " ".join(
            str(item.get("title") or "") if isinstance(item, dict) else str(item or "")
            for item in (matched_rel.get("tracklist") or [])
        )
        if _detect_speed_reverb_variants(f"{rel_title_blob} {tl_titles}") == track_variants:
            rel_matches_variant = True

    # 1. Slowed/Reverb/Sped-Up/Nightcore/8D oder DJ-Remix -> geschuetzt nach DJ-Remixes/
    if (is_slowed_reverb and not rel_matches_variant) or (has_remix_kw and (low_conf or missing_mb)):
        safe_artist = _sanitize_path_segment_py(
            str(orig_tags.get("artist") or track.get("artist") or "Unbekannter Kuenstler")
        )
        safe_title = _sanitize_path_segment_py(
            str(orig_tags.get("title") or track.get("title") or Path(track.get("fileName") or "Track").stem)
        )
        dj_layout = str(cfg.get("djRemixLayout") or "root_folder")
        if dj_layout == "split_by_quality":
            q_root = "Lossless" if codec_quality == "lossless" else "Lossy"
            raw_target = f"{q_root}/DJ-Remixes/{safe_artist}/{safe_title}{ext}"
        else:
            raw_target = f"DJ-Remixes/{safe_artist}/{safe_title}{ext}"
        return (
            "dj_remix",
            _ensure_unique_target_rel(raw_target, used_rel_lower),
            "Slowed-/Reverb-/Remix-Edit erkannt — Originaltitel geschuetzt & einsortiert.",
        )

    # 2. Duplikat-Pruefung gegen bestehende Bibliothek (strikt varianten-isoliert, nie loeschen!)
    mb_rec_id = track.get("mbRecordingId")
    norm_artist = _norm_cmp(str(track.get("artist") or ""))
    norm_title = _norm_cmp(str(track.get("title") or ""))
    dur = int(track.get("durationSec") or 0)
    new_rank = _quality_rank_py(track)
    for ex in existing_tracks:
        if not isinstance(ex, dict) or ex.get("id") == track.get("id"):
            continue
        ex_path = str(ex.get("sourceRelativePath") or "")
        if ex_path.lower().startswith(("_duplikate/", "_review/", "dj-remixes/")):
            continue
        ex_blob = " ".join(
            str(x or "")
            for x in (
                ex.get("artist"),
                ex.get("title"),
                ex.get("album"),
                ex.get("fileName"),
                ex.get("sourceDir"),
            )
        )
        if _detect_speed_reverb_variants(ex_blob) != track_variants:
            continue
        same_mb = bool(mb_rec_id and ex.get("mbRecordingId") == mb_rec_id)
        ex_dur = int(ex.get("durationSec") or 0)
        same_meta = (
            bool(norm_artist and norm_title)
            and _norm_cmp(str(ex.get("artist") or "")) == norm_artist
            and _norm_cmp(str(ex.get("title") or "")) == norm_title
            and (dur == 0 or ex_dur == 0 or abs(dur - ex_dur) <= 2)
        )
        if (same_mb or same_meta) and _quality_rank_py(ex) >= new_rank:
            safe_artist = _sanitize_path_segment_py(str(track.get("albumArtist") or track.get("artist") or "Unbekannt"))
            safe_title = _sanitize_path_segment_py(str(track.get("title") or Path(track.get("fileName") or "Track").stem))
            raw_dup = f"_Duplikate/{safe_artist}/{safe_title}{ext}"
            return (
                "duplicate",
                _ensure_unique_target_rel(raw_dup, used_rel_lower),
                "Bereits in gleicher oder hoeherer Qualitaet in der Bibliothek vorhanden.",
            )

    # 3. Unsichere Treffer oder gemischtes Album bei manual_review -> _Review/
    if is_mixed_manual_review or not matched_rel or low_conf:
        review_bucket = "Lossless" if codec_quality == "lossless" else "Lossy"
        clean_parts = [
            _sanitize_path_segment_py(part)
            for part in rel_under_inbox.replace("\\", "/").split("/")
            if part and part not in (".", "..")
        ]
        if not clean_parts:
            clean_parts = [_sanitize_path_segment_py(Path(track.get("fileName") or "Track").stem) + ext]
        elif not clean_parts[-1].lower().endswith(ext):
            clean_parts[-1] = _sanitize_path_segment_py(Path(clean_parts[-1]).stem) + ext
        raw_rev = f"_Review/{review_bucket}/{'/'.join(clean_parts)}"
        reason = (
            "Gemischtes Lossless/Lossy-Album — zur manuellen Pruefung abgelegt."
            if is_mixed_manual_review
            else "Kein sicherer Release-Treffer — in _Review abgelegt."
        )
        return ("review", _ensure_unique_target_rel(raw_rev, used_rel_lower), reason)

    # 4. Verifizierter Album-Track -> Lossless/ oder Lossy/ (bzw. Lossy/Low-Quality/)
    if album_quality == "lossless":
        root_dir = "Lossless"
    elif album_quality == "lossy_low":
        root_dir = "Lossy/Low-Quality"
    else:
        root_dir = "Lossy"

    is_comp = bool(track.get("compilationFlag")) or bool(matched_rel.get("isCompilation")) or (
        _norm_cmp(str(track.get("albumArtist") or "")) == "various artists"
    )
    artist_folder = (
        "Various Artists"
        if is_comp
        else _sanitize_path_segment_py(str(track.get("albumArtist") or track.get("artist") or "Unbekannter Kuenstler"))
    )
    raw_album = str(track.get("album") or "").strip()
    raw_year = str(track.get("year") or "").strip()[:4]
    if raw_album:
        safe_album = _sanitize_path_segment_py(raw_album)
        album_folder = f"{raw_year} - {safe_album}" if raw_year.isdigit() and len(raw_year) == 4 else safe_album
    else:
        album_folder = "Singles & Lose Tracks"

    safe_title = _sanitize_path_segment_py(str(track.get("title") or Path(track.get("fileName") or "Track").stem))
    raw_tn = str(track.get("trackNumber") or "").strip()
    tn_prefix = f"{raw_tn.zfill(2)} - " if raw_tn.isdigit() else ""
    if is_comp:
        safe_trk_artist = _sanitize_path_segment_py(str(track.get("artist") or "Unbekannt"))
        file_part = f"{tn_prefix}{safe_trk_artist} - {safe_title}{ext}"
    else:
        file_part = f"{tn_prefix}{safe_title}{ext}"

    raw_target = f"{root_dir}/{artist_folder}/{album_folder}/{file_part}"
    return (
        "album_track",
        _ensure_unique_target_rel(raw_target, used_rel_lower),
        "Automatisch erkannt, getaggt und einsortiert.",
    )


def _build_inbox_status_payload() -> Dict[str, Any]:
    inbox_dir = get_new_music_dir()
    return {
        "enabled": bool(inbox_runtime_state.get("enabled", NEW_MUSIC_AUTO_IMPORT)),
        "folderName": NEW_MUSIC_DIR_NAME,
        "folderPath": str(inbox_dir),
        "exists": _path_exists_safe(inbox_dir),
        "watching": bool(inbox_runtime_state.get("watching", False)),
        "processing": bool(inbox_runtime_state.get("processing", False)),
        "pendingCount": int(inbox_runtime_state.get("pendingCount") or 0),
        "pollIntervalSec": NEW_MUSIC_POLL_INTERVAL,
        "lastCheckIso": inbox_runtime_state.get("lastCheckIso"),
        "lastImportIso": inbox_runtime_state.get("lastImportIso"),
        "totalImportedCount": int(inbox_runtime_state.get("totalImportedCount") or 0),
        "recentImports": list(inbox_runtime_state.get("recentImports") or []),
        "lastError": inbox_runtime_state.get("lastError"),
    }


def _collect_ready_inbox_files(
    inbox_dir: Path, force_settle: bool = False
) -> Tuple[List[Tuple[Path, str, str, os.stat_result]], List[Tuple[Path, str, str]], int]:
    """Findet fertig kopierte Audio-Dateien (+ Begleitdateien) im Drop-Ordner 'New Musik'."""
    now = time.time()
    ready_audio: List[Tuple[Path, str, str, os.stat_result]] = []
    companions: List[Tuple[Path, str, str]] = []
    settling_count = 0
    seen_now: Set[str] = set()

    if not _path_exists_safe(inbox_dir):
        _inbox_seen_files.clear()
        return ready_audio, companions, 0

    for root, dirnames, filenames in os.walk(inbox_dir):
        dirnames[:] = [d for d in sorted(dirnames) if not d.startswith(".") and d not in IGNORED_DIR_NAMES]
        root_path = Path(root)
        for fname in sorted(filenames):
            if fname.startswith(".") or fname.lower() in _OS_JUNK_NAMES:
                continue
            full_path = root_path / fname
            ext = full_path.suffix.lower()
            if ext in _INBOX_TEMP_EXTS or ext in VIDEO_EXTS:
                continue
            try:
                stat = full_path.stat()
                rel_from_music = full_path.relative_to(MUSIC_DIR).as_posix()
                rel_under_inbox = full_path.relative_to(inbox_dir).as_posix()
            except (OSError, ValueError):
                continue

            if ext in COMPANION_EXTS:
                companions.append((full_path, rel_from_music, rel_under_inbox))
                continue
            if ext not in AUDIO_EXTS:
                continue

            seen_now.add(rel_from_music)
            if force_settle:
                ready_audio.append((full_path, rel_from_music, rel_under_inbox, stat))
                continue

            prev = _inbox_seen_files.get(rel_from_music)
            age_sec = max(0.0, now - stat.st_mtime)
            if prev is None:
                _inbox_seen_files[rel_from_music] = (stat.st_size, stat.st_mtime_ns, now)
                # Bereits aeltere Dateien (z. B. vor Container-Start abgelegt) sofort zulassen
                if age_sec >= max(NEW_MUSIC_SETTLE_SECONDS * 2, 8):
                    ready_audio.append((full_path, rel_from_music, rel_under_inbox, stat))
                else:
                    settling_count += 1
            else:
                prev_size, prev_mtime_ns, first_seen = prev
                if prev_size == stat.st_size and prev_mtime_ns == stat.st_mtime_ns and (
                    (now - first_seen) >= NEW_MUSIC_SETTLE_SECONDS or age_sec >= NEW_MUSIC_SETTLE_SECONDS
                ):
                    ready_audio.append((full_path, rel_from_music, rel_under_inbox, stat))
                else:
                    _inbox_seen_files[rel_from_music] = (stat.st_size, stat.st_mtime_ns, now)
                    settling_count += 1

    # Veraltete Eintraege aus _inbox_seen_files aufraeumen
    for stale_key in list(_inbox_seen_files.keys()):
        if stale_key not in seen_now:
            _inbox_seen_files.pop(stale_key, None)

    return ready_audio, companions, settling_count


_NON_ALBUM_ROOT_DIRS_LOWER = {
    "",
    ".",
    NEW_MUSIC_DIR_NAME.lower(),
    "_review",
    "_review/lossless",
    "_review/lossy",
    "_duplikate",
    "dj-remixes",
}


def _apply_album_context_sibling_rescue_py(
    tracks: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    indices: Optional[List[int]] = None,
) -> int:
    """Einheitliche Album-Kontext-Rettung fuer Python-Pipelines (New Musik & Review-Auto-Apply).
    Wenn >= 50 % (mind. 2) Tracks im selben Album-Unterordner sicher dasselbe Release treffen,
    werden kompatible Studio-Geschwister (strikt Slowed/Reverb- & Remix-isoliert) mitgerettet."""
    threshold = float(cfg.get("confidenceThreshold", CONFIDENCE_THRESHOLD))
    target_indices = list(indices) if indices is not None else list(range(len(tracks)))

    by_dir: Dict[str, List[int]] = {}
    for idx in target_indices:
        if idx < 0 or idx >= len(tracks):
            continue
        t = tracks[idx]
        if not isinstance(t, dict):
            continue
        sdir = str(t.get("sourceDir") or "").strip().strip("/")
        if sdir.lower() in _NON_ALBUM_ROOT_DIRS_LOWER:
            continue
        by_dir.setdefault(sdir.lower(), []).append(idx)

    rescued_total = 0
    for _dir_key, idxs in by_dir.items():
        if len(idxs) < 2:
            continue
        rel_counts: Dict[str, int] = {}
        rel_samples: Dict[str, Dict[str, Any]] = {}
        for i in idxs:
            t = tracks[i]
            rel = t.get("matchedRelease")
            if isinstance(rel, dict) and float(t.get("acoustidConfidence") or 0.0) >= threshold:
                rkey = str(rel.get("releaseId") or _norm_cmp(str(rel.get("title") or "")))
                if not rkey:
                    continue
                rel_counts[rkey] = rel_counts.get(rkey, 0) + 1
                if rkey not in rel_samples:
                    rel_samples[rkey] = rel
        if not rel_counts:
            continue

        dom_key, dom_count = max(rel_counts.items(), key=lambda kv: kv[1])
        if dom_count < 2 or (dom_count / len(idxs)) < 0.5:
            continue

        dom_rel = rel_samples[dom_key]
        dom_cover = next(
            (
                tracks[i].get("cover")
                for i in idxs
                if isinstance(tracks[i].get("cover"), dict)
                and tracks[i]["cover"].get("imageUrl")
            ),
            None,
        )
        dom_title = str(dom_rel.get("title") or "").strip()
        dom_artist = str(dom_rel.get("albumArtist") or "").strip()
        dom_year = str(dom_rel.get("year") or "").strip()[:4]
        dom_variants = _detect_speed_reverb_variants(f"{dom_title} {dom_artist}")
        norm_dom_artist = _norm_cmp(dom_artist)
        norm_dom_album = _norm_cmp(dom_title)
        is_comp = bool(dom_rel.get("isCompilation")) or norm_dom_artist == "various artists"

        for i in idxs:
            t = tracks[i]
            if isinstance(t.get("matchedRelease"), dict) and float(t.get("acoustidConfidence") or 0.0) >= threshold:
                continue
            orig_tags = t.get("originalTags") or {}
            track_blob = " ".join(
                str(x or "")
                for x in (
                    t.get("artist"),
                    t.get("title"),
                    t.get("album"),
                    orig_tags.get("artist"),
                    orig_tags.get("title"),
                    orig_tags.get("album"),
                    t.get("fileName"),
                    t.get("sourceDir"),
                )
            )
            if _detect_speed_reverb_variants(track_blob) != dom_variants:
                continue
            if _REMIX_KEYWORD_PY_RE.search(str(t.get("title") or orig_tags.get("title") or "")):
                continue

            norm_t_artist = _norm_cmp(
                str(t.get("albumArtist") or t.get("artist") or orig_tags.get("artist") or "")
            )
            norm_t_album = _norm_cmp(str(t.get("album") or orig_tags.get("album") or ""))
            artist_ok = (
                is_comp
                or not norm_dom_artist
                or not norm_t_artist
                or norm_t_artist == norm_dom_artist
                or norm_t_artist in norm_dom_artist
                or norm_dom_artist in norm_t_artist
            )
            album_ok = (
                not norm_dom_album
                or not norm_t_album
                or norm_t_album == norm_dom_album
                or norm_t_album in norm_dom_album
                or norm_dom_album in norm_t_album
            )
            if not (artist_ok and album_ok):
                continue

            rescued_conf = max(
                float(t.get("acoustidConfidence") or 0.0),
                min(0.92, round(threshold + 0.01, 2)),
            )
            t["acoustidConfidence"] = rescued_conf
            t["matchedRelease"] = dict(dom_rel)
            if dom_title:
                t["album"] = dom_title
            if dom_artist:
                t["albumArtist"] = dom_artist
            if dom_year:
                t["year"] = dom_year
            if is_comp:
                t["compilationFlag"] = True
            t["lookupError"] = None
            t["detachReason"] = None
            if dom_cover and not (isinstance(t.get("cover"), dict) and t["cover"].get("imageUrl")):
                t["cover"] = dict(dom_cover)
            norm_t_title = _norm_cmp(str(t.get("title") or ""))
            if norm_t_title and not t.get("trackNumber"):
                for item in dom_rel.get("tracklist") or []:
                    if isinstance(item, dict) and _norm_cmp(str(item.get("title") or "")) == norm_t_title:
                        pos = int(item.get("position") or 0)
                        if pos > 0:
                            t["trackNumber"] = str(pos).zfill(2)
                            t["matchedReleaseTrackPos"] = pos
                        break
            rescued_total += 1

    return rescued_total


async def process_new_music_inbox(
    force_settle: bool = False,
    req_cfg: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Scannt, erkennt, taggt und sortiert alle neuen Dateien aus /music/New Musik vollautomatisch."""
    lock = _get_inbox_lock()
    if lock.locked():
        return {"processed": 0, "skipped": True, "reason": "Inbox-Import laeuft bereits.", "inbox": _build_inbox_status_payload()}
    if _is_job_running():
        return {"processed": 0, "skipped": True, "reason": "Haupt-Pipeline laeuft gerade.", "inbox": _build_inbox_status_payload()}

    async with lock:
        inbox_dir = ensure_new_music_dir()
        inbox_runtime_state["lastCheckIso"] = datetime.now(timezone.utc).isoformat()
        ready_audio, inbox_companions, settling_count = await asyncio.to_thread(
            _collect_ready_inbox_files, inbox_dir, force_settle
        )
        inbox_runtime_state["pendingCount"] = len(ready_audio) + settling_count
        if not ready_audio:
            return {"processed": 0, "settling": settling_count, "inbox": _build_inbox_status_payload()}

        cfg = {**build_server_config(), **(req_cfg or {})}
        inbox_runtime_state["processing"] = True
        inbox_runtime_state["lastError"] = None
        imported_records: List[Dict[str, Any]] = []
        moved_tracks: List[Dict[str, Any]] = []
        touched_dirs: List[Path] = []
        cover_cache: Dict[str, Optional[Tuple[bytes, str]]] = {}

        try:
            print(
                f"[Lydra] New Musik Drop-Ordner: {len(ready_audio)} neue Datei(en) erkannt — starte Auto-Scan & Sortierung.",
                flush=True,
            )
            state = await asyncio.to_thread(load_persisted_state) or {
                "tracks": [],
                "companions": [],
                "leftovers": [],
                "mode1Completed": False,
                "mode2Completed": False,
                "mode3Completed": False,
            }
            existing_tracks: List[Dict[str, Any]] = list(state.get("tracks") or [])
            used_rel_lower: Set[str] = {
                str(t.get("sourceRelativePath") or "").lower()
                for t in existing_tracks
                if isinstance(t, dict) and t.get("sourceRelativePath")
            }

            # Schritt 1: Inspect + Album-First Pre-Resolver + paralleler Live-Lookup + Sibling-Rettung
            raw_entries: List[Tuple[Path, str, str, Dict[str, Any]]] = []
            for full_path, rel_from_music, rel_under_inbox, stat in ready_audio:
                probed, meta = await asyncio.to_thread(inspect_audio_fast, full_path)
                if probed.get("kind") != "audio":
                    continue
                parent_rel = Path(rel_from_music).parent.as_posix()
                source_dir = "" if parent_rel == "." else parent_rel
                track = _build_track_from_audio_file(
                    full_path, rel_from_music, source_dir, full_path.name, stat, probed, meta
                )
                raw_entries.append((full_path, rel_from_music, rel_under_inbox, track))

            if not raw_entries:
                inbox_runtime_state["pendingCount"] = settling_count
                return {"processed": 0, "settling": settling_count, "inbox": _build_inbox_status_payload()}

            inbox_tracks: List[Dict[str, Any]] = [e[3] for e in raw_entries]
            inbox_indices = list(range(len(inbox_tracks)))
            album_bundles = await _pre_resolve_album_folders(inbox_tracks, inbox_indices, force_refresh=False)

            async def _lookup_inbox_one(_pos: int, idx: int) -> None:
                bundle = album_bundles.get(idx)
                updated_track, _hit, _err = await (
                    lookup_track_metadata(inbox_tracks[idx], cfg, album_bundle=bundle)
                    if bundle is not None
                    else lookup_track_metadata(inbox_tracks[idx], cfg)
                )
                inbox_tracks[idx] = updated_track

            await _run_parallel_workers(inbox_indices, _lookup_inbox_one, concurrency=ANALYZE_CONCURRENCY)

            sibling_rescued = _apply_album_context_sibling_rescue_py(inbox_tracks, cfg, indices=inbox_indices)
            if sibling_rescued > 0:
                print(
                    f"[Lydra] New Musik Album-Kontext-Rettung: {sibling_rescued} Geschwister-Track(s) gerettet.",
                    flush=True,
                )

            prepared: List[Tuple[Path, str, str, Dict[str, Any]]] = []
            for idx, (full_path, rel_from_music, rel_under_inbox, _orig) in enumerate(raw_entries):
                trk = inbox_tracks[idx]
                _apply_verified_candidate_to_track(trk, cfg)
                prepared.append((full_path, rel_from_music, rel_under_inbox, trk))

            # Schritt 2: Album-Qualitaet fuer Unterordner innerhalb von New Musik konsistent bestimmen
            by_inbox_subdir: Dict[str, List[str]] = {}
            for _fp, _rfm, rel_under_inbox, trk in prepared:
                sub = Path(rel_under_inbox).parent.as_posix()
                q = _classify_quality_py(str(trk.get("codec") or ""), int(trk.get("bitrateKbps") or 0), cfg)
                if sub and sub != ".":
                    by_inbox_subdir.setdefault(sub, []).append(q)

            subdir_quality: Dict[str, Tuple[str, bool]] = {}
            for sub, qs in by_inbox_subdir.items():
                has_ll = "lossless" in qs
                has_lh = "lossy_high" in qs
                has_lo = "lossy_low" in qs
                is_mixed = has_ll and (has_lh or has_lo)
                if is_mixed and cfg.get("mixedAlbumStrategy") == "manual_review":
                    subdir_quality[sub] = ("lossy_high", True)
                elif has_lo:
                    subdir_quality[sub] = ("lossy_low", False)
                elif has_lh:
                    subdir_quality[sub] = ("lossy_high", False)
                else:
                    subdir_quality[sub] = ("lossless", False)

            # Schritt 3: Taggen + Atomares Verschieben + Rollback-Journal
            journal = load_journal()
            journal_entries = list(journal.get("entries") or [])
            dest_dir_by_inbox_subdir: Dict[str, Path] = {}
            now_iso = datetime.now(timezone.utc).isoformat()

            for full_path, rel_from_music, rel_under_inbox, trk in prepared:
                if not full_path.exists():
                    continue
                sub = Path(rel_under_inbox).parent.as_posix()
                if sub and sub != "." and sub in subdir_quality:
                    alb_q, mixed_review = subdir_quality[sub]
                else:
                    alb_q = _classify_quality_py(str(trk.get("codec") or ""), int(trk.get("bitrateKbps") or 0), cfg)
                    mixed_review = False

                cls, target_rel, reason = _plan_inbox_track_destination(
                    trk,
                    rel_under_inbox,
                    alb_q,
                    mixed_review,
                    existing_tracks + moved_tracks,
                    used_rel_lower,
                    cfg,
                )

                # Tagging bei album_track und dj_remix (mit Original-Tag-Snapshot im Rollback-Journal)
                if cls in ("album_track", "dj_remix"):
                    orig_snapshot = dict(trk.get("originalTags") or {})
                    tag_res = await asyncio.to_thread(
                        write_tags_to_audio_file,
                        full_path,
                        trk,
                        cfg,
                        cls == "dj_remix",
                        cover_cache,
                    )
                    if tag_res.get("tagged"):
                        trk["taggedAt"] = now_iso
                        journal_entries.append(
                            {
                                "id": f"inbox-tag-{trk['id']}-{int(time.time())}",
                                "kind": "tag_track",
                                "trackId": trk["id"],
                                "fromPath": rel_from_music,
                                "toPath": rel_from_music,
                                "originalTagsSnapshot": orig_snapshot,
                                "status": "done",
                                "timestampIso": now_iso,
                            }
                        )

                dst_path = safe_resolve_under_music(target_rel)
                dst_path.parent.mkdir(parents=True, exist_ok=True)
                src_lrc = full_path.with_suffix(".lrc")
                touched_dirs.append(full_path.parent)
                await asyncio.to_thread(_atomic_move_file, full_path, dst_path)

                # Generierte oder vorhandene .lrc-Sidecar direkt mitverschieben
                if src_lrc.exists() and src_lrc.is_file():
                    dst_lrc = dst_path.with_suffix(".lrc")
                    if not dst_lrc.exists():
                        try:
                            await asyncio.to_thread(_atomic_move_file, src_lrc, dst_lrc)
                        except OSError:
                            pass

                journal_entries.append(
                    {
                        "id": f"inbox-move-{trk['id']}-{int(time.time())}",
                        "kind": "move_track",
                        "trackId": trk["id"],
                        "fromPath": rel_from_music,
                        "toPath": target_rel,
                        "status": "done",
                        "timestampIso": now_iso,
                    }
                )

                if sub and sub != "." and cls == "album_track" and sub not in dest_dir_by_inbox_subdir:
                    dest_dir_by_inbox_subdir[sub] = dst_path.parent

                # Track-Objekt auf neuen Zielpfad aktualisieren
                new_id = f"trk-{hashlib.sha1(target_rel.encode('utf-8')).hexdigest()[:12]}"
                trk["id"] = new_id
                trk["sourceRelativePath"] = target_rel
                trk["movedToPath"] = target_rel
                trk["fileName"] = dst_path.name
                new_parent = Path(target_rel).parent.as_posix()
                trk["sourceDir"] = "" if new_parent == "." else new_parent
                trk["status"] = "moved"
                if cls == "dj_remix":
                    trk["detachReason"] = reason
                moved_tracks.append(trk)
                _inbox_seen_files.pop(rel_from_music, None)

                imported_records.append(
                    {
                        "fileName": dst_path.name,
                        "artist": trk.get("artist") or "",
                        "title": trk.get("title") or dst_path.stem,
                        "classification": cls,
                        "targetPath": target_rel,
                        "reason": reason,
                        "timestampIso": now_iso,
                    }
                )
                print(
                    f"[Lydra] New Musik -> [{cls}] {rel_under_inbox} => {target_rel}",
                    flush=True,
                )

            # Begleitdateien aus abgelegten Album-Unterordnern mitnehmen
            if cfg.get("moveCompanionFiles", True) and dest_dir_by_inbox_subdir:
                for comp_path, comp_rel_music, comp_rel_inbox in inbox_companions:
                    if not comp_path.exists():
                        continue
                    sub = Path(comp_rel_inbox).parent.as_posix()
                    dst_folder = dest_dir_by_inbox_subdir.get(sub)
                    if dst_folder is None:
                        continue
                    dst_comp = dst_folder / _sanitize_path_segment_py(comp_path.stem, "file")
                    dst_comp = dst_comp.with_suffix(comp_path.suffix.lower())
                    if not dst_comp.exists():
                        try:
                            touched_dirs.append(comp_path.parent)
                            await asyncio.to_thread(_atomic_move_file, comp_path, dst_comp)
                            journal_entries.append(
                                {
                                    "id": f"inbox-comp-{int(time.time())}-{len(journal_entries)}",
                                    "kind": "move_companion",
                                    "fromPath": comp_rel_music,
                                    "toPath": dst_comp.relative_to(MUSIC_DIR).as_posix(),
                                    "status": "done",
                                    "timestampIso": now_iso,
                                }
                            )
                        except OSError:
                            pass

            # Leere Unterordner innerhalb von New Musik entfernen (New Musik selbst bleibt immer geschuetzt!)
            if touched_dirs:
                await asyncio.to_thread(remove_truly_empty_dirs, touched_dirs)

            # Rollback-Journal & State aktualisieren
            if moved_tracks:
                journal["entries"] = journal_entries
                journal["runId"] = journal.get("runId") or f"inbox-{int(time.time())}"
                journal["mode"] = journal.get("mode") if journal.get("mode") != "idle" else "move"
                journal["state"] = "completed"
                journal["lastFsyncIso"] = now_iso
                save_journal(journal)

                by_rel = {
                    str(t.get("sourceRelativePath") or "").lower(): idx
                    for idx, t in enumerate(existing_tracks)
                    if isinstance(t, dict)
                }
                for mt in moved_tracks:
                    key = str(mt.get("sourceRelativePath") or "").lower()
                    if key in by_rel:
                        existing_tracks[by_rel[key]] = mt
                    else:
                        existing_tracks.append(mt)
                        by_rel[key] = len(existing_tracks) - 1
                state["tracks"] = existing_tracks
                state["mode1Completed"] = True
                await asyncio.to_thread(save_persisted_state, state)

                inbox_runtime_state["totalImportedCount"] = (
                    int(inbox_runtime_state.get("totalImportedCount") or 0) + len(imported_records)
                )
                inbox_runtime_state["lastImportIso"] = now_iso
                recent = list(reversed(imported_records)) + list(inbox_runtime_state.get("recentImports") or [])
                inbox_runtime_state["recentImports"] = recent[:25]

            inbox_runtime_state["pendingCount"] = settling_count
            return {
                "processed": len(imported_records),
                "settling": settling_count,
                "imported": imported_records,
                "inbox": _build_inbox_status_payload(),
            }
        except Exception as exc:
            inbox_runtime_state["lastError"] = str(exc)
            print(f"[Lydra] Fehler im New Musik Auto-Import: {exc}", flush=True)
            return {"processed": len(imported_records), "error": str(exc), "inbox": _build_inbox_status_payload()}
        finally:
            inbox_runtime_state["processing"] = False


async def _inbox_watcher_loop() -> None:
    """Ueberwacht /music/New Musik im Hintergrund und sortiert neue Dateien vollautomatisch ein."""
    inbox_runtime_state["watching"] = True
    try:
        # Kurz warten bis Server vollstaendig hochgefahren ist
        await asyncio.sleep(3.0)
        while True:
            try:
                if inbox_runtime_state.get("enabled", True) and _path_exists_safe(MUSIC_DIR):
                    ensure_new_music_dir()
                    if not _is_job_running():
                        await process_new_music_inbox(force_settle=False)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                inbox_runtime_state["lastError"] = str(exc)
                print(f"[Lydra] Inbox-Watcher Hinweis: {exc}", flush=True)
            await asyncio.sleep(NEW_MUSIC_POLL_INTERVAL)
    except asyncio.CancelledError:
        pass
    finally:
        inbox_runtime_state["watching"] = False


class InboxToggleRequest(BaseModel):
    enabled: bool


class InboxProcessRequest(BaseModel):
    forceSettle: bool = True
    config: Optional[Dict[str, Any]] = None


@app.get("/api/inbox/status")
async def api_inbox_status() -> Dict[str, Any]:
    ensure_new_music_dir()
    return _build_inbox_status_payload()


@app.post("/api/inbox/toggle")
async def api_inbox_toggle(req: InboxToggleRequest) -> Dict[str, Any]:
    inbox_runtime_state["enabled"] = bool(req.enabled)
    if req.enabled:
        ensure_new_music_dir()
    return _build_inbox_status_payload()


@app.post("/api/inbox/process")
async def api_inbox_process(req: Optional[InboxProcessRequest] = None) -> Dict[str, Any]:
    force_settle = req.forceSettle if req is not None else True
    req_cfg = req.config if req is not None else None
    return await process_new_music_inbox(force_settle=force_settle, req_cfg=req_cfg)


@app.get("/api/health")
async def api_health() -> Dict[str, Any]:
    journal = load_journal()
    return {
        "status": "ok",
        "version": "1.5.1",
        "music_dir": str(MUSIC_DIR),
        "music_dir_exists": _path_exists_safe(MUSIC_DIR),
        "essentia_available": ESSENTIA_AVAILABLE,
        "acoustid_configured": bool(ACOUSTID_API_KEY),
        "discogs_configured": bool(DISCOGS_TOKEN),
        "musicbrainz_contact": MUSICBRAINZ_CONTACT,
        "shazamio_enabled": ENABLE_SHAZAMIO,
        "shazamio_available": SHAZAMIO_AVAILABLE,
        "wav_embed_media": WAV_EMBED_MEDIA,
        "auto_analyze_on_start": AUTO_ANALYZE_ON_START,
        "journal_state": journal.get("state", "idle"),
        "inbox": _build_inbox_status_payload(),
        "config": build_server_config(),
    }


@app.get("/api/queue")
async def api_queue_status() -> Dict[str, Any]:
    return asdict(queue_state)


@app.post("/api/queue/pause")
async def api_queue_pause() -> Dict[str, Any]:
    pause_event.clear()
    _mark_queue_paused()
    if queue_state.status == "running":
        queue_state.status = "paused"
    return asdict(queue_state)


@app.post("/api/queue/resume")
async def api_queue_resume() -> Dict[str, Any]:
    _mark_queue_resumed()
    pause_event.set()
    if queue_state.activeMode and queue_state.status == "paused":
        queue_state.status = "running"
    return asdict(queue_state)


@app.post("/api/rescan")
async def api_rescan() -> Dict[str, Any]:
    if _is_job_running():
        raise HTTPException(
            status_code=409,
            detail="Eine Hintergrund-Aufgabe laeuft bereits — bitte warten oder pausieren.",
        )
    state = await asyncio.to_thread(ensure_state_loaded, True, _update_scan_progress)
    return {"rescanned": True, "trackCount": len(state.get("tracks") or [])}


def _summarize_kept_dir_reason(dir_name: str) -> str:
    target = MUSIC_DIR / dir_name
    if not target.exists() or not target.is_dir():
        return dir_name
    exts: List[str] = []
    has_audio = False
    has_video = False
    for _r, _dirs, files in os.walk(str(target)):
        for f in files:
            ext = Path(f).suffix.lower()
            if ext in AUDIO_EXTS:
                has_audio = True
            elif ext in VIDEO_EXTS:
                has_video = True
            elif ext and ext not in _ORPHAN_CLEANUP_EXTS and ext not in exts:
                exts.append(ext)
            if len(exts) >= 3 and has_audio and has_video:
                break
    tags: List[str] = []
    if has_audio:
        tags.append("Audio")
    if has_video:
        tags.append("Video")
    tags.extend(exts[:2])
    return f"{dir_name} ({', '.join(tags)})" if tags else dir_name


@app.post("/api/cleanup-empty")
async def api_cleanup_empty() -> Dict[str, Any]:
    if _is_job_running():
        raise HTTPException(
            status_code=409,
            detail="Aufraeumen waehrend laufender Hintergrund-Aufgabe nicht erlaubt.",
        )
    journal = load_journal()
    allowed_orphan_dirs = set(journal.get("movedSourceDirs") or [])
    removed_dirs, removed_files, kept_dirs = await asyncio.to_thread(
        cleanup_residual_source_dirs, allowed_orphan_dirs
    )
    kept_reasons = await asyncio.to_thread(
        lambda: [_summarize_kept_dir_reason(d) for d in kept_dirs[:8]]
    )
    return {
        "cleaned": True,
        "removedCount": len(removed_dirs),
        "removedFilesCount": removed_files,
        "removedDirs": removed_dirs[:50],
        "keptCount": len(kept_dirs),
        "keptSample": kept_dirs[:10],
        "keptReasons": kept_reasons,
    }


@app.post("/api/backup/confirm")
def api_confirm_backup(req: BackupConfirmRequest) -> Dict[str, Any]:
    if not req.confirmed:
        raise HTTPException(status_code=400, detail="Backup-Bestaetigung erforderlich.")
    journal = load_journal()
    journal["backupConfirmedAt"] = datetime.now(timezone.utc).isoformat()
    save_journal(journal)
    return {"confirmed": True, "backupConfirmedAt": journal["backupConfirmedAt"]}


@app.get("/api/journal")
async def api_get_journal() -> Dict[str, Any]:
    return load_journal()


@app.get("/api/state")
async def api_get_state() -> Dict[str, Any]:
    journal = load_journal()
    state = load_persisted_state() or {
        "tracks": [],
        "companions": [],
        "leftovers": [],
        "mode1Completed": False,
        "mode2Completed": False,
        "mode3Completed": False,
    }
    raw_tracks = list(state.get("tracks") or [])
    compact_tracks = [_compact_track_for_bulk_state(t) for t in raw_tracks if isinstance(t, dict)]
    raw_journal_entries = journal.get("entries") or []
    compact_journal_entries = [
        {
            "id": e.get("id", ""),
            "kind": e.get("kind", "tag_track"),
            "status": e.get("status", "done"),
        }
        for e in raw_journal_entries
        if isinstance(e, dict)
    ]
    compact_journal = {**journal, "entries": compact_journal_entries}
    return {
        "tracks": compact_tracks,
        "companions": list(state.get("companions") or []),
        "leftovers": list(state.get("leftovers") or []),
        "journal": compact_journal,
        "cache": read_cache_stats(),
        "queue": asdict(queue_state),
        "inbox": _build_inbox_status_payload(),
        "config": build_server_config(),
        "mode1Completed": bool(state.get("mode1Completed")),
        "mode2Completed": bool(state.get("mode2Completed"))
        or (journal.get("mode") in ("tag", "move", "rerun") and journal.get("state") == "completed"),
        "mode3Completed": bool(state.get("mode3Completed"))
        or (journal.get("mode") in ("move", "rerun") and journal.get("state") == "completed"),
    }


@app.get("/api/tracks/{track_id}")
async def api_get_track_detail(track_id: str) -> Dict[str, Any]:
    state = load_persisted_state()
    if not state:
        raise HTTPException(status_code=404, detail="Kein Zustand geladen.")
    for t in state.get("tracks") or []:
        if isinstance(t, dict) and t.get("id") == track_id:
            return t
    raise HTTPException(status_code=404, detail=f"Track {track_id} nicht gefunden.")


@app.post("/api/mode/analyze")
async def api_mode_analyze(req: ModeAnalyzeRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {"started": False, "reason": "Analyse laeuft bereits", "queue": asdict(queue_state)}
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="analyze",
        status="running",
        processedCount=req.resumeFrom,
        totalCount=0,
        currentTrackLabel="Starte Modus 1 (Read-Only Analyse) …",
        checkpointIndex=req.resumeFrom,
    )
    active_task = asyncio.create_task(_run_analyze_job(req.resumeFrom, req.config))
    return {"started": True, "mode": "analyze", "queue": asdict(queue_state)}


@app.post("/api/mode/retry-failed")
async def api_mode_retry_failed(req: ModeRetryFailedRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="retry_failed",
        status="running",
        currentTrackLabel="Starte MusicBrainz-Nachpruefung …",
    )
    active_task = asyncio.create_task(
        _run_retry_failed_job(req.trackIds, req.includeUnmatched, req.config)
    )
    return {"started": True, "mode": "retry_failed", "queue": asdict(queue_state)}


async def _run_retag_audio_id_job(
    scope: str = "review",
    track_ids: Optional[List[str]] = None,
    use_audio_id: bool = True,
    req_cfg: Optional[Dict[str, Any]] = None,
) -> None:
    global queue_state
    cfg = {**build_server_config(), **(req_cfg or {})}
    threshold = float(cfg.get("confidenceThreshold", CONFIDENCE_THRESHOLD))
    try:
        state = await asyncio.to_thread(load_persisted_state)
        if not state or not (state.get("tracks") or []):
            queue_state = QueueStatus(
                activeMode="retag_audio_id",
                status="completed",
                processedCount=0,
                totalCount=0,
                errorCount=0,
                cacheHitCount=0,
                etaSeconds=0,
                currentTrackLabel="",
                checkpointIndex=0,
                errors=[],
            )
            return

        tracks: List[Dict[str, Any]] = list(state.get("tracks") or [])
        explicit_set = set(track_ids) if track_ids else None

        if scope == "review" and explicit_set is None:
            new_review_tracks = await asyncio.to_thread(_discover_untracked_review_files, tracks)
            if new_review_tracks:
                tracks.extend(new_review_tracks)
                state["tracks"] = tracks

        target_indices: List[int] = []

        for idx, t in enumerate(tracks):
            if not isinstance(t, dict):
                continue
            if scope == "selected" and explicit_set is not None:
                if t.get("id") in explicit_set:
                    target_indices.append(idx)
            elif scope == "all":
                target_indices.append(idx)
            else:
                # scope == "review": alle offenen Review-Kandidaten (manuell bestaetigte ueberspringen)
                if _is_review_candidate_track(t, threshold):
                    target_indices.append(idx)

        total_targets = len(target_indices)
        queue_state = QueueStatus(
            activeMode="retag_audio_id",
            status="running" if total_targets > 0 else "completed",
            processedCount=0,
            totalCount=total_targets,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="",
            checkpointIndex=0,
            errors=[],
        )

        if total_targets == 0:
            return

        print(
            f"[Lydra] Audio-ID Nach-Taggen gestartet (Scope={scope}, Tracks={total_targets}, Worker={ANALYZE_CONCURRENCY}, AcoustID={bool(ACOUSTID_API_KEY)}, ShazamIO={SHAZAMIO_AVAILABLE}).",
            flush=True,
        )
        _mark_queue_resumed()
        eta_tracker = _EtaTracker(alpha=0.22)
        eta_tracker.mark_step_start()
        state_save_lock = asyncio.Lock()
        done_count = 0

        async def _process_retag(_pos: int, track_idx: int) -> None:
            nonlocal done_count
            track = await asyncio.to_thread(_refresh_track_tags_from_disk, tracks[track_idx])
            queue_state.currentTrackLabel = f"Musik-ID: {track.get('artist', '')} — {track.get('title', track.get('fileName', ''))}"
            updated_track, hit, err_msg = await lookup_track_metadata(
                track, cfg, force_refresh=True, use_audio_id=use_audio_id
            )
            tracks[track_idx] = updated_track
            done_count += 1
            queue_state.processedCount = done_count
            queue_state.checkpointIndex = done_count
            queue_state.etaSeconds = eta_tracker.record_progress(done_count, total_targets)
            if hit:
                queue_state.cacheHitCount += 1
            if err_msg:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"audioid-err-{track_idx}",
                        "stage": "Musik-ID",
                        "trackLabel": track.get("fileName", ""),
                        "message": err_msg,
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]

            if done_count % 10 == 0 or done_count == total_targets:
                async with state_save_lock:
                    state["tracks"] = tracks
                    state["mode1Completed"] = True
                    snapshot = {**state, "tracks": list(tracks)}
                    await asyncio.to_thread(save_persisted_state, snapshot)
                    print(
                        f"[Lydra] Audio-ID Nach-Taggen: {done_count}/{total_targets} Tracks.",
                        flush=True,
                    )

        await _run_parallel_workers(target_indices, _process_retag, concurrency=ANALYZE_CONCURRENCY)

        sibling_rescued = _apply_album_context_sibling_rescue_py(tracks, cfg, indices=target_indices)
        if sibling_rescued > 0:
            print(
                f"[Lydra] Audio-ID Album-Kontext-Rettung: {sibling_rescued} Geschwister-Track(s) zusaetzlich gerettet.",
                flush=True,
            )

        state["tracks"] = tracks
        state["mode1Completed"] = True
        snapshot = {**state, "tracks": list(tracks)}
        await asyncio.to_thread(save_persisted_state, snapshot)
        queue_state.status = "completed"
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Audio-ID Nach-Taggen abgeschlossen ({total_targets} Tracks geprueft).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Musik-ID-Fehler: {exc}"
        print(f"[Lydra] Fehler bei Audio-ID Nach-Taggen: {exc}", flush=True)


@app.post("/api/mode/retag-audio-id")
async def api_mode_retag_audio_id(req: ModeRetagAudioIdRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="retag_audio_id",
        status="running",
        currentTrackLabel="Starte Musik-ID Erkennung …",
    )
    active_task = asyncio.create_task(
        _run_retag_audio_id_job(req.scope, req.trackIds, req.useAudioId, req.config)
    )
    return {
        "started": True,
        "mode": "retag_audio_id",
        "acoustidActive": bool(ACOUSTID_API_KEY),
        "shazamioActive": SHAZAMIO_AVAILABLE,
        "queue": asdict(queue_state),
    }


def _is_review_candidate_track(track: Dict[str, Any], threshold: float) -> bool:
    """Prueft, ob ein Track aktuell im Review-Status ist (ohne manuell bestaetigte Tracks)."""
    manual = str(track.get("manualAssignment") or "none").lower()
    if manual in ("album_track", "dj_remix", "duplicate"):
        return False
    rel_p = str(track.get("sourceRelativePath") or "")
    conf = float(track.get("acoustidConfidence") or 0.0)
    return (
        rel_p.startswith("_Review/")
        or not track.get("matchedRelease")
        or conf < threshold
        or bool(track.get("lookupError"))
    )


def _discover_untracked_review_files(existing_tracks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Scannt blitzschnell NUR den Ordner _Review/ auf neu abgelegte Audio-Dateien."""
    review_dir = MUSIC_DIR / "_Review"
    if not _path_exists_safe(review_dir) or not review_dir.is_dir():
        return []
    known_rels = {
        str(t.get("sourceRelativePath") or "").lower()
        for t in existing_tracks
        if isinstance(t, dict) and t.get("sourceRelativePath")
    }
    discovered: List[Dict[str, Any]] = []
    for root, dirnames, filenames in os.walk(review_dir):
        dirnames[:] = [d for d in sorted(dirnames) if not d.startswith(".") and d not in IGNORED_DIR_NAMES]
        root_path = Path(root)
        for fname in sorted(filenames):
            if fname.startswith(".") or fname.lower() in _OS_JUNK_NAMES:
                continue
            full_path = root_path / fname
            if full_path.suffix.lower() not in AUDIO_EXTS:
                continue
            try:
                rel_from_music = full_path.relative_to(MUSIC_DIR).as_posix()
            except ValueError:
                continue
            if rel_from_music.lower() in known_rels:
                continue
            try:
                stat = full_path.stat()
            except OSError:
                continue
            probed, meta = inspect_audio_fast(full_path)
            if probed.get("kind") != "audio":
                continue
            parent_rel = Path(rel_from_music).parent.as_posix()
            source_dir = "" if parent_rel == "." else parent_rel
            trk = _build_track_from_audio_file(
                full_path, rel_from_music, source_dir, full_path.name, stat, probed, meta
            )
            discovered.append(trk)
            known_rels.add(rel_from_music.lower())
    return discovered


def _refresh_track_tags_from_disk(track: Dict[str, Any]) -> Dict[str, Any]:
    """Liest aktuelle Datei-Tags + Dateinamen-Fallback neu ein, ohne manuelle UI-Edits zu zerstören."""
    rel_p = str(track.get("sourceRelativePath") or "")
    if not rel_p:
        return track
    try:
        full_path = safe_resolve_under_music(rel_p)
    except Exception:
        return track
    if not full_path.exists() or not full_path.is_file():
        return track
    try:
        stat = full_path.stat()
    except OSError:
        return track
    disk_mtime = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
    file_changed = disk_mtime != str(track.get("mtimeIso") or "")
    artist_missing = _is_unknown_artist(str(track.get("artist") or ""))
    title_missing = not str(track.get("title") or "").strip() or str(track.get("title") or "") == full_path.stem
    if not (file_changed or artist_missing or title_missing):
        return track
    probed, meta = inspect_audio_fast(full_path)
    if probed.get("kind") != "audio":
        return track
    updated = dict(track)
    updated["mtimeIso"] = disk_mtime
    updated["sizeBytes"] = stat.st_size
    if probed.get("durationSec"):
        updated["durationSec"] = int(probed["durationSec"])
    parsed_art, parsed_tit, parsed_tn = _parse_filename_artist_title(full_path.stem)
    disk_artist = str(meta.get("artist") or "").strip() or parsed_art
    disk_album_artist = str(meta.get("albumArtist") or "").strip() or disk_artist
    disk_title = str(meta.get("title") or "").strip() or parsed_tit
    disk_album = str(meta.get("album") or "").strip()
    disk_year = str(meta.get("year") or "").strip()[:4]
    disk_tn = str(meta.get("trackNumber") or "").strip() or parsed_tn
    disk_genre = str(meta.get("genre") or "").strip()
    if file_changed or artist_missing:
        if disk_artist:
            updated["artist"] = disk_artist
        if disk_album_artist:
            updated["albumArtist"] = disk_album_artist
    if file_changed or title_missing:
        if disk_title:
            updated["title"] = disk_title
    if disk_album and (file_changed or not str(updated.get("album") or "").strip()):
        updated["album"] = disk_album
    if disk_year and (file_changed or not str(updated.get("year") or "").strip()):
        updated["year"] = disk_year
    if disk_tn and (file_changed or not str(updated.get("trackNumber") or "").strip()):
        updated["trackNumber"] = disk_tn
    if disk_genre and (file_changed or not str(updated.get("genre") or "").strip()):
        updated["genre"] = disk_genre
    return updated


async def _run_rescan_review_job(
    track_ids: Optional[List[str]] = None,
    use_audio_id: bool = False,
    reread_tags: bool = True,
    req_cfg: Optional[Dict[str, Any]] = None,
    auto_apply: bool = False,
) -> None:
    """Scannt blitzschnell NUR die Tracks in _Review / ohne sicheren Treffer neu (ohne Voll-Scan).
    Mit auto_apply=True (nur bei bestaetigtem Backup!) werden neu erkannte Tracks direkt getaggt & einsortiert."""
    global queue_state
    _mark_queue_resumed()
    cfg = {**build_server_config(), **(req_cfg or {})}
    threshold = float(cfg.get("confidenceThreshold", CONFIDENCE_THRESHOLD))
    try:
        state = await asyncio.to_thread(load_persisted_state)
        if state is None:
            state = {
                "tracks": [],
                "companions": [],
                "leftovers": [],
                "mode1Completed": False,
                "mode2Completed": False,
                "mode3Completed": False,
            }

        tracks: List[Dict[str, Any]] = list(state.get("tracks") or [])
        explicit_set = set(track_ids) if track_ids else None

        # Wenn kein expliziter Subset angefordert wurde, pruefe _Review/ auch schnell auf neu hineingelegte Dateien
        if explicit_set is None:
            new_review_tracks = await asyncio.to_thread(_discover_untracked_review_files, tracks)
            if new_review_tracks:
                tracks.extend(new_review_tracks)
                state["tracks"] = tracks

        target_indices: List[int] = []
        for idx, t in enumerate(tracks):
            if not isinstance(t, dict):
                continue
            if explicit_set is not None:
                if t.get("id") in explicit_set:
                    target_indices.append(idx)
            elif _is_review_candidate_track(t, threshold):
                target_indices.append(idx)

        total_targets = len(target_indices)
        queue_state = QueueStatus(
            activeMode="rescan_review",
            status="running" if total_targets > 0 else "completed",
            processedCount=0,
            totalCount=total_targets,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="",
            checkpointIndex=0,
            errors=[],
        )

        if total_targets == 0:
            return

        print(
            f"[Lydra] Schneller Review-Rescan gestartet ({total_targets} Review-Tracks, {ANALYZE_CONCURRENCY} parallele Worker, Audio-ID={use_audio_id}, Auto-Apply={auto_apply}, Gesamte Bibliothek={len(tracks)} uebersprungen).",
            flush=True,
        )

        # Vor dem Album-First Pre-Resolver ggf. frische Tags von der Platte lesen
        if reread_tags:
            queue_state.currentTrackLabel = "Lese aktuelle Tags aus _Review/ …"
            for track_idx in target_indices:
                tracks[track_idx] = await asyncio.to_thread(_refresh_track_tags_from_disk, tracks[track_idx])

        album_bundles: Dict[int, Dict[str, Any]] = {}
        if not use_audio_id:
            queue_state.currentTrackLabel = "Album-First Turbo: Loese Review-Album-Ordner auf …"
            album_bundles = await _pre_resolve_album_folders(tracks, target_indices, force_refresh=True)

        eta_tracker = _EtaTracker(alpha=0.22)
        eta_tracker.mark_step_start()
        state_save_lock = asyncio.Lock()
        done_count = 0
        rescued_count = 0

        async def _process_review(_pos: int, track_idx: int) -> None:
            nonlocal done_count, rescued_count
            track = tracks[track_idx]
            queue_state.currentTrackLabel = (
                f"Review-Scan: {track.get('artist', '')} — {track.get('title', track.get('fileName', ''))}"
            )
            bundle = album_bundles.get(track_idx)
            updated_track, hit, err_msg = await (
                lookup_track_metadata(
                    track,
                    cfg,
                    force_refresh=True,
                    use_audio_id=use_audio_id,
                    album_bundle=bundle,
                )
                if bundle is not None
                else lookup_track_metadata(
                    track,
                    cfg,
                    force_refresh=True,
                    use_audio_id=use_audio_id,
                )
            )
            tracks[track_idx] = updated_track
            if (
                updated_track.get("matchedRelease")
                and float(updated_track.get("acoustidConfidence") or 0.0) >= threshold
            ):
                rescued_count += 1
            done_count += 1
            queue_state.processedCount = done_count
            queue_state.checkpointIndex = done_count
            queue_state.etaSeconds = eta_tracker.record_progress(done_count, total_targets)
            if hit:
                queue_state.cacheHitCount += 1
            if err_msg:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"rev-err-{track_idx}",
                        "stage": "Review-Scan",
                        "trackLabel": track.get("fileName", ""),
                        "message": err_msg,
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]

            if done_count % 8 == 0 or done_count == total_targets:
                async with state_save_lock:
                    state["tracks"] = tracks
                    state["mode1Completed"] = True
                    snapshot = {**state, "tracks": list(tracks)}
                    await asyncio.to_thread(save_persisted_state, snapshot)

        await _run_parallel_workers(target_indices, _process_review, concurrency=ANALYZE_CONCURRENCY)

        sibling_rescued = _apply_album_context_sibling_rescue_py(tracks, cfg, indices=target_indices)
        if sibling_rescued > 0:
            rescued_count += sibling_rescued
            print(
                f"[Lydra] Review-Scan Album-Kontext-Rettung: {sibling_rescued} Geschwister-Track(s) zusaetzlich gerettet.",
                flush=True,
            )

        auto_moved_count = 0
        if auto_apply:
            journal = await asyncio.to_thread(load_journal)
            if not journal.get("backupConfirmedAt"):
                print(
                    "[Lydra] Review-Auto-Apply uebersprungen: Backup noch nicht bestaetigt (Read-Only-Schutz aktiv).",
                    flush=True,
                )
            else:
                used_rel_lower: Set[str] = {
                    str(t.get("sourceRelativePath") or "").lower()
                    for t in tracks
                    if isinstance(t, dict) and t.get("sourceRelativePath")
                }
                by_review_dir: Dict[str, List[str]] = {}
                for idx in target_indices:
                    trk = tracks[idx]
                    sdir = str(trk.get("sourceDir") or "").strip().strip("/")
                    q = _classify_quality_py(str(trk.get("codec") or ""), int(trk.get("bitrateKbps") or 0), cfg)
                    if sdir and sdir.lower() not in _NON_ALBUM_ROOT_DIRS_LOWER:
                        by_review_dir.setdefault(sdir.lower(), []).append(q)

                dir_quality: Dict[str, Tuple[str, bool]] = {}
                for dkey, qs in by_review_dir.items():
                    has_ll = "lossless" in qs
                    has_lh = "lossy_high" in qs
                    has_lo = "lossy_low" in qs
                    is_mixed = has_ll and (has_lh or has_lo)
                    if is_mixed and cfg.get("mixedAlbumStrategy") == "manual_review":
                        dir_quality[dkey] = ("lossy_high", True)
                    elif has_lo:
                        dir_quality[dkey] = ("lossy_low", False)
                    elif has_lh:
                        dir_quality[dkey] = ("lossy_high", False)
                    else:
                        dir_quality[dkey] = ("lossless", False)

                tag_items: List[Dict[str, Any]] = []
                move_items: List[Dict[str, Any]] = []
                planned_meta_by_tid: Dict[str, Tuple[int, str, str]] = {}

                for idx in target_indices:
                    trk = tracks[idx]
                    src_rel = str(trk.get("sourceRelativePath") or "")
                    if not src_rel:
                        continue
                    try:
                        src_p = safe_resolve_under_music(src_rel)
                    except HTTPException:
                        continue
                    if not src_p.exists():
                        continue

                    _apply_verified_candidate_to_track(trk, cfg)
                    sdir_key = str(trk.get("sourceDir") or "").strip().strip("/").lower()
                    if sdir_key in dir_quality:
                        alb_q, mixed_review = dir_quality[sdir_key]
                    else:
                        alb_q = _classify_quality_py(str(trk.get("codec") or ""), int(trk.get("bitrateKbps") or 0), cfg)
                        mixed_review = False

                    cls, target_rel, reason = _plan_inbox_track_destination(
                        trk,
                        src_rel,
                        alb_q,
                        mixed_review,
                        tracks,
                        used_rel_lower,
                        cfg,
                    )
                    if (
                        cls in ("album_track", "dj_remix", "duplicate")
                        and target_rel != src_rel
                        and not target_rel.lower().startswith("_review/")
                    ):
                        tid = str(trk.get("id") or f"rev-{idx}")
                        if cls in ("album_track", "dj_remix"):
                            tag_items.append({**trk, "isDjRemix": cls == "dj_remix"})
                        move_items.append({"trackId": tid, "fromPath": src_rel, "toPath": target_rel})
                        planned_meta_by_tid[tid] = (idx, cls, reason)

                now_iso = datetime.now(timezone.utc).isoformat()
                tagged_ids: Set[str] = set()
                if tag_items:
                    queue_state.currentTrackLabel = f"Review-Auto-Apply: Tagge {len(tag_items)} gerettete Tracks …"
                    _tagged_cnt, _tag_skip, tagged_ids = await asyncio.to_thread(
                        _execute_tag_entries, tag_items, cfg, "rerun"
                    )
                if move_items:
                    queue_state.currentTrackLabel = f"Review-Auto-Apply: Sortiere {len(move_items)} Tracks aus _Review ein …"
                    auto_moved_count, _removed_dirs, actual_moves = await asyncio.to_thread(
                        _execute_move_entries, move_items, [], cfg, "rerun"
                    )
                    for tid, (idx, cls, reason) in planned_meta_by_tid.items():
                        trk = tracks[idx]
                        if tid in tagged_ids:
                            trk["taggedAt"] = now_iso
                        if tid in actual_moves:
                            new_rel = actual_moves[tid]
                            trk["sourceRelativePath"] = new_rel
                            trk["movedToPath"] = new_rel
                            trk["fileName"] = Path(new_rel).name
                            new_parent = Path(new_rel).parent.as_posix()
                            trk["sourceDir"] = "" if new_parent == "." else new_parent
                            trk["status"] = "moved"
                            trk["pendingReRunTagAndMove"] = False
                            if cls == "album_track":
                                trk["detachReason"] = None
                            elif cls == "dj_remix":
                                trk["detachReason"] = reason
                    print(
                        f"[Lydra] Review-Auto-Apply abgeschlossen: {len(tagged_ids)} getaggt, {auto_moved_count} aus _Review einsortiert.",
                        flush=True,
                    )

        state["tracks"] = tracks
        state["mode1Completed"] = True
        snapshot = {**state, "tracks": list(tracks)}
        await asyncio.to_thread(save_persisted_state, snapshot)
        queue_state.status = "completed"
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Schneller Review-Rescan abgeschlossen: {rescued_count}/{total_targets} Review-Tracks neu erkannt (direkt einsortiert: {auto_moved_count}).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Review-Scan-Fehler: {exc}"
        print(f"[Lydra] Fehler beim Review-Rescan: {exc}", flush=True)


@app.post("/api/mode/rescan-review")
async def api_mode_rescan_review(req: ModeRescanReviewRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="rescan_review",
        status="running",
        currentTrackLabel=(
            "Starte Review-Scan & Direkt-Einsortierung …"
            if req.autoApply
            else "Starte schnellen Review-Scan …"
        ),
    )
    active_task = asyncio.create_task(
        _run_rescan_review_job(
            track_ids=req.trackIds,
            use_audio_id=req.useAudioId,
            reread_tags=req.rereadTagsFromDisk,
            req_cfg=req.config,
            auto_apply=req.autoApply,
        )
    )
    return {
        "started": True,
        "mode": "rescan_review",
        "autoApply": req.autoApply,
        "queue": asdict(queue_state),
    }


@app.post("/api/tracks/batch-assign")
async def api_batch_assign_tracks(req: BatchAssignTracksRequest) -> Dict[str, Any]:
    allowed = {"album_track", "dj_remix", "duplicate", "none"}
    if req.manualAssignment not in allowed:
        raise HTTPException(
            status_code=400,
            detail=f"Ungueltige Zuordnung: {req.manualAssignment}",
        )
    if not req.trackIds:
        return {"updatedCount": 0, "manualAssignment": req.manualAssignment}
    state = await asyncio.to_thread(load_persisted_state)
    if not state or not isinstance(state.get("tracks"), list):
        return {"updatedCount": 0, "manualAssignment": req.manualAssignment}
    id_set = set(req.trackIds)
    updated_count = 0
    for t in state["tracks"]:
        if isinstance(t, dict) and t.get("id") in id_set:
            t["manualAssignment"] = req.manualAssignment
            t["pendingReRunTagAndMove"] = req.manualAssignment != "none"
            updated_count += 1
    if updated_count > 0:
        await asyncio.to_thread(save_persisted_state, state)
    return {
        "updatedCount": updated_count,
        "manualAssignment": req.manualAssignment,
    }


@app.post("/api/albums/lookup-catalog")
async def api_albums_lookup_catalog(req: AlbumCatalogLookupRequest) -> Dict[str, Any]:
    """Sucht ein offizielles Album inkl. voller Trackliste & Cover via Apple Music / iTunes (+ Deezer-Fallback)."""
    artist = str(req.artist or "").strip()
    album = str(req.album or "").strip()
    if not album:
        raise HTTPException(status_code=400, detail="Bitte einen Albumnamen angeben.")
    bundle = await _resolve_album_release_cached(
        artist or "Various Artists",
        album,
        expected_track_count=max(0, int(req.expectedTrackCount or 0)),
        force_refresh=False,
    )
    if not bundle or not isinstance(bundle.get("release"), dict):
        return {"found": False, "bundle": None}
    return {"found": True, "bundle": bundle}


async def _run_albums_deep_scan_job() -> None:
    """Hintergrund-Deep-Scan fuer alle Alben mit Live-Fortschritt & ETA."""
    global queue_state
    _mark_queue_resumed()
    try:
        state = await asyncio.to_thread(load_persisted_state)
        if not state or not isinstance(state.get("tracks"), list):
            queue_state = QueueStatus(activeMode="rescan_review", status="completed")
            return

        tracks: List[Dict[str, Any]] = state["tracks"]
        album_groups: Dict[Tuple[str, str], List[int]] = {}
        sample_meta: Dict[Tuple[str, str], Tuple[str, str]] = {}

        for idx, t in enumerate(tracks):
            if not isinstance(t, dict):
                continue
            rel = t.get("matchedRelease") if isinstance(t.get("matchedRelease"), dict) else None
            raw_alb = str((rel.get("title") if rel else None) or t.get("album") or "").strip()
            raw_art = str(
                (rel.get("albumArtist") if rel else None)
                or t.get("albumArtist")
                or t.get("artist")
                or ""
            ).strip()
            if not raw_alb or _is_unknown_artist(raw_art):
                continue
            clean_alb = _clean_query_title(raw_alb) or raw_alb
            key = (_norm_cmp(raw_art), _norm_cmp(clean_alb))
            if not key[0] or not key[1]:
                continue
            album_groups.setdefault(key, []).append(idx)
            if key not in sample_meta:
                sample_meta[key] = (raw_art, raw_alb)

        jobs: List[Tuple[Tuple[str, str], str, str, List[int]]] = []
        for key, idxs in album_groups.items():
            if len(idxs) < 2:
                continue
            has_full_tl = any(
                isinstance(tracks[i].get("matchedRelease"), dict)
                and len(tracks[i]["matchedRelease"].get("tracklist") or []) >= 2
                for i in idxs
            )
            if not has_full_tl:
                art, alb = sample_meta[key]
                jobs.append((key, art, alb, idxs))

        total_jobs = len(jobs)
        queue_state = QueueStatus(
            activeMode="rescan_review",
            status="running" if total_jobs > 0 else "completed",
            processedCount=0,
            totalCount=total_jobs,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel=f"Album-Deep-Scan: {total_jobs} Alben …" if total_jobs > 0 else "",
            checkpointIndex=0,
            errors=[],
        )
        if total_jobs == 0:
            return

        print(f"[Lydra] Album-Deep-Scan gestartet ({total_jobs} Alben, {ANALYZE_CONCURRENCY} parallele Worker).", flush=True)
        eta_tracker = _EtaTracker(alpha=0.25)
        eta_tracker.mark_step_start()
        state_save_lock = asyncio.Lock()
        done_count = 0
        resolved_albums = 0
        updated_tracks = 0

        async def _scan_one(_pos: int, job: Tuple[Tuple[str, str], str, str, List[int]]) -> None:
            nonlocal done_count, resolved_albums, updated_tracks
            _key, art, alb, idxs = job
            queue_state.currentTrackLabel = f"Deep-Scan: {art} — {alb}"
            bundle = await _resolve_album_release_cached(
                art, alb, expected_track_count=len(idxs), force_refresh=True
            )
            if bundle and isinstance(bundle.get("release"), dict):
                resolved_albums += 1
                rel = bundle["release"]
                cov_url = str(bundle.get("coverUrl") or "").strip()
                cov_src = str(bundle.get("coverSource") or "Apple Music / iTunes")
                for ti in idxs:
                    trk = tracks[ti]
                    orig_blob = " ".join(
                        str(x or "")
                        for x in (
                            trk.get("artist"),
                            trk.get("title"),
                            trk.get("album"),
                            trk.get("fileName"),
                        )
                    )
                    if _detect_speed_reverb_variants(orig_blob):
                        continue
                    m = _match_track_against_album_bundle(trk, bundle, orig_blob)
                    trk["matchedRelease"] = dict(rel)
                    if rel.get("year") and not trk.get("year"):
                        trk["year"] = str(rel["year"])[:4]
                    if cov_url and not (isinstance(trk.get("cover"), dict) and trk["cover"].get("imageUrl")):
                        trk["cover"] = {
                            **(trk.get("cover") or {}),
                            "status": "fetched",
                            "source": cov_src,
                            "resolution": "<= 1200 px",
                            "imageUrl": cov_url,
                        }
                    if m is not None:
                        sc, item = m
                        trk["acoustidConfidence"] = max(float(trk.get("acoustidConfidence") or 0.0), sc)
                        if item.get("position"):
                            pos = int(item["position"])
                            trk["trackNumber"] = str(pos).zfill(2)
                            trk["matchedReleaseTrackPos"] = pos
                    updated_tracks += 1

            done_count += 1
            queue_state.processedCount = done_count
            queue_state.checkpointIndex = done_count
            queue_state.etaSeconds = eta_tracker.record_progress(done_count, total_jobs)
            if done_count % 5 == 0 or done_count == total_jobs:
                async with state_save_lock:
                    state["tracks"] = tracks
                    await asyncio.to_thread(save_persisted_state, {**state, "tracks": list(tracks)})

        await _run_parallel_workers(jobs, _scan_one, concurrency=ANALYZE_CONCURRENCY)

        if updated_tracks > 0:
            state["tracks"] = tracks
            await asyncio.to_thread(save_persisted_state, state)
        queue_state.status = "completed"
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Album-Deep-Scan abgeschlossen: {resolved_albums}/{total_jobs} Alben aufgeloest ({updated_tracks} Tracks aktualisiert).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Deep-Scan-Fehler: {exc}"
        print(f"[Lydra] Fehler beim Album-Deep-Scan: {exc}", flush=True)


@app.post("/api/albums/deep-scan")
async def api_albums_deep_scan() -> Dict[str, Any]:
    """Startet den Album-Deep-Scan im Hintergrund mit Live-Fortschritt und ETA."""
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="rescan_review",
        status="running",
        currentTrackLabel="Starte Album-Deep-Scan …",
    )
    active_task = asyncio.create_task(_run_albums_deep_scan_job())
    return {
        "started": True,
        "mode": "deep_scan",
        "queue": asdict(queue_state),
    }


@app.post("/api/albums/bundle")
async def api_albums_bundle(req: AlbumBundleRequest) -> Dict[str, Any]:
    """Buendelt ausgewaehlte Tracks in ein einheitliches Album (mit striktem Backup-Gate & Rollback-Journal)."""
    if _is_job_running():
        raise HTTPException(
            status_code=409,
            detail="Eine Hintergrund-Aufgabe laeuft gerade. Bitte kurz warten, bis sie abgeschlossen ist.",
        )
    return await _apply_album_bundle_core(req)


async def _run_albums_bundle_batch_job(
    bundles: List[AlbumBundleRequest],
    req_cfg: Optional[Dict[str, Any]] = None,
) -> None:
    """Buendelt 1 oder viele Alben im Hintergrund auf dem Server (laeuft weiter auch wenn der Browser geschlossen wird)."""
    global queue_state
    _mark_queue_resumed()
    total_bundles = len(bundles)
    queue_state = QueueStatus(
        activeMode="move",
        status="running" if total_bundles > 0 else "completed",
        processedCount=0,
        totalCount=total_bundles,
        errorCount=0,
        cacheHitCount=0,
        etaSeconds=0,
        currentTrackLabel=f"Buendle {total_bundles} Alben im Hintergrund …" if total_bundles > 0 else "",
        checkpointIndex=0,
        errors=[],
    )
    if total_bundles == 0:
        return

    print(f"[Lydra] Hintergrund-Album-Buendelung gestartet ({total_bundles} Alben).", flush=True)
    eta_tracker = _EtaTracker(alpha=0.25)
    eta_tracker.mark_step_start()
    total_moved = 0
    total_tagged = 0
    try:
        for idx, b_req in enumerate(bundles):
            await pause_event.wait()
            queue_state.currentTrackLabel = f"Buendle: {b_req.albumArtist} — {b_req.albumTitle}"
            merged_req = b_req.model_copy(
                update={"config": {**(req_cfg or {}), **(b_req.config or {})}}
            )
            try:
                res = await _apply_album_bundle_core(merged_req)
                total_tagged += int(res.get("taggedCount") or 0)
                total_moved += int(res.get("movedCount") or 0)
            except Exception as item_exc:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"bnd-err-{idx}",
                        "stage": "Album-Bundler",
                        "trackLabel": f"{b_req.albumArtist} — {b_req.albumTitle}",
                        "message": str(item_exc),
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]

            done = idx + 1
            queue_state.processedCount = done
            queue_state.checkpointIndex = done
            queue_state.etaSeconds = eta_tracker.record_progress(done, total_bundles)

        queue_state.status = "completed"
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Hintergrund-Album-Buendelung abgeschlossen ({total_bundles} Alben, getaggt={total_tagged}, verschoben={total_moved}).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Album-Buendelung-Fehler: {exc}"
        print(f"[Lydra] Fehler bei Hintergrund-Album-Buendelung: {exc}", flush=True)


@app.post("/api/albums/bundle-batch")
async def api_albums_bundle_batch(req: AlbumBundleBatchRequest) -> Dict[str, Any]:
    """Startet die Album-Buendelung im Hintergrund (laeuft weiter auch wenn die Seite geschlossen wird)."""
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    if not req.bundles:
        return {"started": False, "reason": "Keine Alben zum Buendeln uebergeben."}

    pause_event.set()
    queue_state = QueueStatus(
        activeMode="move",
        status="running",
        totalCount=len(req.bundles),
        currentTrackLabel=f"Starte Hintergrund-Buendelung ({len(req.bundles)} Alben) …",
    )
    active_task = asyncio.create_task(
        _run_albums_bundle_batch_job(req.bundles, req.config)
    )
    return {
        "started": True,
        "mode": "bundle_batch",
        "totalBundles": len(req.bundles),
        "queue": asdict(queue_state),
    }


async def _apply_album_bundle_core(req: AlbumBundleRequest) -> Dict[str, Any]:
    """Kernlogik zum Buendeln eines Albums (mit Backup-Gate & Rollback-Journal)."""

    clean_album = str(req.albumTitle or "").strip()
    clean_artist = "Various Artists" if req.isCompilation else str(req.albumArtist or "").strip()
    clean_year = str(req.year or "").strip()[:4]
    if clean_year and not clean_year.isdigit():
        clean_year = ""

    if not req.trackIds:
        raise HTTPException(status_code=400, detail="Keine Tracks zum Buendeln ausgewaehlt.")
    if not clean_album:
        raise HTTPException(status_code=400, detail="Bitte einen Albumnamen angeben.")
    if not clean_artist:
        raise HTTPException(status_code=400, detail="Bitte einen Album-Kuenstler angeben.")

    state = await asyncio.to_thread(load_persisted_state)
    if not state or not isinstance(state.get("tracks"), list):
        raise HTTPException(status_code=404, detail="Kein gespeicherter Bibliotheksstand vorhanden.")

    cfg = {**build_server_config(), **(req.config or {})}
    tracks: List[Dict[str, Any]] = state["tracks"]
    id_set = set(req.trackIds)
    matched_indices: List[int] = [
        idx for idx, t in enumerate(tracks) if isinstance(t, dict) and t.get("id") in id_set
    ]
    if not matched_indices:
        raise HTTPException(status_code=404, detail="Keine der ausgewaehlten Track-IDs gefunden.")

    # Trackliste fuer das gemeinsame Release zusammenstellen
    if isinstance(req.officialTracklist, list) and len(req.officialTracklist) > 0:
        release_tracklist = [
            {
                "position": int(item.get("position") or (i + 1)),
                "title": str(item.get("title") or "").strip(),
                "durationSec": int(item.get("durationSec") or 0),
            }
            for i, item in enumerate(req.officialTracklist)
            if isinstance(item, dict) and str(item.get("title") or "").strip()
        ]
    else:
        release_tracklist = []
        for pos_idx, ti in enumerate(matched_indices, start=1):
            trk = tracks[ti]
            raw_tn = (req.trackNumbersByTrackId or {}).get(str(trk.get("id") or "")) or trk.get("trackNumber") or ""
            pos = int(str(raw_tn).strip()) if str(raw_tn).strip().isdigit() else pos_idx
            release_tracklist.append(
                {
                    "position": pos,
                    "title": str(trk.get("title") or Path(str(trk.get("fileName") or "Track")).stem),
                    "durationSec": int(trk.get("durationSec") or 0),
                }
            )
        release_tracklist.sort(key=lambda item: item["position"])

    release_track_count = max(
        int(req.officialTrackCount or 0),
        len(release_tracklist),
        len(matched_indices),
    )
    release_id = f"bundle-{hashlib.sha1(f'{clean_artist.lower()}|{clean_album.lower()}|{clean_year}'.encode('utf-8')).hexdigest()[:12]}"
    bundle_release = {
        "releaseId": release_id,
        "title": clean_album,
        "albumArtist": clean_artist,
        "year": clean_year,
        "country": "XW",
        "format": "Digital Media (Album-Bundler)",
        "trackCount": release_track_count,
        "isCompilation": bool(req.isCompilation),
        "isRemixAlbum": "remix" in clean_album.lower(),
        "matchScore": 0.96,
        "tracklist": release_tracklist,
    }

    # Bestes vorhandenes Cover aus Request oder einem der Tracks waehlen
    chosen_cover_url = str(req.coverUrl or "").strip()
    if not chosen_cover_url:
        for ti in matched_indices:
            cov = tracks[ti].get("cover")
            if isinstance(cov, dict) and str(cov.get("imageUrl") or "").strip():
                chosen_cover_url = str(cov["imageUrl"]).strip()
                break

    # Einheitliche Album-Qualitaet ueber alle gebuendelten Tracks bestimmen
    qualities = [
        _classify_quality_py(str(tracks[ti].get("codec") or ""), int(tracks[ti].get("bitrateKbps") or 0), cfg)
        for ti in matched_indices
    ]
    if "lossy_low" in qualities:
        album_quality = "lossy_low"
    elif "lossy_high" in qualities:
        album_quality = "lossy_high"
    else:
        album_quality = "lossless"

    # Metadaten in state["tracks"] vereinheitlichen
    tn_map = req.trackNumbersByTrackId or {}
    for seq_idx, ti in enumerate(matched_indices, start=1):
        trk = tracks[ti]
        tid = str(trk.get("id") or "")
        trk["album"] = clean_album
        trk["albumArtist"] = clean_artist
        if not req.isCompilation and _is_unknown_artist(str(trk.get("artist") or "")):
            trk["artist"] = clean_artist
        if clean_year:
            trk["year"] = clean_year
        trk["compilationFlag"] = bool(req.isCompilation)
        trk["manualAssignment"] = "album_track"
        trk["matchedRelease"] = dict(bundle_release)
        trk["acoustidConfidence"] = max(float(trk.get("acoustidConfidence") or 0.0), 0.96)
        trk["lookupError"] = None
        trk["detachReason"] = None

        explicit_tn = str(tn_map.get(tid) or "").strip()
        if explicit_tn.isdigit() and int(explicit_tn) > 0:
            trk["trackNumber"] = explicit_tn.zfill(2)
            trk["matchedReleaseTrackPos"] = int(explicit_tn)
        elif not str(trk.get("trackNumber") or "").strip().isdigit():
            # Versuche Tracknummer aus der offiziellen Trackliste abzuleiten
            norm_t = _norm_cmp(str(trk.get("title") or ""))
            matched_pos = 0
            for item in release_tracklist:
                if _norm_cmp(str(item.get("title") or "")) == norm_t:
                    matched_pos = int(item.get("position") or 0)
                    break
            final_pos = matched_pos if matched_pos > 0 else seq_idx
            trk["trackNumber"] = str(final_pos).zfill(2)
            trk["matchedReleaseTrackPos"] = final_pos

        if chosen_cover_url:
            cur_cov = dict(trk.get("cover") or {})
            if not cur_cov.get("imageUrl") or bool(req.coverUrl):
                cur_cov["status"] = "fetched"
                cur_cov["source"] = cur_cov.get("source") or "Album-Bundler"
                cur_cov["resolution"] = cur_cov.get("resolution") or "<= 1200 px"
                cur_cov["imageUrl"] = chosen_cover_url
                trk["cover"] = cur_cov

        trk["pendingReRunTagAndMove"] = True

    journal = await asyncio.to_thread(load_journal)
    backup_confirmed = bool(journal.get("backupConfirmedAt"))

    if not req.applyNow or not backup_confirmed:
        await asyncio.to_thread(save_persisted_state, state)
        return {
            "updatedCount": len(matched_indices),
            "taggedCount": 0,
            "movedCount": 0,
            "appliedOnDisk": False,
            "backupRequired": bool(req.applyNow and not backup_confirmed),
            "targetAlbumFolder": f"{clean_year} - {clean_album}" if clean_year else clean_album,
            "release": bundle_release,
        }

    # Backup ist bestaetigt -> jetzt direkt taggen & atomar in einen gemeinsamen Album-Ordner verschieben!
    root_dir = (
        "Lossless"
        if album_quality == "lossless"
        else ("Lossy/Low-Quality" if album_quality == "lossy_low" else "Lossy")
    )
    artist_folder = "Various Artists" if req.isCompilation else _sanitize_path_segment_py(clean_artist)
    safe_album = _sanitize_path_segment_py(clean_album)
    album_folder = f"{clean_year} - {safe_album}" if clean_year and len(clean_year) == 4 else safe_album

    used_rel_lower: Set[str] = {
        str(t.get("sourceRelativePath") or "").lower()
        for idx, t in enumerate(tracks)
        if idx not in set(matched_indices) and isinstance(t, dict) and t.get("sourceRelativePath")
    }

    tag_items: List[Dict[str, Any]] = []
    move_items: List[Dict[str, Any]] = []
    idx_by_tid: Dict[str, int] = {}

    for ti in matched_indices:
        trk = tracks[ti]
        src_rel = str(trk.get("sourceRelativePath") or "")
        if not src_rel:
            continue
        try:
            src_p = safe_resolve_under_music(src_rel)
        except HTTPException:
            continue
        if not src_p.exists():
            continue

        ext = str(trk.get("extension") or src_p.suffix or ".mp3").lower()
        safe_title = _sanitize_path_segment_py(str(trk.get("title") or src_p.stem))
        raw_tn = str(trk.get("trackNumber") or "").strip()
        tn_prefix = f"{raw_tn.zfill(2)} - " if raw_tn.isdigit() else ""
        if req.isCompilation:
            safe_trk_artist = _sanitize_path_segment_py(str(trk.get("artist") or "Unbekannt"))
            file_part = f"{tn_prefix}{safe_trk_artist} - {safe_title}{ext}"
        else:
            file_part = f"{tn_prefix}{safe_title}{ext}"
        raw_target = f"{root_dir}/{artist_folder}/{album_folder}/{file_part}"
        if raw_target.lower() == src_rel.lower():
            target_rel = src_rel
            used_rel_lower.add(target_rel.lower())
        else:
            target_rel = _ensure_unique_target_rel(raw_target, used_rel_lower)

        tid = str(trk.get("id") or f"bnd-{ti}")
        idx_by_tid[tid] = ti
        tag_items.append({**trk, "isDjRemix": False})
        if target_rel != src_rel:
            move_items.append({"trackId": tid, "fromPath": src_rel, "toPath": target_rel})

    now_iso = datetime.now(timezone.utc).isoformat()
    tagged_count = 0
    tagged_ids: Set[str] = set()
    if tag_items:
        tagged_count, _tag_skip, tagged_ids = await asyncio.to_thread(
            _execute_tag_entries, tag_items, cfg, "rerun"
        )

    moved_count = 0
    actual_moves: Dict[str, str] = {}
    if move_items:
        moved_count, _removed_dirs, actual_moves = await asyncio.to_thread(
            _execute_move_entries, move_items, [], cfg, "rerun"
        )

    for tid, ti in idx_by_tid.items():
        trk = tracks[ti]
        if tid in tagged_ids:
            trk["taggedAt"] = now_iso
        if tid in actual_moves:
            new_rel = actual_moves[tid]
            trk["sourceRelativePath"] = new_rel
            trk["movedToPath"] = new_rel
            trk["fileName"] = Path(new_rel).name
            new_parent = Path(new_rel).parent.as_posix()
            trk["sourceDir"] = "" if new_parent == "." else new_parent
            trk["status"] = "moved"
        elif tid in tagged_ids:
            trk["status"] = "tagged"
        trk["pendingReRunTagAndMove"] = False

    state["tracks"] = tracks
    state["mode1Completed"] = True
    await asyncio.to_thread(save_persisted_state, state)
    print(
        f"[Lydra] Album gebuendelt: '{clean_artist} — {clean_album}' ({len(matched_indices)} Tracks, getaggt={tagged_count}, verschoben={moved_count}).",
        flush=True,
    )
    return {
        "updatedCount": len(matched_indices),
        "taggedCount": tagged_count,
        "movedCount": moved_count,
        "appliedOnDisk": True,
        "backupRequired": False,
        "targetAlbumFolder": f"{root_dir}/{artist_folder}/{album_folder}",
        "release": bundle_release,
    }


def _merge_persisted_lyrics(
    incoming_tracks: List[Dict[str, Any]], persisted_tracks: List[Dict[str, Any]]
) -> List[Dict[str, Any]]:
    by_id = {t.get("id"): t for t in persisted_tracks if isinstance(t, dict) and t.get("id")}
    merged: List[Dict[str, Any]] = []
    for item in incoming_tracks:
        if not isinstance(item, dict):
            continue
        persisted = by_id.get(item.get("id"))
        lyr = item.get("lyrics") if isinstance(item.get("lyrics"), dict) else {}
        if (
            persisted
            and isinstance(persisted.get("lyrics"), dict)
            and not lyr.get("syncedLrc")
            and not lyr.get("plainText")
            and lyr.get("status") != "instrumental"
        ):
            item = {**item, "lyrics": persisted["lyrics"]}
        merged.append(item)
    return merged


async def _run_tag_job(
    target_tracks: List[Dict[str, Any]],
    cfg: Dict[str, Any],
) -> None:
    global queue_state
    try:
        total = len(target_tracks)
        queue_state = QueueStatus(
            activeMode="tag",
            status="running" if total > 0 else "completed",
            processedCount=0,
            totalCount=total,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="Schreibe Write-Ahead-Journal (rollback.json) …",
            checkpointIndex=0,
            errors=[],
        )
        print(f"[Lydra] Modus 2 (Taggen) gestartet fuer {total} Tracks.", flush=True)
        eta_tracker = _EtaTracker(alpha=0.18)
        eta_tracker.mark_step_start()

        def _on_tag_progress(done: int, tot: int, label: str, ok: bool) -> None:
            queue_state.processedCount = done
            queue_state.totalCount = tot
            queue_state.checkpointIndex = done
            queue_state.currentTrackLabel = label
            queue_state.etaSeconds = eta_tracker.record_progress(done, tot)
            if not ok:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"tag-err-{done}",
                        "stage": "Mutagen",
                        "trackLabel": label,
                        "message": "Datei konnte nicht getaggt werden (uebersprungen).",
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]
            if done % 50 == 0 or done == tot:
                print(f"[Lydra] Modus 2 (Taggen): {done}/{tot} Tracks.", flush=True)

        tagged, skipped, succeeded_ids = await asyncio.to_thread(
            _execute_tag_entries, target_tracks, cfg, "tag", _on_tag_progress
        )

        state = await asyncio.to_thread(ensure_state_loaded, False)
        persisted_tracks = state.get("tracks") or []
        now_iso = datetime.now(timezone.utc).isoformat()
        incoming_by_id = {
            str(item.get("id") or ""): item
            for item in target_tracks
            if isinstance(item, dict) and item.get("id")
        }
        for t in persisted_tracks:
            tid = str(t.get("id") or "")
            if tid in succeeded_ids:
                inc = incoming_by_id.get(tid)
                if inc:
                    for fld in (
                        "artist",
                        "albumArtist",
                        "title",
                        "album",
                        "year",
                        "trackNumber",
                        "genre",
                        "isrc",
                        "compilationFlag",
                        "lyrics",
                        "cover",
                        "manualAssignment",
                        "manualReleaseId",
                    ):
                        if inc.get(fld) is not None:
                            t[fld] = inc[fld]
                t["status"] = "tagged"
                t["taggedAt"] = now_iso
        state["mode1Completed"] = True
        state["mode2Completed"] = True
        snapshot = {**state, "tracks": list(persisted_tracks)}
        await asyncio.to_thread(save_persisted_state, snapshot)
        await asyncio.to_thread(clear_checkpoint, "analyze")

        queue_state.status = "completed"
        queue_state.processedCount = total
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Modus 2 abgeschlossen (getaggt: {tagged}, uebersprungen: {skipped}).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Tagging-Fehler: {exc}"
        print(f"[Lydra] Fehler in Modus 2: {exc}", flush=True)


@app.post("/api/mode/tag")
async def api_mode_tag(req: ModeTagRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    journal = load_journal()
    if not journal.get("backupConfirmedAt"):
        raise HTTPException(
            status_code=400,
            detail="Backup-Bestaetigung erforderlich, bevor Modus 2 Dateien beschreibt.",
        )

    cfg = {**build_server_config(), **(req.config or {})}
    state = await asyncio.to_thread(ensure_state_loaded, False)
    persisted_tracks = state.get("tracks") or []
    target_tracks = (
        _merge_persisted_lyrics(req.tracks, persisted_tracks)
        if req.tracks is not None
        else persisted_tracks
    )
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="tag",
        status="running",
        totalCount=len(target_tracks),
        currentTrackLabel="Starte Modus 2 (Taggen) …",
    )
    active_task = asyncio.create_task(_run_tag_job(target_tracks, cfg))
    return {"started": True, "mode": "tag", "total": len(target_tracks), "queue": asdict(queue_state)}


async def _run_move_job(
    moves: List[Dict[str, Any]],
    companion_moves: List[Dict[str, Any]],
    cfg: Dict[str, Any],
    resume: bool = False,
) -> None:
    global queue_state
    try:
        total = len(moves) + (len(companion_moves) if cfg.get("moveCompanionFiles", True) else 0)
        queue_state = QueueStatus(
            activeMode="move",
            status="running" if total > 0 else "completed",
            processedCount=0,
            totalCount=total,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="Schreibe Write-Ahead-Journal (rollback.json) …",
            checkpointIndex=0,
            errors=[],
        )
        print(f"[Lydra] Modus 3 (Atomares Verschieben) gestartet fuer {total} Dateien.", flush=True)
        eta_tracker = _EtaTracker(alpha=0.15)
        eta_tracker.mark_step_start()

        def _on_move_progress(done: int, tot: int, label: str, ok: bool) -> None:
            queue_state.processedCount = done
            queue_state.totalCount = tot
            queue_state.checkpointIndex = done
            queue_state.currentTrackLabel = label
            queue_state.etaSeconds = eta_tracker.record_progress(done, tot)
            if not ok:
                queue_state.errorCount += 1
                queue_state.errors.append(
                    {
                        "id": f"move-err-{done}",
                        "stage": "Verschieben",
                        "trackLabel": label,
                        "message": "Datei nicht gefunden oder konnte nicht verschoben werden.",
                        "recovered": True,
                    }
                )
                if len(queue_state.errors) > 25:
                    queue_state.errors = queue_state.errors[-25:]
            if done % 100 == 0 or done == tot:
                print(f"[Lydra] Modus 3 (Verschieben): {done}/{tot} Dateien.", flush=True)

        moved, removed_dirs, actual_track_moves = await asyncio.to_thread(
            _execute_move_entries, moves, companion_moves, cfg, "move", _on_move_progress, resume
        )

        # Pfade direkt im gespeicherten Zustand aktualisieren (kein 2-Minuten-ffprobe-Rescan noetig)
        state = await asyncio.to_thread(ensure_state_loaded, False)
        persisted_tracks = state.get("tracks") or []
        for t in persisted_tracks:
            tid = str(t.get("id") or "")
            new_rel = actual_track_moves.get(tid)
            if new_rel:
                t["sourceRelativePath"] = new_rel
                t["movedToPath"] = new_rel
                t["fileName"] = Path(new_rel).name
                parent_str = Path(new_rel).parent.as_posix()
                t["sourceDir"] = "" if parent_str == "." else parent_str
                t["status"] = "moved"
        state["mode1Completed"] = True
        state["mode2Completed"] = True
        state["mode3Completed"] = True
        snapshot = {**state, "tracks": list(persisted_tracks)}
        await asyncio.to_thread(save_persisted_state, snapshot)

        queue_state.status = "completed"
        queue_state.processedCount = total
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Modus 3 abgeschlossen (verschoben: {moved}, leere Ordner entfernt: {len(removed_dirs)}).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Verschiebe-Fehler: {exc}"
        print(f"[Lydra] Fehler in Modus 3: {exc}", flush=True)


@app.post("/api/mode/move")
async def api_mode_move(req: ModeMoveRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    journal = load_journal()
    if not journal.get("backupConfirmedAt"):
        raise HTTPException(
            status_code=400,
            detail="Backup-Bestaetigung erforderlich, bevor Modus 3 Dateien verschiebt.",
        )
    cfg = {**build_server_config(), **(req.config or {})}
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="move",
        status="running",
        totalCount=len(req.moves),
        currentTrackLabel="Starte Modus 3 (Verschieben) …",
    )
    active_task = asyncio.create_task(
        _run_move_job(req.moves, req.companionMoves, cfg, resume=req.resume)
    )
    return {"started": True, "mode": "move", "total": len(req.moves), "queue": asdict(queue_state)}


async def _run_rerun_job(
    merged_tracks: List[Dict[str, Any]],
    moves: List[Dict[str, Any]],
    cfg: Dict[str, Any],
) -> None:
    global queue_state
    try:
        total = len(merged_tracks) + len(moves)
        queue_state = QueueStatus(
            activeMode="rerun",
            status="running" if total > 0 else "completed",
            processedCount=0,
            totalCount=total,
            errorCount=0,
            cacheHitCount=0,
            etaSeconds=0,
            currentTrackLabel="Schreibe neue Tags (Re-Run Modus 2 + 3) …",
            checkpointIndex=0,
            errors=[],
        )
        eta_tracker = _EtaTracker(alpha=0.2)
        eta_tracker.mark_step_start()

        def _on_tag_p(done: int, _tot: int, label: str, ok: bool) -> None:
            queue_state.processedCount = done
            queue_state.currentTrackLabel = f"Tagge: {label}"
            queue_state.etaSeconds = eta_tracker.record_progress(done, total)
            if not ok:
                queue_state.errorCount += 1

        tagged, skipped, succeeded_ids = await asyncio.to_thread(
            _execute_tag_entries, merged_tracks, cfg, "rerun", _on_tag_p
        )

        move_eta = _EtaTracker(alpha=0.2)
        move_eta.mark_step_start()

        def _on_move_p(done: int, _tot: int, label: str, ok: bool) -> None:
            queue_state.processedCount = len(merged_tracks) + done
            queue_state.currentTrackLabel = f"Verschiebe: {label}"
            queue_state.etaSeconds = move_eta.record_progress(done, len(moves))
            if not ok:
                queue_state.errorCount += 1

        moved, removed_dirs, actual_track_moves = await asyncio.to_thread(
            _execute_move_entries, moves, [], cfg, "rerun", _on_move_p
        )

        state = await asyncio.to_thread(ensure_state_loaded, False)
        incoming_by_id = {
            str(item.get("id") or ""): item
            for item in merged_tracks
            if isinstance(item, dict) and item.get("id")
        }
        now_iso = datetime.now(timezone.utc).isoformat()
        for t in state.get("tracks") or []:
            tid = str(t.get("id") or "")
            inc = incoming_by_id.get(tid)
            if inc and tid in succeeded_ids:
                for fld in (
                    "artist",
                    "albumArtist",
                    "title",
                    "album",
                    "year",
                    "trackNumber",
                    "genre",
                    "isrc",
                    "compilationFlag",
                    "lyrics",
                    "cover",
                    "manualAssignment",
                    "manualReleaseId",
                ):
                    if inc.get(fld) is not None:
                        t[fld] = inc[fld]
                t["taggedAt"] = now_iso
                t["pendingReRunTagAndMove"] = False
                if t.get("status") != "moved":
                    t["status"] = "tagged"
            if tid in actual_track_moves:
                new_rel = actual_track_moves[tid]
                t["sourceRelativePath"] = new_rel
                t["movedToPath"] = new_rel
                t["fileName"] = Path(new_rel).name
                parent_str = Path(new_rel).parent.as_posix()
                t["sourceDir"] = "" if parent_str == "." else parent_str
                t["status"] = "moved"
                t["pendingReRunTagAndMove"] = False
        state["mode1Completed"] = True
        state["mode2Completed"] = True
        state["mode3Completed"] = True
        await asyncio.to_thread(save_persisted_state, state)

        queue_state.status = "completed"
        queue_state.processedCount = total
        queue_state.etaSeconds = 0
        queue_state.currentTrackLabel = ""
        print(
            f"[Lydra] Gezielter Re-Run abgeschlossen (getaggt: {tagged}, uebersprungen: {skipped}, verschoben: {moved}, leere Ordner: {len(removed_dirs)}).",
            flush=True,
        )
    except Exception as exc:
        queue_state.status = "error"
        queue_state.currentTrackLabel = f"Re-Run-Fehler: {exc}"
        print(f"[Lydra] Fehler im Re-Run: {exc}", flush=True)


@app.post("/api/mode/rerun")
async def api_mode_rerun(req: ModeRerunRequest) -> Dict[str, Any]:
    global active_task, queue_state
    if _is_job_running():
        return {
            "started": False,
            "reason": "Eine Hintergrund-Aufgabe laeuft bereits",
            "queue": asdict(queue_state),
        }
    journal = load_journal()
    if not journal.get("backupConfirmedAt"):
        raise HTTPException(
            status_code=400,
            detail="Backup-Bestaetigung erforderlich, bevor Dateien beschrieben werden.",
        )
    cfg = {**build_server_config(), **(req.config or {})}
    existing = await asyncio.to_thread(load_persisted_state) or {}
    merged_tracks = _merge_persisted_lyrics(req.tracks, existing.get("tracks") or [])
    pause_event.set()
    queue_state = QueueStatus(
        activeMode="rerun",
        status="running",
        totalCount=len(merged_tracks) + len(req.moves),
        currentTrackLabel="Starte gezielten Re-Run (Modus 2 + 3) …",
    )
    active_task = asyncio.create_task(_run_rerun_job(merged_tracks, req.moves, cfg))
    return {
        "started": True,
        "mode": "rerun",
        "total": len(merged_tracks) + len(req.moves),
        "queue": asdict(queue_state),
    }


@app.post("/api/cache/clear")
def api_clear_cache() -> Dict[str, Any]:
    if _is_job_running():
        raise HTTPException(
            status_code=409,
            detail="Cache kann waehrend laufender Hintergrund-Aufgabe nicht geleert werden.",
        )
    with sqlite3.connect(CACHE_DB_PATH, timeout=10.0) as conn:
        conn.execute("DELETE FROM lookup_cache")
        conn.execute("DELETE FROM job_checkpoints")
        conn.commit()
    return {"cleared": True}


def _execute_rollback_sync() -> Tuple[int, int, int]:
    journal = load_journal()
    entries = list(reversed(journal.get("entries", [])))
    restored_moves = 0
    restored_tags = 0
    failed = 0
    restored_track_paths: Dict[str, str] = {}
    restored_track_tags: Dict[str, Dict[str, Any]] = {}

    for entry in entries:
        if entry.get("status") != "done":
            continue
        try:
            to_path = safe_resolve_under_music(entry["toPath"])
            from_path = safe_resolve_under_music(entry["fromPath"])
        except Exception:
            failed += 1
            continue

        kind = entry.get("kind")
        did_restore = False
        try:
            if kind in ("move_track", "move_companion"):
                if to_path.exists() and (not from_path.exists() or _is_same_file_case_rename(to_path, from_path)):
                    from_path.parent.mkdir(parents=True, exist_ok=True)
                    _atomic_move_file(to_path, from_path)
                    did_restore = True
                    restored_moves += 1
                    if kind == "move_track" and entry.get("trackId"):
                        restored_track_paths[str(entry["trackId"])] = str(entry["fromPath"])
            elif kind in ("tag_track", "tag") and from_path.exists():
                orig = entry.get("originalTagsSnapshot") or {}
                if restore_original_tags_to_audio_file(from_path, orig):
                    did_restore = True
                    restored_tags += 1
                    if entry.get("trackId"):
                        restored_track_tags[str(entry["trackId"])] = orig
        except Exception:
            failed += 1
            continue

        if did_restore:
            entry["status"] = "rolled_back"

    journal["state"] = "rolled_back"
    journal["lastFsyncIso"] = datetime.now(timezone.utc).isoformat()
    save_journal(journal)

    # Zustand direkt und schnell ohne minutenlangen Voll-Rescan aktualisieren
    state = load_persisted_state()
    if state and isinstance(state.get("tracks"), list):
        for t in state["tracks"]:
            tid = str(t.get("id") or "")
            if tid in restored_track_paths:
                orig_rel = restored_track_paths[tid]
                t["sourceRelativePath"] = orig_rel
                t["movedToPath"] = None
                t["fileName"] = Path(orig_rel).name
                parent_str = Path(orig_rel).parent.as_posix()
                t["sourceDir"] = "" if parent_str == "." else parent_str
                t["status"] = "analyzed"
            if tid in restored_track_tags:
                orig = restored_track_tags[tid]
                t["artist"] = str(orig.get("artist") or "Unbekannter Kuenstler")
                t["albumArtist"] = str(orig.get("albumArtist") or t["artist"])
                t["title"] = str(orig.get("title") or Path(t["fileName"]).stem)
                t["album"] = str(orig.get("album") or "")
                t["year"] = str(orig.get("year") or "")
                t["trackNumber"] = str(orig.get("trackNumber") or "")
                t["genre"] = str(orig.get("genre") or "")
                t["taggedAt"] = None
                if t.get("status") == "tagged":
                    t["status"] = "analyzed"
        state["mode2Completed"] = False
        state["mode3Completed"] = False
        save_persisted_state(state)

    return restored_moves, restored_tags, failed


@app.post("/api/rollback")
async def api_rollback() -> Dict[str, Any]:
    if _is_job_running():
        raise HTTPException(
            status_code=409,
            detail="Rollback waehrend laufender Hintergrund-Aufgabe nicht moeglich.",
        )
    restored_moves, restored_tags, failed = await asyncio.to_thread(_execute_rollback_sync)
    return {
        "rolledBack": True,
        "restored": restored_moves + restored_tags,
        "restoredMoves": restored_moves,
        "restoredTags": restored_tags,
        "failed": failed,
        "failedCount": failed,
    }


# Statisches React-Dashboard direkt aus FastAPI ausliefern
STATIC_DIR = (Path(__file__).resolve().parent / "static").resolve()
if STATIC_DIR.exists():
    assets_dir = STATIC_DIR / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> FileResponse:
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="API endpoint not found")
        if full_path:
            cleaned = full_path.lstrip("/\\")
            candidate = (STATIC_DIR / cleaned).resolve()
            try:
                candidate.relative_to(STATIC_DIR)
            except ValueError:
                raise HTTPException(status_code=404, detail="Not found")
            if candidate.is_file():
                return FileResponse(candidate)
        return FileResponse(
            STATIC_DIR / "index.html",
            headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
        )
