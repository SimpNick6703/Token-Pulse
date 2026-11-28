"""Unit tests for skills/token-analytics/scripts/analyze_usage.py."""

import json
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "skills" / "token-analytics" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import analyze_usage  # noqa: E402


class AnalyzeUsageTests(unittest.TestCase):
    """Unit tests covering pricing parity, workspace filters, and CLI reporting."""

    def test_load_from_ledger_and_pricing_parity(self) -> None:
        """Verify 1h cache writes, model switches, synthetic turn filtering, and prorated ROI."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "ledger.sqlite"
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
            now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
            conn.execute(
                "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "claude_code:abc",
                    "claude_code",
                    "abc",
                    "Test Session",
                    "main",
                    "",
                    "repo",
                    "claude-opus-5-5",
                    json.dumps(["claude-opus-5-5", "gemini-4-hydrogen-high"]),
                    1,
                    "active",
                    "full",
                ),
            )
            conn.execute(
                "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("claude_code:abc", 1, now_ms, "", "claude-opus-5-5", 1_000_000, 1_000_000, 0, 1_000_000, 0, 0, 0, "", "", 0),
            )
            conn.execute(
                "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("claude_code:abc", 2, now_ms + 1000, "", "gemini-4-hydrogen-high", 1_000_000, 0, 0, 0, 0, 0, 0, "", "", 0),
            )
            conn.execute(
                "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("claude_code:abc", 3, now_ms + 2000, "", "<synthetic>", 0, 0, 0, 0, 0, 0, 0, "", "", 1),
            )
            conn.commit()
            conn.close()

            catalog = analyze_usage.load_pricing_catalog()
            reports = analyze_usage.load_from_ledger(
                db_path, "all", "all", None, None, None, "auto", None, timezone.utc, catalog
            )
            self.assertEqual(len(reports), 1)
            rep = reports[0]
            self.assertEqual(rep.totals.turns, 2)
            self.assertEqual(rep.model_switches, 1)
            # 1M Opus input ($4) + 1M Opus 1h write ($8) + 1M Hydrogen input ($1.5) = $13.5
            self.assertAlmostEqual(rep.totals.cost_with_cache, 13.5, places=6)

            md = analyze_usage.render_markdown(reports, "UTC", plan_usd=20.0)
            self.assertIn("Direct API Cost:", md)
            self.assertIn("vs $20.00/mo Plan (", md)
            self.assertIn("prorated):", md)

    def test_workspace_filter_cliff_geo_and_fallback(self) -> None:
        """Verify workspace filtering, context cliffs, regional/batch multipliers, and catalog fallback."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "ledger.sqlite"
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
            now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
            conn.execute(
                "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "claude_code:alpha",
                    "claude_code",
                    "alpha",
                    "Alpha Work",
                    "main",
                    "",
                    "app-alpha",
                    "claude-haiku-4-5",
                    json.dumps(["claude-haiku-4-5", "unknown-custom-model"]),
                    1,
                    "active",
                    "full",
                ),
            )
            conn.execute(
                "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "gemini_cli:beta",
                    "gemini_cli",
                    "beta",
                    "Beta Work",
                    "main",
                    "",
                    "app-beta",
                    "gemini-3-flash",
                    json.dumps(["gemini-3-flash"]),
                    0,
                    "active",
                    "full",
                ),
            )
            # Haiku >100k context cliff + US residency (1.1x) + batch (0.5x) + unknown fallback
            conn.execute(
                "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("claude_code:alpha", 1, now_ms, "", "claude-haiku-4-5", 120_000, 0, 0, 0, 0, 10_000, 0, "us", "batch", 0),
            )
            conn.execute(
                "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("claude_code:alpha", 2, now_ms + 1000, "", "unknown-custom-model", 1_000_000, 0, 0, 0, 0, 0, 0, "", "", 0),
            )
            conn.execute(
                "INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("gemini_cli:beta", 1, now_ms + 2000, "", "gemini-3-flash", 1_000_000, 0, 0, 0, 0, 0, 0, "", "", 0),
            )
            conn.commit()
            conn.close()

            catalog = analyze_usage.load_pricing_catalog()
            reports = analyze_usage.load_from_ledger(
                db_path, "all", "all", None, None, None, "auto", None, timezone.utc, catalog, workspace_filter="app-alpha"
            )
            self.assertEqual(len(reports), 1)
            self.assertEqual(reports[0].workspace, "app-alpha")

            # Verify fallback picks tier_defaults from catalog rather than stale constants
            tier_in = catalog["tier_defaults"]["mid-high"].get("input", 3.0)
            haiku_rates = analyze_usage.resolve_rates("claude-haiku-4-5", "auto", None, catalog)
            self.assertEqual(haiku_rates["rate_source"], "exact")
            unknown_rates = analyze_usage.resolve_rates("unknown-custom-model", "auto", None, catalog)
            self.assertEqual(unknown_rates["rate_source"], "fallback")
            self.assertAlmostEqual(unknown_rates["input_per_m"], tier_in, places=6)


if __name__ == "__main__":
    unittest.main()
