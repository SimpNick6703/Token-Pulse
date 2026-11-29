"""Unit tests for skills/cache-ttl/scripts/estimate_cache_ttl.py."""

import io
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from typing import Tuple

CACHE_TTL_SCRIPTS = Path(__file__).resolve().parents[1] / "skills" / "cache-ttl" / "scripts"
sys.path.insert(0, str(CACHE_TTL_SCRIPTS))

import estimate_cache_ttl  # noqa: E402


def create_test_ledger(db_path: Path) -> sqlite3.Connection:
    """Create a minimal Token Pulse ledger schema for cache TTL testing."""
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE sessions (
          session_key TEXT PRIMARY KEY,
          harness TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          title TEXT NOT NULL,
          role TEXT NOT NULL,
          parent_id TEXT NOT NULL,
          workspace TEXT NOT NULL,
          primary_model TEXT NOT NULL,
          models_json TEXT NOT NULL,
          model_switches INTEGER NOT NULL,
          status TEXT NOT NULL,
          telemetry_mode TEXT NOT NULL
        );
        CREATE TABLE turns (
          session_key TEXT NOT NULL,
          turn_idx INTEGER NOT NULL,
          ts_ms INTEGER NOT NULL,
          iso TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          cache_write_tokens INTEGER NOT NULL,
          cache_write_5m_tokens INTEGER NOT NULL,
          cache_write_1h_tokens INTEGER NOT NULL,
          cache_read_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          thinking_tokens INTEGER NOT NULL,
          inference_geo TEXT NOT NULL,
          service_tier TEXT NOT NULL,
          is_synthetic INTEGER NOT NULL
        );
        """
    )
    return conn


def insert_session(conn: sqlite3.Connection, sk: str, harness: str, model: str, telemetry_mode: str = "full") -> None:
    """Insert a test session row."""
    conn.execute(
        "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (sk, harness, sk, "Test", "main", "", "repo", model, json.dumps([model]), 0, "active", telemetry_mode),
    )


def insert_turn(
    conn: sqlite3.Connection,
    sk: str,
    idx: int,
    ts_ms: int,
    model: str,
    inp: int,
    cw5: int = 0,
    cw1: int = 0,
    cr: int = 0,
    out: int = 100,
) -> None:
    """Insert a test turn row with ISO timestamp derived from ``ts_ms``."""
    iso = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).isoformat()
    conn.execute(
        "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (sk, idx, ts_ms, iso, model, inp, cw5 + cw1, cw5, cw1, cr, out, 0, "", "", 0),
    )


class CacheTtlTests(unittest.TestCase):
    """Tests for hard-step TTL, implicit decay, compaction filtering, and output-only handling."""

    def test_hard_step_5m_and_1h_ttls(self) -> None:
        """Verify Claude Code 5m and 1h ephemeral cache cliffs are classified separately."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "ledger.sqlite"
            conn = create_test_ledger(db_path)
            base_ms = int(datetime(2026, 11, 20, 12, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)

            insert_session(conn, "claude_code:s5m", "claude_code", "claude-sonnet-5-5")
            # 5m session: hits at 30s, 280s; misses at 320s, 360s, 400s
            gaps_5m: Tuple[Tuple[int, int, int], ...] = (
                (0, 1000, 99000),
                (30_000, 1000, 99000),
                (310_000, 1000, 99000),   # dt=280s (hit)
                (630_000, 100000, 0),     # dt=320s (miss)
                (990_000, 100000, 0),     # dt=360s (miss)
                (1_390_000, 100000, 0),   # dt=400s (miss)
            )
            t = base_ms
            for i, (offset, cw5, cr) in enumerate(gaps_5m, start=1):
                insert_turn(conn, "claude_code:s5m", i, t + offset, "claude-sonnet-5-5", 2, cw5=cw5, cr=cr)

            insert_session(conn, "claude_code:s1h", "claude_code", "claude-opus-5-5")
            # 1h session: hits at 60s, 1800s, 3550s; partial misses at 3680s, 4000s
            offsets_1h = (
                (0, 1000, 99000),
                (60_000, 1000, 99000),
                (1_860_000, 1000, 99000),   # dt=1800s (30m hit)
                (5_410_000, 1000, 99000),   # dt=3550s (59.17m hit)
                (9_090_000, 80000, 20000),  # dt=3680s (61.33m expired -> partial)
                (13_090_000, 80000, 20000), # dt=4000s (66.67m expired -> partial)
            )
            for i, (offset, cw1, cr) in enumerate(offsets_1h, start=1):
                insert_turn(conn, "claude_code:s1h", i, base_ms + offset, "claude-opus-5-5", 2, cw1=cw1, cr=cr)

            conn.commit()
            conn.close()

            estimates = estimate_cache_ttl.analyze_cache_ttl(db_path)
            by_key = {(e["harness"], e["model"], e["cache_tier"]): e for e in estimates}

            est_5m = by_key[("claude_code", "claude-sonnet-5-5", "5m")]
            self.assertEqual(est_5m["classification"], "hard_step")
            self.assertEqual(est_5m["max_full_hit_seconds"], 280.0)
            self.assertEqual(est_5m["min_miss_after_hit_seconds"], 320.0)

            est_1h = by_key[("claude_code", "claude-opus-5-5", "1h")]
            self.assertEqual(est_1h["classification"], "hard_step")
            self.assertEqual(est_1h["max_full_hit_seconds"], 3550.0)
            self.assertEqual(est_1h["min_miss_after_hit_seconds"], 3680.0)

    def test_implicit_decay_compaction_skip_and_output_only(self) -> None:
        """Verify implicit decay half-life, compaction exclusion, and Copilot output-only reporting."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "ledger.sqlite"
            conn = create_test_ledger(db_path)
            base_ms = int(datetime(2026, 11, 28, 8, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)

            insert_session(conn, "ag:1", "antigravity_app", "gemini-4-hydrogen-high")
            # Build explicit timestamps across buckets: 0-1m hits, compaction drop, 6-8m 50%, 8-10m 0%
            turns = [
                (0, 200000, 0),          # start
                (20_000, 2000, 198000),  # 20s hit
                (40_000, 2000, 198000),  # 20s hit
                (60_000, 30000, 0),      # 20s compaction (>50% prompt shrinkage, must be skipped)
                (70_000, 200000, 0),     # reset back up
                (90_000, 2000, 198000),  # 20s hit
                (480_000, 2000, 198000), # 390s (6.5m) hit
                (870_000, 200000, 0),    # 390s (6.5m) miss
                (900_000, 2000, 198000), # 30s hit
                (1_440_000, 200000, 0),  # 540s (9m) miss
                (1_470_000, 2000, 198000),
                (2_010_000, 200000, 0),  # 540s (9m) miss
            ]
            for i, (off, inp, cr) in enumerate(turns, start=1):
                insert_turn(conn, "ag:1", i, base_ms + off, "gemini-4-hydrogen-high", inp, cr=cr)

            insert_session(conn, "cop:1", "copilot_chat", "gemini-3-flash-preview", telemetry_mode="output_only")
            insert_turn(conn, "cop:1", 1, base_ms, "gemini-3-flash-preview", 0, cr=0, out=500)
            insert_turn(conn, "cop:1", 2, base_ms + 90_000, "gemini-3-flash-preview", 0, cr=0, out=600)

            conn.commit()
            conn.close()

            estimates = estimate_cache_ttl.analyze_cache_ttl(db_path)
            ag = next(e for e in estimates if e["harness"] == "antigravity_app")
            self.assertEqual(ag["classification"], "implicit_decay")
            self.assertEqual(ag["compactions_skipped"], 1)
            self.assertIsNotNone(ag["half_life_minutes"])
            assert ag["half_life_minutes"] is not None
            self.assertGreaterEqual(ag["half_life_minutes"], 4.0)
            self.assertLessEqual(ag["half_life_minutes"], 9.0)

            cop = next(e for e in estimates if e["harness"] == "copilot_chat")
            self.assertEqual(cop["classification"], "unmeasurable")
            self.assertEqual(cop["transitions"], 0)

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = estimate_cache_ttl.main(["--db", str(db_path), "--format", "json"])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(len(payload["series"]), 2)


if __name__ == "__main__":
    unittest.main()
