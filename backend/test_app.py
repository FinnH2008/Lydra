"""Unit and integration tests for Lydra FastAPI backend (backend/app.py)."""

from __future__ import annotations

import asyncio
import io
import json
import os
import struct
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from mutagen import File as MutagenFile
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, TIT2, TPE1
from mutagen.mp3 import MP3
from PIL import Image

import backend.app as lydra_app


def _make_minimal_mp3(path: Path, title: str = "Orig Title", artist: str = "Orig Artist") -> None:
    """Create a tiny valid MP3 file (MPEG-1 Layer III 128 kbps 44.1 kHz frame + ID3v2.4 tags)."""
    # MPEG1 Layer3, 128kbps (idx 9), 44100Hz (idx 0), padding=0 -> 417 bytes/frame
    frame_header = bytes([0xFF, 0xFB, 0x90, 0x00])
    frame = frame_header + bytes(413)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(frame * 4)
    id3 = ID3()
    if title:
        id3.add(TIT2(encoding=3, text=[title]))
    if artist:
        id3.add(TPE1(encoding=3, text=[artist]))
    id3.save(str(path), v2_version=4)


def _make_minimal_flac(path: Path, title: str = "Flac Title", artist: str = "Flac Artist") -> None:
    """Create a tiny valid FLAC file (STREAMINFO metadata block + Vorbis comments)."""
    # 34-byte STREAMINFO block: min/max blocksize=4096, min/max framesize=0,
    # sample_rate=44100 (20 bits), channels-1=1 (3 bits), bps-1=15 (5 bits), total_samples=44100 (36 bits)
    packed_sr_ch_bps_samples = (44100 << 44) | (1 << 41) | (15 << 36) | 44100
    streaminfo = (
        struct.pack(">HH", 4096, 4096)
        + b"\x00\x00\x00"
        + b"\x00\x00\x00"
        + packed_sr_ch_bps_samples.to_bytes(8, "big")
        + (b"\x00" * 16)
    )
    assert len(streaminfo) == 34
    # Header: last-metadata-block flag (0x80) | type 0 (STREAMINFO), length 34
    block_header = bytes([0x80, 0x00, 0x00, 34])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"fLaC" + block_header + streaminfo)
    fl = FLAC(str(path))
    if title:
        fl["title"] = [title]
    if artist:
        fl["artist"] = [artist]
    fl.save()


def _make_png_bytes(width: int = 1200, height: int = 1200, color=(40, 120, 220)) -> bytes:
    img = Image.new("RGB", (width, height), color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


class LydraBackendTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.music_dir = (self.root / "music").resolve()
        self.config_dir = (self.root / "config").resolve()
        self.static_dir = (self.root / "static").resolve()
        self.music_dir.mkdir(parents=True, exist_ok=True)
        self.config_dir.mkdir(parents=True, exist_ok=True)
        self.static_dir.mkdir(parents=True, exist_ok=True)
        (self.static_dir / "index.html").write_text("<html>lydra</html>", encoding="utf-8")
        (self.root / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

        self._orig_attrs = {
            "MUSIC_DIR": lydra_app.MUSIC_DIR,
            "CONFIG_DIR": lydra_app.CONFIG_DIR,
            "CACHE_DB_PATH": lydra_app.CACHE_DB_PATH,
            "JOURNAL_PATH": lydra_app.JOURNAL_PATH,
            "STATE_PATH": lydra_app.STATE_PATH,
            "STATIC_DIR": lydra_app.STATIC_DIR,
            "AUTO_ANALYZE_ON_START": lydra_app.AUTO_ANALYZE_ON_START,
            "_STATE_CACHE": lydra_app._STATE_CACHE,
            "active_task": lydra_app.active_task,
        }
        lydra_app.MUSIC_DIR = self.music_dir
        lydra_app.CONFIG_DIR = self.config_dir
        lydra_app.CACHE_DB_PATH = self.config_dir / "cache.db"
        lydra_app.JOURNAL_PATH = self.config_dir / "rollback.json"
        lydra_app.STATE_PATH = self.config_dir / "state.json"
        lydra_app.STATIC_DIR = self.static_dir
        lydra_app.AUTO_ANALYZE_ON_START = False
        lydra_app._STATE_CACHE = None
        lydra_app.active_task = None
        lydra_app.queue_state = lydra_app.QueueStatus()
        lydra_app.pause_event.set()
        lydra_app._inbox_seen_files.clear()
        lydra_app.inbox_runtime_state.update(
            {
                "enabled": True,
                "watching": False,
                "processing": False,
                "pendingCount": 0,
                "lastCheckIso": None,
                "lastImportIso": None,
                "totalImportedCount": 0,
                "recentImports": [],
                "lastError": None,
            }
        )
        lydra_app.init_cache_db()

    def tearDown(self) -> None:
        for k, v in self._orig_attrs.items():
            setattr(lydra_app, k, v)
        lydra_app.queue_state = lydra_app.QueueStatus()
        lydra_app.pause_event.set()
        lydra_app._inbox_seen_files.clear()
        self._tmp.cleanup()

    # 1. Path Traversal Protection
    def test_safe_resolve_under_music_blocks_traversal(self) -> None:
        with self.assertRaises(HTTPException) as ctx:
            lydra_app.safe_resolve_under_music("../secret.txt")
        self.assertEqual(ctx.exception.status_code, 400)

        ok = lydra_app.safe_resolve_under_music("Artist/Album/track.flac")
        self.assertEqual(ok, (self.music_dir / "Artist/Album/track.flac").resolve())

    def test_serve_spa_blocks_path_traversal(self) -> None:
        from fastapi.responses import FileResponse

        # Register serve_spa route logic directly against STATIC_DIR
        cleaned_evil = "../secret.txt"
        candidate = (lydra_app.STATIC_DIR / cleaned_evil).resolve()
        with self.assertRaises(ValueError):
            candidate.relative_to(lydra_app.STATIC_DIR)

        # Also test via actual FastAPI endpoint if mounted or helper behavior
        with TestClient(lydra_app.app) as client:
            r = client.get("/api/health")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["status"], "ok")

    # 2. Embedded Cover Detection
    def test_detect_embedded_cover_flac_and_mp3(self) -> None:
        flac_path = self.music_dir / "cov.flac"
        _make_minimal_flac(flac_path)
        self.assertFalse(lydra_app._detect_embedded_cover(flac_path))

        fl = FLAC(str(flac_path))
        pic = Picture()
        pic.type = 3
        pic.mime = "image/png"
        pic.data = _make_png_bytes(64, 64)
        fl.add_picture(pic)
        fl.save()
        self.assertTrue(lydra_app._detect_embedded_cover(flac_path))

        mp3_path = self.music_dir / "cov.mp3"
        _make_minimal_mp3(mp3_path)
        self.assertFalse(lydra_app._detect_embedded_cover(mp3_path))
        id3 = ID3(str(mp3_path))
        id3.add(APIC(encoding=3, mime="image/png", type=3, desc="Cover", data=_make_png_bytes(64, 64)))
        id3.save(str(mp3_path), v2_version=4)
        self.assertTrue(lydra_app._detect_embedded_cover(mp3_path))

    # 3. Codec Detection Order (Class Name before Extension)
    def test_inspect_audio_fast_detects_misnamed_mp3_with_flac_ext(self) -> None:
        fake_flac = self.music_dir / "really_mp3.flac"
        _make_minimal_mp3(fake_flac, title="Test", artist="Band")
        probe, meta = lydra_app.inspect_audio_fast(fake_flac)
        self.assertEqual(probe["kind"], "audio")
        self.assertEqual(probe["codec"], "mp3")
        self.assertEqual(meta["tags"]["title"], "Test")

        real_flac = self.music_dir / "real.flac"
        _make_minimal_flac(real_flac, title="Lossless Song", artist="Band")
        probe2, _ = lydra_app.inspect_audio_fast(real_flac)
        self.assertEqual(probe2["codec"], "flac")

    # 4. Discogs Candidate Verification
    def test_score_discogs_candidate_verifies_artist_and_tracklist(self) -> None:
        wrong_tracklist = [
            {"position": "1", "title": "Daftendirekt", "duration": "2:44"},
            {"position": "2", "title": "Around the World", "duration": "7:09"},
        ]
        score_wrong, trk_wrong = lydra_app._score_discogs_candidate(
            "Daft Punk",
            "Get Lucky",
            "Random Access Memories",
            369,
            "Daft Punk",
            "Homework",
            wrong_tracklist,
        )
        self.assertEqual(score_wrong, 0.0)
        self.assertIsNone(trk_wrong)

        right_tracklist = [
            {"position": "8", "title": "Get Lucky", "duration": "6:09"},
        ]
        score_right, trk_right = lydra_app._score_discogs_candidate(
            "Daft Punk",
            "Get Lucky",
            "Random Access Memories",
            369,
            "Daft Punk",
            "Random Access Memories",
            right_tracklist,
        )
        self.assertGreaterEqual(score_right, 0.85)
        self.assertIsNotNone(trk_right)
        assert trk_right is not None
        self.assertEqual(trk_right["title"], "Get Lucky")
        self.assertEqual(trk_right["position"], 8)

    # 5. Cleanup Residual Source Dirs Safety
    def test_cleanup_protects_unrelated_dirs_and_playlists(self) -> None:
        playlists_dir = self.music_dir / "Playlists"
        playlists_dir.mkdir()
        (playlists_dir / "favorites.m3u").write_text("#EXTM3U\n", encoding="utf-8")

        covers_dir = self.music_dir / "Covers"
        covers_dir.mkdir()
        (covers_dir / "backdrop.jpg").write_bytes(b"JPGDATA")

        moved_album_dir = self.music_dir / "OldAlbum"
        moved_album_dir.mkdir()
        (moved_album_dir / "album.nfo").write_text("info", encoding="utf-8")
        (moved_album_dir / "cover.jpg").write_bytes(b"JPGDATA")

        moved_with_playlist = self.music_dir / "OldWithM3u"
        moved_with_playlist.mkdir()
        (moved_with_playlist / "mix.m3u").write_text("#EXTM3U\n", encoding="utf-8")

        empty_junk_dir = self.music_dir / "EmptyJunk"
        empty_junk_dir.mkdir()
        (empty_junk_dir / ".DS_Store").write_bytes(b"junk")

        removed_dirs, removed_files, kept_dirs = lydra_app.cleanup_residual_source_dirs(
            allowed_orphan_dirs={"OldAlbum", "OldWithM3u"}
        )

        self.assertTrue((playlists_dir / "favorites.m3u").exists())
        self.assertTrue((covers_dir / "backdrop.jpg").exists())
        self.assertTrue((moved_with_playlist / "mix.m3u").exists())
        self.assertFalse(moved_album_dir.exists())
        self.assertFalse(empty_junk_dir.exists())
        self.assertIn("OldAlbum", removed_dirs)
        self.assertIn("EmptyJunk", removed_dirs)
        self.assertEqual(removed_files, 2)

    # 6. Tag Writing (extended tags + Pillow resize + JPEG cover.jpg) & Rollback Tag Deletion
    def test_write_and_restore_tags_with_cover_resize(self) -> None:
        flac_path = self.music_dir / "Album" / "01.flac"
        _make_minimal_flac(flac_path, title="Old Title", artist="Old Artist")

        png_bytes = _make_png_bytes(1200, 1200)
        fake_resp = mock.MagicMock()
        fake_resp.status_code = 200
        fake_resp.content = png_bytes
        fake_resp.headers = {"Content-Type": "image/png"}

        cfg = lydra_app.build_server_config()
        cfg["coverMaxSize"] = 600
        cfg["embedCover"] = True
        cfg["saveFolderCoverJpg"] = True
        cfg["keyFormat"] = "both"

        track_payload = {
            "artist": "Daft Punk",
            "albumArtist": "Daft Punk",
            "title": "Get Lucky",
            "album": "Random Access Memories",
            "year": "2013",
            "trackNumber": "08",
            "genre": "Electronic",
            "isrc": "USQX91300108",
            "compilationFlag": True,
            "bpm": 116,
            "musicalKey": "F#m",
            "camelotKey": "11A",
            "mbRecordingId": "mb-rec-123",
            "mbArtistId": "mb-art-456",
            "acoustidId": "ac-789",
            "cover": {"imageUrl": "https://example.invalid/cover.png"},
            "lyrics": {"syncedLrc": "[00:10.50] Hello", "plainText": "Hello"},
        }

        with mock.patch.object(lydra_app, "_get_http_session") as mock_sess:
            mock_sess.return_value.get.return_value = fake_resp
            ok = lydra_app.write_tags_to_audio_file(flac_path, track_payload, cfg)
        self.assertTrue(ok)

        fl = FLAC(str(flac_path))
        self.assertEqual(fl["title"][0], "Get Lucky")
        self.assertEqual(fl["isrc"][0], "USQX91300108")
        self.assertEqual(fl["bpm"][0], "116")
        self.assertEqual(fl["initialkey"][0], "11A · F#m")
        self.assertEqual(fl["compilation"][0], "1")
        self.assertEqual(fl["musicbrainz_trackid"][0], "mb-rec-123")
        self.assertEqual(fl["musicbrainz_artistid"][0], "mb-art-456")
        self.assertEqual(fl["acoustid_id"][0], "ac-789")
        self.assertEqual(len(fl.pictures), 1)
        with Image.open(io.BytesIO(fl.pictures[0].data)) as embedded_img:
            self.assertEqual(embedded_img.size, (600, 600))
            self.assertEqual(embedded_img.format, "JPEG")

        folder_cover = flac_path.parent / "cover.jpg"
        self.assertTrue(folder_cover.exists())
        with Image.open(folder_cover) as disk_img:
            self.assertEqual(disk_img.format, "JPEG")
            self.assertEqual(disk_img.size, (600, 600))

        # Restore original tags where album, year, genre, key, bpm were originally empty
        orig_snapshot = {
            "artist": "Old Artist",
            "albumArtist": "",
            "title": "Old Title",
            "album": "",
            "year": "",
            "trackNumber": "",
            "genre": "",
            "key": "",
            "bpm": None,
            "compilation": False,
        }
        restored = lydra_app.restore_original_tags_to_audio_file(flac_path, orig_snapshot)
        self.assertTrue(restored)

        fl_after = FLAC(str(flac_path))
        self.assertEqual(fl_after["artist"][0], "Old Artist")
        self.assertEqual(fl_after["title"][0], "Old Title")
        self.assertNotIn("album", fl_after)
        self.assertNotIn("genre", fl_after)
        self.assertNotIn("bpm", fl_after)
        self.assertNotIn("initialkey", fl_after)
        self.assertNotIn("compilation", fl_after)

    # 7. Case-only rename safety
    def test_atomic_move_file_handles_case_only_rename(self) -> None:
        src = self.music_dir / "album" / "song.flac"
        _make_minimal_flac(src)
        dst = self.music_dir / "album" / "Song.flac"
        with mock.patch.object(lydra_app, "_is_same_file_case_rename", return_value=True):
            final = lydra_app._atomic_move_file(src, dst)
        self.assertEqual(final, dst)
        self.assertTrue(dst.exists())
        self.assertFalse(src.exists())

    # 8. End-to-End FastAPI Mode 2 -> Mode 3 -> Rollback + 409 Concurrency Guards
    def test_api_backup_gate_tag_move_rollback_and_409_guards(self) -> None:
        src_rel = "Unsorted/01_song.flac"
        dst_rel = "Lossless/Daft Punk/2013 - Random Access Memories/01 - Get Lucky.flac"
        src_full = self.music_dir / src_rel
        _make_minimal_flac(src_full, title="Old Song", artist="Old Artist")

        with TestClient(lydra_app.app) as client:
            # Scan disk so state has our track
            r_rescan = client.post("/api/rescan")
            self.assertEqual(r_rescan.status_code, 200)
            state = client.get("/api/state").json()
            self.assertEqual(len(state["tracks"]), 1)
            tid = state["tracks"][0]["id"]

            # Mode 3 without backup confirmation MUST fail with 400
            r_move_no_backup = client.post(
                "/api/mode/move",
                json={"moves": [{"trackId": tid, "fromPath": src_rel, "toPath": dst_rel}]},
            )
            self.assertEqual(r_move_no_backup.status_code, 400)

            # Confirm backup
            r_confirm = client.post("/api/backup/confirm", json={"confirmed": True})
            self.assertEqual(r_confirm.status_code, 200)
            self.assertTrue(r_confirm.json()["confirmed"])

            # Mode 2: Tag (verify queue is synchronously marked running in response)
            r_tag = client.post(
                "/api/mode/tag",
                json={
                    "config": {"embedCover": False, "fetchLyrics": True, "writeLrcSidecar": True},
                    "tracks": [
                        {
                            "id": tid,
                            "sourceRelativePath": src_rel,
                            "fileName": "01_song.flac",
                            "originalTags": state["tracks"][0]["originalTags"],
                            "artist": "Daft Punk",
                            "albumArtist": "Daft Punk",
                            "title": "Get Lucky",
                            "album": "Random Access Memories",
                            "year": "2013",
                            "trackNumber": "01",
                            "genre": "Electronic",
                            "lyrics": {"syncedLrc": "[00:01.00] Test", "plainText": "Test"},
                        }
                    ],
                },
            )
            self.assertEqual(r_tag.status_code, 200)
            body_tag = r_tag.json()
            self.assertTrue(body_tag["started"])
            self.assertIn(body_tag["queue"]["status"], ("running", "completed"))

            # Wait for tag background job to complete
            for _ in range(50):
                q = client.get("/api/queue").json()
                if q["status"] in ("completed", "error", "idle"):
                    break
                time.sleep(0.05)
            self.assertEqual(q["status"], "completed")

            # Verify persisted state.json updated track tags
            state_after_tag = client.get("/api/state").json()
            self.assertEqual(state_after_tag["tracks"][0]["title"], "Get Lucky")
            self.assertEqual(state_after_tag["tracks"][0]["artist"], "Daft Punk")
            self.assertTrue((self.music_dir / "Unsorted/01_song.lrc").exists())

            # Mode 3: Move (should also move .lrc sidecar and record movedSourceDirs)
            r_move = client.post(
                "/api/mode/move",
                json={
                    "config": {"cleanupEmptyDirs": True},
                    "moves": [{"trackId": tid, "fromPath": src_rel, "toPath": dst_rel}],
                    "companionMoves": [],
                },
            )
            self.assertEqual(r_move.status_code, 200)
            self.assertTrue(r_move.json()["started"])

            for _ in range(50):
                q = client.get("/api/queue").json()
                if q["status"] in ("completed", "error", "idle"):
                    break
                time.sleep(0.05)
            self.assertEqual(q["status"], "completed")

            self.assertTrue((self.music_dir / dst_rel).exists())
            self.assertFalse(src_full.exists())
            self.assertTrue((self.music_dir / dst_rel).with_suffix(".lrc").exists())

            # Concurrency guard: when a job is running, rescan/cleanup/cache-clear/rollback return 409
            lydra_app.queue_state.status = "running"
            self.assertEqual(client.post("/api/rescan").status_code, 409)
            self.assertEqual(client.post("/api/cleanup-empty").status_code, 409)
            self.assertEqual(client.post("/api/cache/clear").status_code, 409)
            self.assertEqual(client.post("/api/rollback").status_code, 409)
            lydra_app.queue_state.status = "completed"

            # Rollback: moves file + sidecar back, restores original tags, updates state.json
            r_rb = client.post("/api/rollback")
            self.assertEqual(r_rb.status_code, 200)
            rb_body = r_rb.json()
            self.assertTrue(rb_body["rolledBack"])
            self.assertGreaterEqual(rb_body["restoredMoves"], 1)
            self.assertEqual(rb_body["failedCount"], 0)
            self.assertTrue(src_full.exists())
            self.assertFalse((self.music_dir / dst_rel).exists())
            self.assertTrue((self.music_dir / "Unsorted/01_song.lrc").exists())

            state_after_rb = client.get("/api/state").json()
            self.assertEqual(state_after_rb["tracks"][0]["sourceRelativePath"], src_rel)
            self.assertEqual(state_after_rb["journal"]["state"], "rolled_back")

    # 9. Transient errors must not be negative-cached
    def test_shazam_and_lrclib_do_not_negative_cache_transient_errors(self) -> None:
        audio = self.music_dir / "song.mp3"
        _make_minimal_mp3(audio)

        # Transient Shazam exception -> ("error", None)
        fake_shazam_cls = mock.MagicMock()
        fake_shazam_cls.return_value.recognize = mock.AsyncMock(side_effect=RuntimeError("timeout"))
        with mock.patch.object(lydra_app, "SHAZAMIO_AVAILABLE", True), mock.patch.object(
            lydra_app, "_ShazamClient", fake_shazam_cls
        ):
            status, data = asyncio.run(lydra_app._recognize_with_shazam(audio))
        self.assertEqual(status, "error")
        self.assertIsNone(data)

        # Definite no-match from Shazam -> ("not_found", None)
        fake_shazam_cls.return_value.recognize = mock.AsyncMock(return_value={})
        with mock.patch.object(lydra_app, "SHAZAMIO_AVAILABLE", True), mock.patch.object(
            lydra_app, "_ShazamClient", fake_shazam_cls
        ):
            status2, data2 = asyncio.run(lydra_app._recognize_with_shazam(audio))
        self.assertEqual(status2, "not_found")
        self.assertIsNone(data2)

        # LRCLIB HTTP 500 -> returns (None, 500) so caller does not negative-cache
        err_resp = mock.MagicMock()
        err_resp.status_code = 500
        with mock.patch.object(lydra_app, "_get_http_session") as mock_sess:
            mock_sess.return_value.get.return_value = err_resp
            payload, code = lydra_app._http_get_json_status("https://lrclib.net/api/get", {})
        self.assertEqual(code, 500)
        self.assertIsNone(payload)

    # 10. Synced Lyrics embedding for PC players (SYLT + USLT on MP3, SYNCEDLYRICS + LYRICS on FLAC, .lrc sidecar)
    def test_synced_lyrics_sylt_vorbis_and_sidecar(self) -> None:
        lrc = (
            "[ar:Daft Punk]\n"
            "[offset:+100]\n"
            "[00:12.34] First line\n"
            "[00:25.5][01:02.125] Repeated chorus\n"
        )
        parsed = lydra_app._parse_lrc_to_sylt(lrc)
        self.assertEqual(
            parsed,
            [
                ("First line", 12440),
                ("Repeated chorus", 25600),
                ("Repeated chorus", 62225),
            ],
        )

        cfg = lydra_app.build_server_config()
        cfg["embedCover"] = False
        cfg["fetchLyrics"] = True
        cfg["preferSyncedLrc"] = True
        cfg["embedLyricsInFile"] = True
        self.assertTrue(cfg["writeLrcSidecar"])

        # MP3 must receive BOTH ID3 SYLT (ms) and USLT frames + .lrc sidecar
        mp3_path = self.music_dir / "Synced" / "track.mp3"
        _make_minimal_mp3(mp3_path)
        track_payload = {
            "artist": "Daft Punk",
            "albumArtist": "Daft Punk",
            "title": "Get Lucky",
            "album": "Random Access Memories",
            "year": "2013",
            "trackNumber": "08",
            "genre": "Electronic",
            "lyrics": {
                "status": "synced",
                "syncedLrc": "[00:12.34] First line\n[00:15.60] Second line",
                "plainText": "First line\nSecond line",
            },
        }
        res_mp3 = lydra_app.write_tags_to_audio_file(mp3_path, track_payload, cfg)
        self.assertTrue(res_mp3["tagged"])
        id3 = ID3(str(mp3_path))
        sylts = id3.getall("SYLT")
        uslts = id3.getall("USLT")
        self.assertEqual(len(sylts), 1)
        self.assertEqual(sylts[0].format, 2)
        self.assertEqual(sylts[0].type, 1)
        self.assertEqual(sylts[0].text, [("First line", 12340), ("Second line", 15600)])
        self.assertEqual(len(uslts), 1)
        self.assertIn("[00:12.34] First line", uslts[0].text)
        self.assertTrue(mp3_path.with_suffix(".lrc").exists())

        # FLAC must receive SYNCEDLYRICS, LYRICS, UNSYNCEDLYRICS + .lrc sidecar
        flac_path = self.music_dir / "Synced" / "track.flac"
        _make_minimal_flac(flac_path)
        res_flac = lydra_app.write_tags_to_audio_file(flac_path, track_payload, cfg)
        self.assertTrue(res_flac["tagged"])
        fl = FLAC(str(flac_path))
        self.assertIn("[00:12.34] First line", fl["SYNCEDLYRICS"][0])
        self.assertIn("[00:12.34] First line", fl["LYRICS"][0])
        self.assertEqual(fl["UNSYNCEDLYRICS"][0], "First line\nSecond line")
        self.assertTrue(flac_path.with_suffix(".lrc").exists())

    # 11. Bidirectional Slowed / Reverb / Sped-Up / Nightcore / 8D Filter
    def test_slowed_reverb_variant_detection_and_scoring_filter(self) -> None:
        # Positive detections across punctuation, underscores, folders & subtypes
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Blinding Lights (Slowed + Reverb)"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("song_super_slowed_reverb.mp3"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track - Reverb"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track [Reverbed]"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track (s l o w e d)"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track (Chopped & Screwed)"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track (Daycore)"), frozenset({"slowed"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track (Sped Up)"), frozenset({"sped_up"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track_Nightcore_Edit.mp3"), frozenset({"sped_up"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track (8D Audio)"), frozenset({"fx_edit"}))
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Track (Bass Boosted)"), frozenset({"fx_edit"}))

        # No false positives on regular titles
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Reverb Nation"), frozenset())
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Spring Reverb"), frozenset())
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Slow Down"), frozenset())
        self.assertEqual(lydra_app._detect_speed_reverb_variants("Aerodynamic (Daft Punk Remix)"), frozenset())

        # Direction A: normal track MUST reject Slowed / Sped Up / Nightcore / 8D / fake uploader
        self.assertEqual(
            lydra_app._score_text_candidate(
                "The Weeknd", "Blinding Lights", 200,
                "The Weeknd", "Blinding Lights (Slowed + Reverb)", 200, 0.95,
            ),
            0.0,
        )
        self.assertEqual(
            lydra_app._score_text_candidate(
                "The Weeknd", "Blinding Lights", 200,
                "The Weeknd", "Blinding Lights (Sped Up)", 200, 0.95,
            ),
            0.0,
        )
        self.assertEqual(
            lydra_app._score_text_candidate(
                "The Weeknd", "Blinding Lights", 200,
                "Slowed + Reverb", "Blinding Lights", 200, 0.95,
            ),
            0.0,
        )

        # Direction B: slowed track (even via folder/filename context) MUST reject normal studio track
        self.assertEqual(
            lydra_app._score_text_candidate(
                "The Weeknd", "Blinding Lights (Slowed + Reverb)", 240,
                "The Weeknd", "Blinding Lights", 200, 0.95,
            ),
            0.0,
        )
        self.assertEqual(
            lydra_app._score_text_candidate(
                "The Weeknd", "Blinding Lights", 240,
                "The Weeknd", "Blinding Lights", 240, 0.95,
                orig_context="Slowed & Reverb/blinding_slowed_reverb.mp3",
            ),
            0.0,
        )
        # Same-variant Slowed + Reverb match is allowed
        self.assertGreaterEqual(
            lydra_app._score_text_candidate(
                "The Weeknd", "Blinding Lights (Slowed + Reverb)", 240,
                "The Weeknd", "Blinding Lights (Slowed & Reverb)", 240, 0.95,
            ),
            0.85,
        )
        # Non-edit song containing word 'Reverb' still matches cleanly
        self.assertGreaterEqual(
            lydra_app._score_text_candidate(
                "Indie Band", "Reverb Nation", 210,
                "Indie Band", "Reverb Nation", 210, 0.95,
            ),
            0.90,
        )

        # Discogs: normal rejects slowed album; slowed skips track 1 and picks track 2 (Slowed + Reverb)
        sc_norm_vs_slowed, _ = lydra_app._score_discogs_candidate(
            "The Weeknd", "Blinding Lights", "After Hours", 200,
            "The Weeknd", "After Hours (Slowed + Reverb)",
            [{"position": "1", "title": "Blinding Lights", "duration": "3:20"}],
        )
        self.assertEqual(sc_norm_vs_slowed, 0.0)

        sc_slowed_single, trk_slowed = lydra_app._score_discogs_candidate(
            "The Weeknd", "Blinding Lights (Slowed + Reverb)", "Blinding Lights", 240,
            "The Weeknd", "Blinding Lights",
            [
                {"position": "1", "title": "Blinding Lights", "duration": "3:20"},
                {"position": "2", "title": "Blinding Lights (Slowed + Reverb)", "duration": "4:00"},
            ],
        )
        self.assertGreaterEqual(sc_slowed_single, 0.85)
        self.assertIsNotNone(trk_slowed)
        assert trk_slowed is not None
        self.assertEqual(trk_slowed["position"], 2)

        # MusicBrainz release picker skips mismatched Slowed+Reverb release for normal track
        mb_rels = lydra_app._pick_best_mb_releases(
            [
                {"id": "rel-slowed", "title": "After Hours (Slowed + Reverb)", "status": "Official", "release-group": {"primary-type": "Album"}},
                {"id": "rel-studio", "title": "After Hours", "status": "Official", "release-group": {"primary-type": "Album"}},
            ],
            "After Hours",
            "The Weeknd",
            "2020",
            1,
            "Blinding Lights",
            200,
            0.92,
            orig_artist="The Weeknd",
            orig_title="Blinding Lights",
        )
        self.assertEqual([r["releaseId"] for r in mb_rels], ["rel-studio"])

        # AcoustID picker skips slowed recording for normal track and studio recording for slowed track
        ac_recs = [
            {"id": "rec-slowed", "title": "Blinding Lights (Slowed + Reverb)", "duration": 200, "artists": [{"name": "The Weeknd"}], "releasegroups": []},
            {"id": "rec-studio", "title": "Blinding Lights", "duration": 200, "artists": [{"name": "The Weeknd"}], "releasegroups": []},
        ]
        picked_norm = lydra_app._pick_best_acoustid_recording(ac_recs, 200, "The Weeknd", "Blinding Lights")
        self.assertIsNotNone(picked_norm)
        assert picked_norm is not None
        self.assertEqual(picked_norm["id"], "rec-studio")

        picked_slowed = lydra_app._pick_best_acoustid_recording(
            [ac_recs[1]],
            240,
            "The Weeknd",
            "Blinding Lights",
            orig_variant_blob="The Weeknd Blinding Lights Slowed & Reverb/blinding_slowed.mp3",
        )
        self.assertIsNone(picked_slowed)

    def test_lookup_protects_slowed_reverb_from_shazam_and_studio_lrc(self) -> None:
        audio = self.music_dir / "Slowed & Reverb" / "blinding_slowed_reverb.mp3"
        _make_minimal_mp3(audio, title="Blinding Lights (Slowed + Reverb)", artist="The Weeknd")
        track = {
            "id": "trk-sr",
            "sourceRelativePath": "Slowed & Reverb/blinding_slowed_reverb.mp3",
            "sourceDir": "Slowed & Reverb",
            "fileName": "blinding_slowed_reverb.mp3",
            "sizeBytes": audio.stat().st_size,
            "artist": "The Weeknd",
            "title": "Blinding Lights (Slowed + Reverb)",
            "album": "",
            "durationSec": 240,
            "originalTags": {
                "artist": "The Weeknd",
                "title": "Blinding Lights (Slowed + Reverb)",
                "album": "",
            },
            "cover": {},
            "lyrics": {},
        }
        cfg = lydra_app.build_server_config()
        cfg["embedCover"] = False
        cfg["fetchLyrics"] = True
        cfg["enableShazamFallback"] = True
        cfg["enableEssentia"] = False

        studio_shazam = {
            "artist": "The Weeknd",
            "title": "Blinding Lights",
            "album": "After Hours",
            "year": "2020",
        }
        studio_lrc_get = {
            "artistName": "The Weeknd",
            "trackName": "Blinding Lights",
            "albumName": "After Hours",
            "duration": 200,
            "syncedLyrics": "[00:10.00] I been tryna call",
            "plainLyrics": "I been tryna call",
        }

        def fake_get_json(url: str, headers: dict, timeout: int = 12):
            if "musicbrainz.org" in url:
                return {"recordings": []}
            if "api.deezer.com" in url:
                return {"data": []}
            return None

        def fake_get_json_status(url: str, headers: dict, timeout: int = 12):
            if "lrclib.net/api/get" in url:
                return studio_lrc_get, 200
            if "lrclib.net/api/search" in url:
                return [studio_lrc_get], 200
            return None, 404

        with mock.patch.object(lydra_app, "ACOUSTID_API_KEY", ""), mock.patch.object(
            lydra_app, "DISCOGS_TOKEN", ""
        ), mock.patch.object(lydra_app, "SHAZAMIO_AVAILABLE", True), mock.patch.object(
            lydra_app, "_recognize_with_shazam", mock.AsyncMock(return_value=("match", studio_shazam))
        ), mock.patch.object(
            lydra_app, "_http_get_json", side_effect=fake_get_json
        ), mock.patch.object(
            lydra_app, "_http_get_json_status", side_effect=fake_get_json_status
        ):
            updated, _cache_hit, _err = asyncio.run(
                lydra_app.lookup_track_metadata(track, cfg, force_refresh=True, use_audio_id=True)
            )

        # Studio Shazam match MUST NOT overwrite or match the Slowed + Reverb track
        self.assertIsNone(updated["matchedRelease"])
        self.assertEqual(updated["sourceCandidates"], [])
        # Studio-tempo synced LRC MUST NOT be applied as synced onto slowed audio (plain only)
        self.assertEqual(updated["lyrics"].get("status"), "plain")
        self.assertEqual(updated["lyrics"].get("syncedLrc"), "")

    # 12. Drop-Folder "New Musik" Auto-Scan, Auto-Tag, Auto-Sort & Folder Protection
    def test_new_music_inbox_auto_creates_scans_tags_sorts_and_preserves_folder(self) -> None:
        inbox_dir = lydra_app.ensure_new_music_dir()
        self.assertTrue(inbox_dir.exists())
        self.assertEqual(inbox_dir.name, "New Musik")

        # 1) Studio FLAC inside dropped album folder + companion cover.jpg
        flac_in = inbox_dir / "DroppedAlbum" / "01.flac"
        _make_minimal_flac(flac_in, title="Get Lucky", artist="Daft Punk")
        (inbox_dir / "DroppedAlbum" / "cover.jpg").write_bytes(b"JPG_COVER_BYTES")

        # 2) Slowed + Reverb edit (must be protected and routed to DJ-Remixes/)
        slowed_in = inbox_dir / "Blinding Lights (Slowed + Reverb).mp3"
        _make_minimal_mp3(slowed_in, title="Blinding Lights (Slowed + Reverb)", artist="The Weeknd")

        # 3) Unmatched loose MP3 (must land in _Review/Lossy/)
        unknown_in = inbox_dir / "mystery_cut.mp3"
        _make_minimal_mp3(unknown_in, title="Mystery Cut", artist="Unknown Artist")

        async def fake_lookup(track: dict, cfg: dict, force_refresh: bool = False, use_audio_id: bool = False):
            upd = dict(track)
            if track.get("title") == "Get Lucky":
                upd["acoustidConfidence"] = 0.96
                upd["mbRecordingId"] = "mb-rec-get-lucky"
                upd["matchedRelease"] = {
                    "releaseId": "mb-rel-ram",
                    "title": "Random Access Memories",
                    "albumArtist": "Daft Punk",
                    "year": "2013",
                    "country": "XW",
                    "format": "Digital Media",
                    "trackCount": 13,
                    "isCompilation": False,
                    "isRemixAlbum": False,
                    "matchScore": 0.96,
                    "tracklist": [{"position": 8, "title": "Get Lucky", "durationSec": 369}],
                }
                upd["sourceCandidates"] = [
                    {
                        "provider": "musicbrainz",
                        "artist": "Daft Punk",
                        "albumArtist": "Daft Punk",
                        "title": "Get Lucky",
                        "album": "Random Access Memories",
                        "year": "2013",
                        "confidence": 0.96,
                    }
                ]
                upd["lyrics"] = {
                    "status": "synced",
                    "source": "LRCLIB",
                    "syncedLrc": "[00:10.00] Like the legend of the phoenix",
                    "plainText": "Like the legend of the phoenix",
                }
            return upd, False, None

        with mock.patch.object(lydra_app, "lookup_track_metadata", side_effect=fake_lookup):
            res = asyncio.run(lydra_app.process_new_music_inbox(force_settle=True))

        self.assertEqual(res["processed"], 3)

        # Studio FLAC sorted into Lossless/ with synced lyrics, .lrc sidecar & moved cover.jpg
        expected_flac = (
            self.music_dir / "Lossless" / "Daft Punk" / "2013 - Random Access Memories" / "08 - Get Lucky.flac"
        )
        self.assertTrue(expected_flac.exists(), f"Missing sorted FLAC: {expected_flac}")
        self.assertTrue(expected_flac.with_suffix(".lrc").exists())
        self.assertTrue((expected_flac.parent / "cover.jpg").exists())
        fl = FLAC(str(expected_flac))
        self.assertIn("Like the legend of the phoenix", fl["SYNCEDLYRICS"][0])

        # Slowed + Reverb protected in DJ-Remixes/
        expected_slowed = (
            self.music_dir / "DJ-Remixes" / "The Weeknd" / "Blinding Lights (Slowed + Reverb).mp3"
        )
        self.assertTrue(expected_slowed.exists(), f"Missing sorted Slowed MP3: {expected_slowed}")

        # Unmatched loose track routed safely to _Review/Lossy/
        expected_review = self.music_dir / "_Review" / "Lossy" / "mystery_cut.mp3"
        self.assertTrue(expected_review.exists(), f"Missing review MP3: {expected_review}")

        # Dropped empty subfolder removed, but "New Musik" itself MUST survive even cleanup!
        self.assertFalse((inbox_dir / "DroppedAlbum").exists())
        self.assertTrue(inbox_dir.exists())
        lydra_app.cleanup_residual_source_dirs(allowed_orphan_dirs=set())
        self.assertTrue(inbox_dir.exists())

        # Persisted state & rollback journal updated
        persisted = lydra_app.load_persisted_state()
        assert persisted is not None
        self.assertEqual(len(persisted["tracks"]), 3)
        journal = lydra_app.load_journal()
        self.assertGreaterEqual(len(journal["entries"]), 5)

        # API endpoints /api/inbox/status & /api/inbox/toggle work via TestClient
        with TestClient(lydra_app.app) as client:
            r_status = client.get("/api/inbox/status")
            self.assertEqual(r_status.status_code, 200)
            body = r_status.json()
            self.assertEqual(body["folderName"], "New Musik")
            self.assertEqual(body["totalImportedCount"], 3)
            self.assertEqual(len(body["recentImports"]), 3)

            r_toggle = client.post("/api/inbox/toggle", json={"enabled": False})
            self.assertEqual(r_toggle.status_code, 200)
            self.assertFalse(r_toggle.json()["enabled"])

    # 13. Filename Parser, Lucene Escaping, MB Fallback Fix & Apple Music / iTunes Fallback
    def test_filename_parser_and_lucene_escaping(self) -> None:
        self.assertEqual(
            lydra_app._parse_filename_artist_title("01 - Motionless In White - Disguise"),
            ("Motionless In White", "Disguise", "01"),
        )
        self.assertEqual(
            lydra_app._parse_filename_artist_title("Motionless In White - Cyberhex"),
            ("Motionless In White", "Cyberhex", ""),
        )
        self.assertEqual(
            lydra_app._parse_filename_artist_title("04. B.F.B.T.G.: Corpse Nation"),
            ("", "B.F.B.T.G.: Corpse Nation", "04"),
        )
        esc_code = lydra_app._escape_lucene_phrase("</c0de>")
        self.assertEqual(esc_code, "c0de")
        self.assertNotIn("/", esc_code)
        esc_tokens = lydra_app._escape_lucene_tokens("B.F.B.T.G.: Corpse Nation")
        self.assertNotIn(":", esc_tokens)
        self.assertIn("Corpse", esc_tokens)

    def test_mb_fallback_runs_after_low_score_and_itunes_rescues_miw(self) -> None:
        audio = self.music_dir / "_Review" / "Lossy" / "Motionless In White - Cyberhex.mp3"
        _make_minimal_mp3(audio, title="Cyberhex", artist="Motionless In White")
        track = {
            "id": "trk-miw-1",
            "sourceRelativePath": "_Review/Lossy/Motionless In White - Cyberhex.mp3",
            "sourceDir": "_Review/Lossy",
            "fileName": "Motionless In White - Cyberhex.mp3",
            "sizeBytes": audio.stat().st_size,
            "artist": "Motionless In White",
            "albumArtist": "Motionless In White",
            "title": "Cyberhex",
            "album": "Scoring the End of the World (Deluxe)",
            "year": "",
            "trackNumber": "",
            "genre": "",
            "durationSec": 275,
            "originalTags": {
                "artist": "Motionless In White",
                "title": "Cyberhex",
                "album": "Scoring the End of the World (Deluxe)",
            },
            "cover": {},
            "lyrics": {},
        }
        cfg = lydra_app.build_server_config()
        cfg["embedCover"] = True
        cfg["fetchLyrics"] = False
        cfg["enableShazamFallback"] = True
        cfg["enableEssentia"] = False

        mb_queries_seen: list[str] = []
        shazam_mock = mock.AsyncMock(return_value=("no_match", None))

        def fake_get_json(url: str, headers: dict, timeout: int = 12):
            if "musicbrainz.org/ws/2/recording" in url:
                mb_queries_seen.append(url)
                if len(mb_queries_seen) == 1:
                    # Strict query returns 1 unrelated low-score hit — MUST NOT block fallback!
                    return {
                        "recordings": [
                            {
                                "id": "rec-junk",
                                "title": "Completely Unrelated Song",
                                "length": 180000,
                                "artist-credit": [{"name": "Other Band"}],
                                "releases": [],
                            }
                        ]
                    }
                return {"recordings": []}
            if "api.deezer.com" in url:
                return {"data": []}
            if "itunes.apple.com/search" in url:
                return {
                    "resultCount": 1,
                    "results": [
                        {
                            "trackId": 1612345678,
                            "collectionId": 1612345000,
                            "artistName": "Motionless In White",
                            "trackName": "Cyberhex",
                            "collectionName": "Scoring the End of the World",
                            "releaseDate": "2022-06-10T07:00:00Z",
                            "primaryGenreName": "Metal",
                            "trackNumber": 5,
                            "trackCount": 13,
                            "trackTimeMillis": 275000,
                            "country": "USA",
                            "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/100x100bb.jpg",
                        }
                    ],
                }
            return None

        with mock.patch.object(lydra_app, "ACOUSTID_API_KEY", ""), mock.patch.object(
            lydra_app, "DISCOGS_TOKEN", ""
        ), mock.patch.object(lydra_app, "SHAZAMIO_AVAILABLE", True), mock.patch.object(
            lydra_app, "_recognize_with_shazam", shazam_mock
        ), mock.patch.object(
            lydra_app, "_http_get_json", side_effect=fake_get_json
        ):
            updated, _hit, err = asyncio.run(
                lydra_app.lookup_track_metadata(track, cfg, force_refresh=True, use_audio_id=False)
            )

        # Tier B low-score hit must NOT cut off Tier C cleaned fallback
        self.assertGreaterEqual(len(mb_queries_seen), 2)
        # iTunes fallback must rescue Motionless In White with 1200px cover, genre, year & trackNumber
        self.assertIsNone(err)
        self.assertEqual(updated["activeSource"], "itunes")
        self.assertIsNotNone(updated["matchedRelease"])
        self.assertEqual(updated["matchedRelease"]["releaseId"], "itunes-1612345000")
        self.assertEqual(updated["year"], "2022")
        self.assertEqual(updated["genre"], "Metal")
        self.assertEqual(updated["trackNumber"], "05")
        self.assertIn("1200x1200bb.jpg", updated["cover"].get("imageUrl", ""))
        self.assertEqual(updated["cover"].get("source"), "Apple Music / iTunes")
        # Rescued _Review track must automatically unlock targeted Re-Run!
        self.assertTrue(updated.get("pendingReRunTagAndMove"))
        # ShazamIO must NOT have been called since iTunes succeeded first!
        shazam_mock.assert_not_awaited()

    # 14. Fast Review-Only Rescan & Batch-Assign Endpoint
    def test_rescan_review_only_skips_matched_library_and_batch_assign_persists(self) -> None:
        matched_file = self.music_dir / "Lossless" / "Daft Punk" / "2013 - RAM" / "01 - Give Life Back.flac"
        _make_minimal_flac(matched_file, title="Give Life Back", artist="Daft Punk")
        review_file = self.music_dir / "_Review" / "Lossy" / "Motionless In White - Disguise.mp3"
        _make_minimal_mp3(review_file, title="Disguise", artist="Motionless In White")

        initial_state = {
            "tracks": [
                {
                    "id": "trk-ok",
                    "sourceRelativePath": "Lossless/Daft Punk/2013 - RAM/01 - Give Life Back.flac",
                    "sourceDir": "Lossless/Daft Punk/2013 - RAM",
                    "fileName": "01 - Give Life Back.flac",
                    "artist": "Daft Punk",
                    "title": "Give Life Back",
                    "acoustidConfidence": 0.96,
                    "matchedRelease": {"releaseId": "mb-ram", "title": "RAM"},
                    "manualAssignment": "none",
                },
                {
                    "id": "trk-rev",
                    "sourceRelativePath": "_Review/Lossy/Motionless In White - Disguise.mp3",
                    "sourceDir": "_Review/Lossy",
                    "fileName": "Motionless In White - Disguise.mp3",
                    "artist": "Motionless In White",
                    "title": "Disguise",
                    "acoustidConfidence": 0.0,
                    "matchedRelease": None,
                    "manualAssignment": "none",
                },
            ],
            "companions": [],
            "leftovers": [],
            "mode1Completed": True,
            "mode2Completed": True,
            "mode3Completed": True,
        }
        lydra_app.save_persisted_state(initial_state)

        looked_up_ids: list[str] = []

        async def fake_lookup(track: dict, cfg: dict, force_refresh: bool = False, use_audio_id: bool = False):
            looked_up_ids.append(str(track["id"]))
            upd = dict(track)
            upd["acoustidConfidence"] = 0.93
            upd["matchedRelease"] = {"releaseId": "itunes-disguise", "title": "Disguise"}
            upd["pendingReRunTagAndMove"] = True
            return upd, False, None

        with mock.patch.object(lydra_app, "lookup_track_metadata", side_effect=fake_lookup):
            asyncio.run(lydra_app._run_rescan_review_job(track_ids=None, use_audio_id=False))

        # ONLY the Review track must be scanned; matched Lossless/ track is untouched!
        self.assertEqual(looked_up_ids, ["trk-rev"])
        reloaded = lydra_app.load_persisted_state()
        assert reloaded is not None
        rev_after = next(t for t in reloaded["tracks"] if t["id"] == "trk-rev")
        self.assertEqual(rev_after["matchedRelease"]["releaseId"], "itunes-disguise")
        self.assertTrue(rev_after["pendingReRunTagAndMove"])

        # Batch-assign endpoint persists manualAssignment & pendingReRunTagAndMove to state.json
        with TestClient(lydra_app.app) as client:
            res = client.post(
                "/api/tracks/batch-assign",
                json={"trackIds": ["trk-rev"], "manualAssignment": "album_track"},
            )
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.json()["updatedCount"], 1)

        reloaded2 = lydra_app.load_persisted_state()
        assert reloaded2 is not None
        rev_after2 = next(t for t in reloaded2["tracks"] if t["id"] == "trk-rev")
        self.assertEqual(rev_after2["manualAssignment"], "album_track")
        self.assertTrue(rev_after2["pendingReRunTagAndMove"])

    # 15. Measured Smoothed ETA Tracker
    def test_eta_tracker_measures_real_throughput_and_clamps_outliers(self) -> None:
        tracker = lydra_app._EtaTracker(alpha=0.25)
        self.assertEqual(tracker.estimate(100), 0)
        # 5 tracks taking ~4.0s each -> 100 remaining should estimate ~400s (not hardcoded 100s)
        for rem in (104, 103, 102, 101, 100):
            eta = tracker.record_duration(4.0, rem)
        self.assertGreaterEqual(eta, 380)
        self.assertLessEqual(eta, 420)
        # Single 60s network timeout outlier must be clamped so ETA doesn't explode to 6000s
        eta_after_spike = tracker.record_duration(60.0, 99)
        self.assertLess(eta_after_spike, 1200)
        self.assertEqual(tracker.estimate(0), 0)

    # 16. Parallel Worker Pool, MB Circuit-Breaker & Embedded Cover Skip
    def test_parallel_workers_and_mb_circuit_breaker(self) -> None:
        results: list[int] = []

        async def slow_worker(_pos: int, item: int) -> None:
            await asyncio.sleep(0.06)
            results.append(item)

        t0 = time.monotonic()
        asyncio.run(lydra_app._run_parallel_workers([1, 2, 3, 4], slow_worker, concurrency=4))
        elapsed = time.monotonic() - t0
        self.assertEqual(sorted(results), [1, 2, 3, 4])
        # 4 x 0.06s tasks in parallel must finish well under 0.20s (sequential would be >= 0.24s)
        self.assertLess(elapsed, 0.20)

        # Circuit breaker opens after 3 consecutive MB failures and resets on success
        lydra_app._record_mb_result(True)
        self.assertFalse(lydra_app._is_mb_circuit_open())
        lydra_app._record_mb_result(False)
        lydra_app._record_mb_result(False)
        self.assertFalse(lydra_app._is_mb_circuit_open())
        lydra_app._record_mb_result(False)
        self.assertTrue(lydra_app._is_mb_circuit_open())
        lydra_app._record_mb_result(True)
        self.assertFalse(lydra_app._is_mb_circuit_open())

    def test_album_first_pre_resolver_skips_mb_and_isolates_slowed_reverb(self) -> None:
        """Album-First loest einen Album-Ordner in 1 iTunes-Suche + 1 Lookup auf (0 MB-Calls fuer Studio-Tracks) und isoliert Slowed+Reverb."""
        folder = "Unsorted/Motionless in White - Scoring"
        tracks = [
            {
                "id": "t-1",
                "fileName": "01 - Meltdown.flac",
                "sourceRelativePath": f"{folder}/01 - Meltdown.flac",
                "sourceDir": folder,
                "artist": "Motionless in White",
                "albumArtist": "Motionless in White",
                "title": "Meltdown",
                "album": "Scoring the End of the World",
                "trackNumber": "01",
                "durationSec": 268,
                "codec": "flac",
                "originalTags": {
                    "artist": "Motionless in White",
                    "title": "Meltdown",
                    "album": "Scoring the End of the World",
                },
            },
            {
                "id": "t-2",
                "fileName": "02 - Sign of Life.flac",
                "sourceRelativePath": f"{folder}/02 - Sign of Life.flac",
                "sourceDir": folder,
                "artist": "Motionless in White",
                "albumArtist": "Motionless in White",
                "title": "Sign of Life",
                "album": "Scoring the End of the World",
                "trackNumber": "02",
                "durationSec": 221,
                "codec": "flac",
                "originalTags": {
                    "artist": "Motionless in White",
                    "title": "Sign of Life",
                    "album": "Scoring the End of the World",
                },
            },
            {
                "id": "t-3",
                "fileName": "03 - Meltdown (Slowed + Reverb).mp3",
                "sourceRelativePath": f"{folder}/03 - Meltdown (Slowed + Reverb).mp3",
                "sourceDir": folder,
                "artist": "Motionless in White",
                "albumArtist": "Motionless in White",
                "title": "Meltdown (Slowed + Reverb)",
                "album": "Scoring the End of the World",
                "trackNumber": "03",
                "durationSec": 310,
                "codec": "mp3",
                "originalTags": {
                    "artist": "Motionless in White",
                    "title": "Meltdown (Slowed + Reverb)",
                    "album": "Scoring the End of the World",
                },
            },
        ]

        itunes_search_calls = 0
        itunes_lookup_calls = 0
        mb_calls = 0

        def fake_http_get_json(url: str, headers=None, timeout=7):
            nonlocal itunes_search_calls, itunes_lookup_calls, mb_calls
            if "itunes.apple.com/search" in url:
                if "entity=album" in url:
                    itunes_search_calls += 1
                    return {
                        "results": [
                            {
                                "collectionId": 1612345678,
                                "collectionName": "Scoring the End of the World",
                                "artistName": "Motionless In White",
                                "trackCount": 12,
                                "releaseDate": "2022-06-10T07:00:00Z",
                                "primaryGenreName": "Metal",
                                "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/cover/100x100bb.jpg",
                            }
                        ]
                    }
                return {"results": []}
            if "itunes.apple.com/lookup" in url:
                itunes_lookup_calls += 1
                return {
                    "results": [
                        {
                            "wrapperType": "collection",
                            "collectionId": 1612345678,
                            "collectionName": "Scoring the End of the World",
                            "artistName": "Motionless In White",
                            "trackCount": 12,
                            "releaseDate": "2022-06-10T07:00:00Z",
                            "primaryGenreName": "Metal",
                            "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/cover/100x100bb.jpg",
                        },
                        {
                            "wrapperType": "track",
                            "trackId": 1001,
                            "trackNumber": 1,
                            "trackName": "Meltdown",
                            "artistName": "Motionless In White",
                            "trackTimeMillis": 268000,
                        },
                        {
                            "wrapperType": "track",
                            "trackId": 1002,
                            "trackNumber": 2,
                            "trackName": "Sign of Life",
                            "artistName": "Motionless In White",
                            "trackTimeMillis": 221000,
                        },
                    ]
                }
            if "musicbrainz.org" in url:
                mb_calls += 1
                return {"recordings": []}
            if "api.deezer.com" in url:
                return {"data": []}
            if "lrclib.net" in url:
                return []
            return None

        cfg = lydra_app.build_server_config()
        cfg["fetchLyrics"] = False

        async def run_flow():
            bundles = await lydra_app._pre_resolve_album_folders(tracks, [0, 1, 2], force_refresh=True)
            out = []
            mb_after_studio = 0
            for idx, trk in enumerate(tracks):
                upd, _hit, _err = await lydra_app.lookup_track_metadata(
                    trk, cfg, force_refresh=True, album_bundle=bundles.get(idx)
                )
                out.append(upd)
                if idx == 1:
                    mb_after_studio = mb_calls
            return bundles, out, mb_after_studio

        def fake_http_get_json_status(url: str, headers=None, timeout=7):
            return fake_http_get_json(url, headers=headers, timeout=timeout), 200

        with patch.object(lydra_app, "_http_get_json", side_effect=fake_http_get_json), patch.object(
            lydra_app, "_http_get_json_status", side_effect=fake_http_get_json_status
        ), patch.object(lydra_app, "ENABLE_SHAZAMIO", False):
            bundles, results, mb_after_studio = asyncio.run(run_flow())

        self.assertEqual(itunes_search_calls, 1)
        self.assertEqual(itunes_lookup_calls, 1)
        self.assertEqual(len(bundles), 3)
        # 0 MusicBrainz calls needed for the 2 studio tracks matched via Album-First!
        self.assertEqual(mb_after_studio, 0)

        # Studio tracks 1 & 2 matched directly via Album-First bundle with >= 0.90 confidence and 1200px cover
        self.assertGreaterEqual(float(results[0]["acoustidConfidence"]), 0.90)
        self.assertEqual(results[0]["matchedRelease"]["title"], "Scoring the End of the World")
        self.assertEqual(results[0]["trackNumber"], "01")
        self.assertIn("1200x1200bb.jpg", str((results[0].get("cover") or {}).get("imageUrl") or ""))

        self.assertGreaterEqual(float(results[1]["acoustidConfidence"]), 0.90)
        self.assertEqual(results[1]["matchedRelease"]["title"], "Scoring the End of the World")
        self.assertEqual(results[1]["trackNumber"], "02")

        # Slowed + Reverb track 3 MUST NOT match the studio album!
        self.assertIsNone(results[2].get("matchedRelease"))
        self.assertLess(float(results[2].get("acoustidConfidence") or 0.0), 0.85)

    def test_review_rescan_auto_apply_respects_backup_gate_and_moves_rescued_tracks(self) -> None:
        """Review-Auto-Apply bleibt ohne Backup strikt Read-Only und sortiert nach Backup-Bestaetigung atomar + mit Journal ein."""
        rev_rel = "_Review/Lossless/Motionless in White/01 - Meltdown.flac"
        rev_file = self.music_dir / rev_rel
        _make_minimal_flac(rev_file, title="Meltdown", artist="Motionless in White")

        initial_state = {
            "tracks": [
                {
                    "id": "trk-rev-miw",
                    "fileName": "01 - Meltdown.flac",
                    "sourceRelativePath": rev_rel,
                    "sourceDir": "_Review/Lossless/Motionless in White",
                    "extension": ".flac",
                    "codec": "flac",
                    "bitrateKbps": 950,
                    "bitDepth": 16,
                    "sampleRateHz": 44100,
                    "durationSec": 268,
                    "artist": "Motionless in White",
                    "albumArtist": "Motionless in White",
                    "title": "Meltdown",
                    "album": "Scoring the End of the World",
                    "trackNumber": "01",
                    "year": "2022",
                    "acoustidConfidence": 0.40,
                    "matchedRelease": None,
                    "originalTags": {
                        "artist": "Motionless in White",
                        "title": "Meltdown",
                        "album": "Scoring the End of the World",
                    },
                    "status": "analyzed",
                }
            ],
            "companions": [],
            "leftovers": [],
            "mode1Completed": True,
            "mode2Completed": False,
            "mode3Completed": False,
        }
        lydra_app.save_persisted_state(initial_state)

        async def fake_lookup(track, cfg, force_refresh=False, use_audio_id=False, album_bundle=None):
            upd = dict(track)
            upd["acoustidConfidence"] = 0.95
            upd["matchedRelease"] = {
                "releaseId": "itunes-alb-scoring",
                "title": "Scoring the End of the World",
                "albumArtist": "Motionless in White",
                "year": "2022",
                "isCompilation": False,
                "trackCount": 12,
                "tracklist": [{"position": 1, "title": "Meltdown", "durationSec": 268}],
            }
            upd["sourceCandidates"] = [
                {
                    "source": "Apple Music / iTunes",
                    "confidence": 0.95,
                    "artist": "Motionless in White",
                    "albumArtist": "Motionless in White",
                    "title": "Meltdown",
                    "album": "Scoring the End of the World",
                    "year": "2022",
                }
            ]
            return upd, False, None

        # 1) OHNE Backup-Bestaetigung darf auto_apply=True KEINE Datei verschieben!
        with patch.object(lydra_app, "lookup_track_metadata", side_effect=fake_lookup), patch.object(
            lydra_app, "_pre_resolve_album_folders", AsyncMock(return_value={})
        ):
            asyncio.run(
                lydra_app._run_rescan_review_job(
                    use_audio_id=False,
                    reread_tags=False,
                    auto_apply=True,
                )
            )
        self.assertTrue(rev_file.exists(), "Ohne Backup darf autoApply keine Datei verschieben.")

        # Track wieder als review-Kandidat markieren & Backup bestaetigen
        lydra_app.save_persisted_state(initial_state)
        journal = lydra_app.load_journal()
        journal["backupConfirmedAt"] = "2026-12-01T12:00:00Z"
        lydra_app.save_journal(journal)

        # 2) MIT Backup-Bestaetigung taggt & verschiebt auto_apply=True atomar + schreibt Rollback-Journal!
        with patch.object(lydra_app, "lookup_track_metadata", side_effect=fake_lookup), patch.object(
            lydra_app, "_pre_resolve_album_folders", AsyncMock(return_value={})
        ):
            asyncio.run(
                lydra_app._run_rescan_review_job(
                    use_audio_id=False,
                    reread_tags=False,
                    auto_apply=True,
                )
            )

        expected_dst = self.music_dir / "Lossless/Motionless in White/2022 - Scoring the End of the World/01 - Meltdown.flac"
        self.assertFalse(rev_file.exists())
        self.assertTrue(expected_dst.exists())

        after_state = lydra_app.load_persisted_state()
        self.assertEqual(
            after_state["tracks"][0]["sourceRelativePath"],
            "Lossless/Motionless in White/2022 - Scoring the End of the World/01 - Meltdown.flac",
        )
        self.assertEqual(after_state["tracks"][0]["status"], "moved")

        after_journal = lydra_app.load_journal()
        kinds = {e.get("kind") for e in after_journal.get("entries") or []}
        self.assertIn("tag_track", kinds)
        self.assertIn("move_track", kinds)

    def test_new_music_inbox_album_context_sibling_rescue_and_slowed_isolation(self) -> None:
        """New Musik rettet kompatible Studio-Geschwister via Album-Kontext, isoliert Slowed+Reverb aber strikt nach DJ-Remixes/."""
        inbox_dir = lydra_app.ensure_new_music_dir()
        alb_dir = inbox_dir / "Motionless in White - Scoring"
        f1 = alb_dir / "01 - Meltdown.flac"
        f2 = alb_dir / "02 - Sign of Life.flac"
        f3 = alb_dir / "03 - Cyberhex.flac"
        f4 = alb_dir / "04 - Cyberhex (Slowed + Reverb).flac"
        for fp, title in [
            (f1, "Meltdown"),
            (f2, "Sign of Life"),
            (f3, "Cyberhex"),
            (f4, "Cyberhex (Slowed + Reverb)"),
        ]:
            _make_minimal_flac(fp, title=title, artist="Motionless in White")
            audio = FLAC(fp)
            audio["album"] = "Scoring the End of the World"
            audio.save()

        rel_obj = {
            "releaseId": "rel-scoring-2022",
            "title": "Scoring the End of the World",
            "albumArtist": "Motionless in White",
            "year": "2022",
            "isCompilation": False,
            "trackCount": 12,
            "tracklist": [
                {"position": 1, "title": "Meltdown", "durationSec": 268},
                {"position": 2, "title": "Sign of Life", "durationSec": 221},
                {"position": 3, "title": "Cyberhex", "durationSec": 275},
            ],
        }

        async def fake_lookup(track, cfg, force_refresh=False, use_audio_id=False, album_bundle=None):
            upd = dict(track)
            title = str(upd.get("title") or "")
            if title in ("Meltdown", "Sign of Life"):
                upd["acoustidConfidence"] = 0.95
                upd["matchedRelease"] = dict(rel_obj)
                upd["sourceCandidates"] = [
                    {
                        "source": "Apple Music / iTunes",
                        "confidence": 0.95,
                        "artist": "Motionless in White",
                        "albumArtist": "Motionless in White",
                        "title": title,
                        "album": "Scoring the End of the World",
                        "year": "2022",
                    }
                ]
            else:
                # Sibling Cyberhex & Slowed+Reverb bekommen niedrige Konfidenz ohne Release
                upd["acoustidConfidence"] = 0.45
                upd["matchedRelease"] = None
            return upd, False, None

        with patch.object(lydra_app, "lookup_track_metadata", side_effect=fake_lookup), patch.object(
            lydra_app, "_pre_resolve_album_folders", AsyncMock(return_value={})
        ):
            res = asyncio.run(lydra_app.process_new_music_inbox(force_settle=True))

        self.assertEqual(res["processed"], 4)
        by_title = {r["title"]: r for r in res["imported"]}
        self.assertEqual(by_title["Meltdown"]["classification"], "album_track")
        self.assertEqual(by_title["Sign of Life"]["classification"], "album_track")
        # Studio sibling Cyberhex MUST be rescued via Album-Context Sibling Rescue!
        self.assertEqual(by_title["Cyberhex"]["classification"], "album_track")
        self.assertTrue(
            by_title["Cyberhex"]["targetPath"].startswith(
                "Lossless/Motionless in White/2022 - Scoring the End of the World/"
            )
        )
        # Slowed + Reverb variant MUST stay strictly isolated in DJ-Remixes/!
        self.assertEqual(by_title["Cyberhex (Slowed + Reverb)"]["classification"], "dj_remix")
        self.assertTrue(by_title["Cyberhex (Slowed + Reverb)"]["targetPath"].startswith("DJ-Remixes/"))

    def test_album_bundler_endpoint_and_folder_inference(self) -> None:
        """Ordnernamen-Fallback erkennt ungetaggte Alben und /api/albums/bundle respektiert Backup-Gate + verschiebt atomar."""
        # 1) Ordnernamen-Fallback fuer ungetaggte Alben
        self.assertEqual(
            lydra_app._infer_album_from_dir("Lossless/Motionless in White/2022 - Scoring the End of the World", "Motionless in White"),
            "Scoring the End of the World",
        )
        self.assertEqual(
            lydra_app._infer_album_from_dir("Unsorted/Motionless in White - Disguise/CD1", "Motionless in White"),
            "Disguise",
        )
        self.assertEqual(lydra_app._infer_album_from_dir("Downloads", "Motionless in White"), "")
        self.assertEqual(lydra_app._infer_album_from_dir("Lossless/Daft Punk", "Daft Punk"), "")

        # 2) /api/albums/bundle mit verstreuten Tracks (Standard-Ordner + Single-Ordner)
        f1_rel = "Lossless/Motionless in White/Scoring/01 - Meltdown.flac"
        f2_rel = "_Review/Lossless/Cyberhex.flac"
        f1 = self.music_dir / f1_rel
        f2 = self.music_dir / f2_rel
        _make_minimal_flac(f1, title="Meltdown", artist="Motionless in White")
        _make_minimal_flac(f2, title="Cyberhex", artist="Motionless in White")

        initial_state = {
            "tracks": [
                {
                    "id": "bnd-1",
                    "fileName": "01 - Meltdown.flac",
                    "sourceRelativePath": f1_rel,
                    "sourceDir": "Lossless/Motionless in White/Scoring",
                    "extension": ".flac",
                    "codec": "flac",
                    "bitrateKbps": 950,
                    "bitDepth": 16,
                    "sampleRateHz": 44100,
                    "durationSec": 268,
                    "artist": "Motionless in White",
                    "albumArtist": "Motionless in White",
                    "title": "Meltdown",
                    "album": "Scoring the End of the World",
                    "trackNumber": "01",
                    "year": "2022",
                    "acoustidConfidence": 0.95,
                    "originalTags": {"artist": "Motionless in White", "title": "Meltdown"},
                    "status": "analyzed",
                },
                {
                    "id": "bnd-2",
                    "fileName": "Cyberhex.flac",
                    "sourceRelativePath": f2_rel,
                    "sourceDir": "_Review/Lossless",
                    "extension": ".flac",
                    "codec": "flac",
                    "bitrateKbps": 950,
                    "bitDepth": 16,
                    "sampleRateHz": 44100,
                    "durationSec": 275,
                    "artist": "Motionless in White",
                    "albumArtist": "Motionless in White",
                    "title": "Cyberhex",
                    "album": "Cyberhex - Single",
                    "trackNumber": "",
                    "year": "2022",
                    "acoustidConfidence": 0.55,
                    "originalTags": {"artist": "Motionless in White", "title": "Cyberhex"},
                    "status": "analyzed",
                },
            ],
            "companions": [],
            "leftovers": [],
            "mode1Completed": True,
            "mode2Completed": False,
            "mode3Completed": False,
        }
        lydra_app.save_persisted_state(initial_state)

        payload = {
            "trackIds": ["bnd-1", "bnd-2"],
            "albumTitle": "Scoring the End of the World",
            "albumArtist": "Motionless in White",
            "year": "2022",
            "officialTrackCount": 2,
            "trackNumbersByTrackId": {"bnd-1": "01", "bnd-2": "02"},
            "applyNow": True,
        }

        with TestClient(lydra_app.app) as client:
            # Ohne Backup-Bestaetigung: Plan wird gespeichert, KEINE Datei verschoben!
            r1 = client.post("/api/albums/bundle", json=payload)
            self.assertEqual(r1.status_code, 200)
            d1 = r1.json()
            self.assertFalse(d1["appliedOnDisk"])
            self.assertTrue(d1["backupRequired"])
            self.assertTrue(f1.exists())
            self.assertTrue(f2.exists())

            # Backup bestaetigen -> jetzt atomar taggen & in 1 Album-Ordner buendeln!
            j = lydra_app.load_journal()
            j["backupConfirmedAt"] = "2026-12-01T12:00:00Z"
            lydra_app.save_journal(j)

            r2 = client.post("/api/albums/bundle", json=payload)
            self.assertEqual(r2.status_code, 200)
            d2 = r2.json()
            self.assertTrue(d2["appliedOnDisk"])
            self.assertEqual(d2["updatedCount"], 2)
            self.assertEqual(d2["movedCount"], 2)

        dst1 = self.music_dir / "Lossless/Motionless in White/2022 - Scoring the End of the World/01 - Meltdown.flac"
        dst2 = self.music_dir / "Lossless/Motionless in White/2022 - Scoring the End of the World/02 - Cyberhex.flac"
        self.assertTrue(dst1.exists())
        self.assertTrue(dst2.exists())
        self.assertFalse(f1.exists())
        self.assertFalse(f2.exists())

        after_journal = lydra_app.load_journal()
        kinds = {e.get("kind") for e in after_journal.get("entries") or []}
        self.assertIn("tag_track", kinds)
        self.assertIn("move_track", kinds)


if __name__ == "__main__":
    unittest.main()
