#!/usr/bin/env python3
"""Estimate empirical KV cache TTL and hit-rate decay curves from the Token Pulse SQLite ledger.

Analyzes consecutive same-model turn gaps across past sessions to distinguish hard
ephemeral TTL cliffs (e.g., 5m / 1h cache writes) from probabilistic/LRU implicit
caching, context compactions, and output-only telemetry.

Usage examples:
    python3 estimate_cache_ttl.py --format markdown
    python3 estimate_cache_ttl.py --harness antigravity_app --hours 168 --format markdown
    python3 estimate_cache_ttl.py --harness claude_code --format json
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sqlite3
import sys
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple, TypedDict

logger = logging.getLogger("token_pulse.cache_ttl")

TZ_RE_STR = r"^([+-])(\d{2}):(\d{2})$"

GAP_BUCKETS: List[Tuple[float, float, str]] = [
    (0.0, 60.0, "0-1m"),
    (60.0, 120.0, "1-2m"),
    (120.0, 180.0, "2-3m"),
    (180.0, 300.0, "3-5m"),
    (300.0, 360.0, "5-6m"),
    (360.0, 480.0, "6-8m"),
    (480.0, 600.0, "8-10m"),
    (600.0, 900.0, "10-15m"),
    (900.0, 1800.0, "15-30m"),
    (1800.0, 3600.0, "30-60m"),
    (3600.0, 3900.0, "60-65m"),
    (3900.0, float("inf"), ">65m"),
]


class BucketSummary(TypedDict):
    label: str
    min_sec: float
    max_sec: Optional[float]
    total: int
    full_hits: int
    partial_hits: int
    misses: int
    hit_pct: float
    median_fresh_hit: int
    median_fresh_miss: int


class SeriesEstimate(TypedDict):
    harness: str
    model: str
    cache_tier: str
    transitions: int
    compactions_skipped: int
    output_only_skipped: int
    overall_hit_pct: float
    classification: str
    estimated_ttl_label: str
    half_life_minutes: Optional[float]
    max_full_hit_seconds: Optional[float]
    min_miss_after_hit_seconds: Optional[float]
    baseline_under_1m_pct: Optional[float]
    buckets: List[BucketSummary]


@dataclass
class TurnSample:
    """Normalized turn row used for inter-turn cache gap analysis."""

    session_key: str
    harness: str
    workspace: str
    status: str
    telemetry_mode: str
    turn_idx: int
    ts_ms: int
    iso: str
    model: str
    input_tokens: int
    cache_write_tokens: int
    cache_write_5m_tokens: int
    cache_write_1h_tokens: int
    cache_read_tokens: int
    output_tokens: int


@dataclass
class TransitionEvent:
    """A single consecutive same-model turn transition."""

    dt_sec: float
    prev_prompt: int
    cur_prompt: int
    cur_fresh_input: int
    cur_cache_read: int
    retention_ratio: float
    outcome: str  # "full" | "partial" | "miss"


@dataclass
class BucketAccumulator:
    """Mutable bucket metrics collected across transitions."""

    label: str
    min_sec: float
    max_sec: float
    total: int = 0
    full_hits: int = 0
    partial_hits: int = 0
    misses: int = 0
    fresh_hits: List[int] = field(default_factory=list)
    fresh_misses: List[int] = field(default_factory=list)


def resolve_ledger_path(explicit_db: Optional[str] = None) -> Path:
    """Resolve the persistent Token Pulse SQLite ledger path.

    Example:
        >>> resolve_ledger_path("/tmp/custom.sqlite").name
        'custom.sqlite'
    """
    if explicit_db:
        return Path(explicit_db).expanduser()
    env_dir = os.environ.get("PLUGIN_DATA")
    if env_dir:
        return Path(env_dir) / "ledger.sqlite"
    return Path.home() / ".gemini" / "antigravity" / "plugin_data" / "token-pulse" / "ledger.sqlite"


def parse_tz_offset(offset_str: Optional[str]) -> timezone:
    """Parse an explicit ±HH:MM offset or fall back to the host local timezone."""
    import re

    if not offset_str:
        now_offset = datetime.now().astimezone().utcoffset() or timedelta(0)
        return timezone(now_offset)
    match = re.match(TZ_RE_STR, offset_str.strip())
    if not match:
        raise ValueError(f"Invalid --tz-offset '{offset_str}'; expected +05:30 or -07:00")
    sign = 1 if match.group(1) == "+" else -1
    delta = timedelta(hours=int(match.group(2)), minutes=int(match.group(3))) * sign
    return timezone(delta)


def parse_iso_dt(raw: str, default_tz: timezone) -> datetime:
    """Parse an ISO-8601 timestamp string into an aware datetime."""
    cleaned = raw.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=default_tz)
    return dt


def row_int(row: sqlite3.Row, col: str, default: int = 0) -> int:
    """Safely read an optional integer column from a ``sqlite3.Row``."""
    if col not in row.keys():
        return default
    val = row[col]
    return int(val) if val is not None else default


def row_str(row: sqlite3.Row, col: str, default: str = "") -> str:
    """Safely read an optional text column from a ``sqlite3.Row``."""
    if col not in row.keys():
        return default
    val = row[col]
    return str(val) if val is not None else default


def median_int(values: List[int]) -> int:
    """Compute integer median of a non-empty list, or 0 if empty."""
    if not values:
        return 0
    ordered = sorted(values)
    return ordered[len(ordered) // 2]


def format_duration(seconds: Optional[float]) -> str:
    """Format seconds into a compact human-readable duration."""
    if seconds is None:
        return "—"
    if seconds < 60.0:
        return f"{seconds:.0f}s"
    if seconds < 3600.0:
        return f"{seconds / 60.0:.2f}m"
    return f"{seconds / 3600.0:.2f}h"


def infer_cache_tier(prev: TurnSample) -> str:
    """Infer explicit cache TTL tier from the prior turn's cache-write fields."""
    if prev.cache_write_1h_tokens > 0 and prev.cache_write_5m_tokens == 0:
        return "1h"
    if prev.cache_write_5m_tokens > 0 and prev.cache_write_1h_tokens == 0:
        return "5m"
    if prev.cache_write_1h_tokens > 0 and prev.cache_write_5m_tokens > 0:
        return "mixed"
    return "implicit"


def load_turns_by_session(
    ledger_path: Path,
    harness: str,
    status_filter: str,
    workspace_filter: Optional[str],
    model_filter: Optional[str],
    since_ms: Optional[int],
    until_ms: Optional[int],
) -> Tuple[Dict[str, List[TurnSample]], Set[Tuple[str, str]]]:
    """Load filtered non-synthetic turns grouped by session_key, plus output-only pairs."""
    conn = sqlite3.connect(f"{ledger_path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    by_session: Dict[str, List[TurnSample]] = {}
    output_only_pairs: Set[Tuple[str, str]] = set()
    try:
        sessions = {
            str(r["session_key"]): r
            for r in conn.execute("SELECT * FROM sessions").fetchall()
        }

        query = "SELECT * FROM turns WHERE 1=1"
        params: List[int] = []
        if since_ms is not None:
            query += " AND ts_ms >= ?"
            params.append(since_ms)
        if until_ms is not None:
            query += " AND ts_ms <= ?"
            params.append(until_ms)
        query += " ORDER BY session_key ASC, turn_idx ASC"

        for row in conn.execute(query, params):
            if row_int(row, "is_synthetic", 0) == 1 or str(row["model"]) == "<synthetic>":
                continue
            sk = str(row["session_key"])
            s_row = sessions.get(sk)
            if not s_row:
                continue
            s_harness = str(s_row["harness"])
            if harness != "all" and s_harness != harness:
                continue
            st = str(s_row["status"])
            if status_filter == "active" and st != "active":
                continue
            if status_filter == "deleted" and st not in ("deleted", "archived"):
                continue
            ws = row_str(s_row, "workspace", "")
            if workspace_filter and ws != workspace_filter:
                continue
            model = str(row["model"] or "unknown")
            if model_filter and model_filter.lower() not in model.lower():
                continue

            t_mode = row_str(s_row, "telemetry_mode", "full") or "full"
            sample = TurnSample(
                session_key=sk,
                harness=s_harness,
                workspace=ws,
                status=st,
                telemetry_mode=t_mode,
                turn_idx=int(row["turn_idx"]),
                ts_ms=int(row["ts_ms"]),
                iso=str(row["iso"]),
                model=model,
                input_tokens=int(row["input_tokens"]),
                cache_write_tokens=row_int(row, "cache_write_tokens", 0),
                cache_write_5m_tokens=row_int(row, "cache_write_5m_tokens", 0),
                cache_write_1h_tokens=row_int(row, "cache_write_1h_tokens", 0),
                cache_read_tokens=int(row["cache_read_tokens"]),
                output_tokens=int(row["output_tokens"]),
            )
            if sample.input_tokens == 0 and sample.cache_read_tokens == 0 and sample.cache_write_tokens == 0:
                output_only_pairs.add((s_harness, model))
            by_session.setdefault(sk, []).append(sample)
    finally:
        conn.close()
    return by_session, output_only_pairs


def bucket_for_gap(dt_sec: float) -> Tuple[float, float, str]:
    """Return the gap bucket tuple matching ``dt_sec``."""
    for lo, hi, label in GAP_BUCKETS:
        if lo <= dt_sec < hi:
            return lo, hi, label
    return GAP_BUCKETS[-1]


def classify_series(
    harness: str,
    model: str,
    cache_tier: str,
    events: List[TransitionEvent],
    compactions_skipped: int,
    output_only_skipped: int,
) -> SeriesEstimate:
    """Bucket transitions and infer TTL classification for one (harness, model, tier) series."""
    accumulators: Dict[str, BucketAccumulator] = {
        label: BucketAccumulator(label=label, min_sec=lo, max_sec=hi)
        for lo, hi, label in GAP_BUCKETS
    }

    full_hits_all: List[TransitionEvent] = []
    misses_all: List[TransitionEvent] = []
    for ev in events:
        _, _, label = bucket_for_gap(ev.dt_sec)
        acc = accumulators[label]
        acc.total += 1
        if ev.outcome == "full":
            acc.full_hits += 1
            acc.fresh_hits.append(ev.cur_fresh_input)
            full_hits_all.append(ev)
        elif ev.outcome == "partial":
            acc.partial_hits += 1
            acc.fresh_misses.append(ev.cur_fresh_input)
            misses_all.append(ev)
        else:
            acc.misses += 1
            acc.fresh_misses.append(ev.cur_fresh_input)
            misses_all.append(ev)

    bucket_summaries: List[BucketSummary] = []
    for lo, hi, label in GAP_BUCKETS:
        acc = accumulators[label]
        if acc.total == 0:
            continue
        bucket_summaries.append(
            {
                "label": label,
                "min_sec": lo,
                "max_sec": None if hi == float("inf") else hi,
                "total": acc.total,
                "full_hits": acc.full_hits,
                "partial_hits": acc.partial_hits,
                "misses": acc.misses,
                "hit_pct": round((acc.full_hits / acc.total) * 100.0, 1),
                "median_fresh_hit": median_int(acc.fresh_hits),
                "median_fresh_miss": median_int(acc.fresh_misses),
            }
        )

    total_n = len(events)
    total_hits = len(full_hits_all)
    overall_pct = round((total_hits / total_n) * 100.0, 1) if total_n else 0.0
    max_hit_s = max((e.dt_sec for e in full_hits_all), default=None)

    under_1m = accumulators["0-1m"]
    baseline_under_1m_pct: Optional[float] = (
        round((under_1m.full_hits / under_1m.total) * 100.0, 1) if under_1m.total > 0 else None
    )

    # Estimate half-life from the first bucket (>=1m) that falls to <=50% hit rate.
    half_life_min: Optional[float] = None
    prev_mid_min = 0.5
    prev_pct = baseline_under_1m_pct if baseline_under_1m_pct is not None else 100.0
    for b in bucket_summaries:
        if b["min_sec"] < 60.0 or b["total"] < 2:
            continue
        upper_s = b["max_sec"] if b["max_sec"] is not None else b["min_sec"] + 600.0
        mid_min = ((b["min_sec"] + upper_s) / 2.0) / 60.0
        cur_pct = b["hit_pct"]
        if cur_pct <= 50.0 and prev_pct > 50.0:
            frac = (prev_pct - 50.0) / max(1e-6, prev_pct - cur_pct)
            half_life_min = round(prev_mid_min + frac * (mid_min - prev_mid_min), 1)
            break
        if cur_pct <= 50.0:
            half_life_min = round(b["min_sec"] / 60.0, 1)
            break
        prev_mid_min = mid_min
        prev_pct = cur_pct

    # Detect sharp step cutoff vs gradual implicit decay vs lower-bound.
    # Only consider >=60s misses for the Earliest Miss (>=1m) metric.
    min_miss_after_hit_s: Optional[float] = None
    non_tiny_misses = [e.dt_sec for e in misses_all if e.dt_sec >= 60.0]
    if non_tiny_misses:
        sorted_buckets = [b for b in bucket_summaries if b["total"] >= 2]
        cliff_start_s: Optional[float] = None
        for idx, b in enumerate(sorted_buckets):
            if b["hit_pct"] <= 20.0 and idx > 0 and sorted_buckets[idx - 1]["hit_pct"] >= 80.0:
                cliff_start_s = b["min_sec"]
                break
        if cliff_start_s is not None:
            late_misses = [dt for dt in non_tiny_misses if dt >= cliff_start_s]
            if late_misses:
                min_miss_after_hit_s = min(late_misses)
        if min_miss_after_hit_s is None:
            min_miss_after_hit_s = min(non_tiny_misses)

    classification = "insufficient"
    ttl_label = "Insufficient data"
    if total_n < 5:
        classification = "insufficient"
        ttl_label = f"Insufficient data ({total_n} transitions)"
    elif max_hit_s is not None and not any(e.dt_sec >= 60.0 for e in misses_all):
        classification = "lower_bound"
        ttl_label = f">= {format_duration(max_hit_s)} (no >1m misses observed)"
    elif cache_tier in ("5m", "1h"):
        classification = "hard_step"
        nominal = "5m" if cache_tier == "5m" else "1h (60m)"
        if max_hit_s is not None and min_miss_after_hit_s is not None and min_miss_after_hit_s >= max_hit_s:
            ttl_label = f"Hard ~{nominal} ({format_duration(max_hit_s)} .. {format_duration(min_miss_after_hit_s)})"
        else:
            ttl_label = f"Hard ~{nominal} (max hit {format_duration(max_hit_s)})"
    else:
        # Check if a sharp cliff exists even without explicit cache_write tier markers.
        pre_cliff = [b for b in bucket_summaries if b["total"] >= 3 and b["hit_pct"] >= 85.0]
        post_cliff = [b for b in bucket_summaries if b["total"] >= 3 and b["hit_pct"] <= 15.0]
        is_sharp = False
        if pre_cliff and post_cliff and max_hit_s is not None and min_miss_after_hit_s is not None:
            if min_miss_after_hit_s > max_hit_s and (min_miss_after_hit_s - max_hit_s) <= 300.0:
                is_sharp = True

        if is_sharp and max_hit_s is not None and min_miss_after_hit_s is not None:
            classification = "hard_step"
            ttl_label = f"Hard step ({format_duration(max_hit_s)} .. {format_duration(min_miss_after_hit_s)})"
        else:
            classification = "implicit_decay"
            hl_str = f"~{half_life_min:.1f}m half-life" if half_life_min is not None else "gradual decay"
            # Practical ceiling: highest bucket with >=2 full hits.
            regular_buckets = [b for b in bucket_summaries if b["full_hits"] >= 2]
            ceil_str = regular_buckets[-1]["label"] if regular_buckets else format_duration(max_hit_s)
            ttl_label = f"Implicit ({hl_str}; regular hits to {ceil_str})"

    return {
        "harness": harness,
        "model": model,
        "cache_tier": cache_tier,
        "transitions": total_n,
        "compactions_skipped": compactions_skipped,
        "output_only_skipped": output_only_skipped,
        "overall_hit_pct": overall_pct,
        "classification": classification,
        "estimated_ttl_label": ttl_label,
        "half_life_minutes": half_life_min,
        "max_full_hit_seconds": round(max_hit_s, 1) if max_hit_s is not None else None,
        "min_miss_after_hit_seconds": round(min_miss_after_hit_s, 1) if min_miss_after_hit_s is not None else None,
        "baseline_under_1m_pct": baseline_under_1m_pct,
        "buckets": bucket_summaries,
    }


def analyze_cache_ttl(
    ledger_path: Path,
    harness: str = "all",
    status_filter: str = "all",
    workspace_filter: Optional[str] = None,
    model_filter: Optional[str] = None,
    since_ms: Optional[int] = None,
    until_ms: Optional[int] = None,
    min_prompt_tokens: int = 5000,
    hit_ratio_threshold: float = 0.50,
    group_by: str = "model",
) -> List[SeriesEstimate]:
    """Analyze inter-turn cache survival across sessions in ``ledger.sqlite``.

    Example:
        >>> # doctest placeholder: analyze_cache_ttl(Path('/path/to/ledger.sqlite'))
        >>> True
        True
    """
    by_session, output_only_pairs = load_turns_by_session(
        ledger_path, harness, status_filter, workspace_filter, model_filter, since_ms, until_ms
    )

    grouped_events: Dict[Tuple[str, str, str], List[TransitionEvent]] = {}
    compactions_by_group: Dict[Tuple[str, str, str], int] = {}
    output_only_by_group: Dict[Tuple[str, str, str], int] = {}
    seen_signatures: Set[Tuple[str, str, str, int, int, int, int, int]] = set()

    for _, turns in by_session.items():
        for idx in range(1, len(turns)):
            prev, cur = turns[idx - 1], turns[idx]
            if prev.model != cur.model:
                continue
            dt_sec = (cur.ts_ms - prev.ts_ms) / 1000.0
            if dt_sec < 0:
                continue

            model_label = cur.model if group_by == "model" else "*"
            tier = infer_cache_tier(prev) if prev.harness == "claude_code" else "implicit"
            if tier == "mixed":
                tier = "1h" if prev.cache_write_1h_tokens >= prev.cache_write_5m_tokens else "5m"

            gkey = (cur.harness, model_label, tier)

            # Output-only telemetry (e.g. Copilot Chat normal turns) cannot measure cache TTL.
            if (
                cur.input_tokens == 0
                and cur.cache_read_tokens == 0
                and cur.cache_write_tokens == 0
            ):
                output_only_by_group[gkey] = output_only_by_group.get(gkey, 0) + 1
                continue

            prev_prompt = prev.input_tokens + prev.cache_read_tokens + prev.cache_write_tokens
            if prev_prompt < min_prompt_tokens:
                continue

            sig = (
                cur.harness,
                cur.iso,
                cur.model,
                prev_prompt,
                cur.input_tokens,
                cur.cache_read_tokens,
                cur.cache_write_5m_tokens,
                cur.cache_write_1h_tokens,
            )
            if sig in seen_signatures:
                continue
            seen_signatures.add(sig)

            cur_prompt = cur.input_tokens + cur.cache_read_tokens + cur.cache_write_tokens
            # Exclude context compactions / resets (prompt shrank >50% with zero cache read).
            if cur.cache_read_tokens == 0 and cur_prompt < int(prev_prompt * 0.5):
                compactions_by_group[gkey] = compactions_by_group.get(gkey, 0) + 1
                continue

            ratio = cur.cache_read_tokens / prev_prompt
            if ratio >= hit_ratio_threshold:
                outcome = "full"
            elif cur.cache_read_tokens > 0:
                outcome = "partial"
            else:
                outcome = "miss"

            grouped_events.setdefault(gkey, []).append(
                TransitionEvent(
                    dt_sec=dt_sec,
                    prev_prompt=prev_prompt,
                    cur_prompt=cur_prompt,
                    cur_fresh_input=cur.input_tokens + cur.cache_write_tokens,
                    cur_cache_read=cur.cache_read_tokens,
                    retention_ratio=ratio,
                    outcome=outcome,
                )
            )

    results: List[SeriesEstimate] = []
    for gkey, evs in sorted(grouped_events.items(), key=lambda item: -len(item[1])):
        h, m, tier = gkey
        results.append(
            classify_series(
                harness=h,
                model=m,
                cache_tier=tier,
                events=evs,
                compactions_skipped=compactions_by_group.get(gkey, 0),
                output_only_skipped=output_only_by_group.get(gkey, 0),
            )
        )

    # Surface harnesses that only had output-only turns so users know why they were unmeasurable.
    measured_harnesses = {r["harness"] for r in results}
    for o_harness, o_model in sorted(output_only_pairs):
        if o_harness in measured_harnesses:
            continue
        model_label = o_model if group_by == "model" else "*"
        gkey = (o_harness, model_label, "output_only")
        if any(r["harness"] == o_harness and r["model"] == model_label for r in results):
            continue
        results.append(
            {
                "harness": o_harness,
                "model": model_label,
                "cache_tier": "output_only",
                "transitions": 0,
                "compactions_skipped": 0,
                "output_only_skipped": output_only_by_group.get((o_harness, model_label, "implicit"), 0),
                "overall_hit_pct": 0.0,
                "classification": "unmeasurable",
                "estimated_ttl_label": "Unmeasurable (output-only telemetry)",
                "half_life_minutes": None,
                "max_full_hit_seconds": None,
                "min_miss_after_hit_seconds": None,
                "baseline_under_1m_pct": None,
                "buckets": [],
            }
        )

    return results


def render_markdown(estimates: List[SeriesEstimate], tz_label: str, min_prompt: int, hit_ratio: float) -> str:
    """Render cache TTL & decay curve estimates as clean Markdown tables."""
    if not estimates:
        return f"No consecutive same-model transitions matching filters (tz={tz_label}, min_prompt={min_prompt})."

    lines: List[str] = [
        f"## Empirical KV Cache TTL & Hit-Rate Report ({tz_label})",
        f"_Filter: same-model consecutive turns with prior prompt ≥ {min_prompt:,} tokens; full hit ≥ {hit_ratio * 100:.0f}% cache retained._",
        "",
        "| Agent | Model | Tier | Transitions | Overall Hit | `<1m` Hit | Longest Hit | Earliest Miss (≥1m) | Estimated Cache TTL |",
        "| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |",
    ]
    for est in estimates:
        under_1m = f"{est['baseline_under_1m_pct']:.1f}%" if est["baseline_under_1m_pct"] is not None else "—"
        lines.append(
            f"| `{est['harness']}` | `{est['model']}` | `{est['cache_tier']}` | {est['transitions']:,} | "
            f"{est['overall_hit_pct']:.1f}% | {under_1m} | {format_duration(est['max_full_hit_seconds'])} | "
            f"{format_duration(est['min_miss_after_hit_seconds'])} | {est['estimated_ttl_label']} |"
        )
    lines.append("")

    for est in estimates:
        if est["transitions"] < 5 or not est["buckets"]:
            continue
        lines.append(f"### `{est['harness']}` · `{est['model']}` (`{est['cache_tier']}`)")
        lines.append("")
        lines.append("| Gap Bucket | Transitions | Full Hits | Partial | Cold Miss | Hit Rate | Med Fresh (Hit) | Med Fresh (Miss) |")
        lines.append("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for b in est["buckets"]:
            med_hit = f"{b['median_fresh_hit']:,}" if b["full_hits"] else "—"
            med_miss = f"{b['median_fresh_miss']:,}" if (b["partial_hits"] + b["misses"]) else "—"
            lines.append(
                f"| `{b['label']}` | {b['total']:,} | {b['full_hits']:,} | {b['partial_hits']:,} | "
                f"{b['misses']:,} | {b['hit_pct']:.1f}% | {med_hit} | {med_miss} |"
            )
        if est["compactions_skipped"] > 0:
            lines.append(f"_Skipped {est['compactions_skipped']} context-compaction drop(s) (>50% prompt shrinkage)._")
        lines.append("")

    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    """Create CLI argument parser for ``estimate_cache_ttl.py``."""
    parser = argparse.ArgumentParser(description="Estimate empirical KV cache TTL and hit-rate decay from Token Pulse ledger.")
    parser.add_argument("--db", help="Explicit path to ledger.sqlite (defaults to PLUGIN_DATA/ledger.sqlite).")
    parser.add_argument(
        "--harness",
        choices=["all", "antigravity_app", "antigravity_cli", "claude_code", "gemini_cli", "copilot_chat"],
        default="all",
        help="Filter by coding agent harness.",
    )
    parser.add_argument(
        "--status",
        choices=["all", "active", "deleted"],
        default="all",
        help="Filter by session lifecycle state.",
    )
    parser.add_argument("--workspace", help="Filter by workspace/repository name.")
    parser.add_argument("--model", help="Case-insensitive substring filter on model ID.")
    parser.add_argument("--hours", type=float, help="Include turns within the last N hours.")
    parser.add_argument("--today", action="store_true", help="Include turns since 00:00 local time.")
    parser.add_argument("--since", help="Start timestamp (ISO-8601).")
    parser.add_argument("--until", help="End timestamp (ISO-8601).")
    parser.add_argument("--tz-offset", help="Local timezone offset, e.g. +05:30.")
    parser.add_argument("--min-prompt", type=int, default=5000, help="Minimum prior prompt tokens to evaluate cache survival.")
    parser.add_argument("--hit-ratio", type=float, default=0.50, help="Minimum cache_read/prev_prompt ratio for a full hit.")
    parser.add_argument("--group-by", choices=["model", "harness"], default="model", help="Aggregate per (harness, model) or per harness.")
    parser.add_argument("--format", choices=["markdown", "json"], default="markdown", help="Output format.")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    """Run the empirical cache TTL estimator CLI."""
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s: %(message)s")
    args = build_parser().parse_args(argv)
    local_tz = parse_tz_offset(args.tz_offset)
    now_local = datetime.now(local_tz)

    since_dt: Optional[datetime] = None
    until_dt: Optional[datetime] = None
    if args.hours is not None:
        since_dt = now_local - timedelta(hours=args.hours)
    elif args.today:
        since_dt = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
    if args.since:
        since_dt = parse_iso_dt(args.since, local_tz).astimezone(local_tz)
    if args.until:
        until_dt = parse_iso_dt(args.until, local_tz).astimezone(local_tz)

    ledger_path = resolve_ledger_path(args.db)
    if not ledger_path.is_file():
        print(
            f"Ledger not found at {ledger_path}. Open the Token Pulse sidecar or run sync_hook.mjs once first.",
            file=sys.stderr,
        )
        return 1

    since_ms = int(since_dt.timestamp() * 1000) if since_dt else None
    until_ms = int(until_dt.timestamp() * 1000) if until_dt else None

    estimates = analyze_cache_ttl(
        ledger_path=ledger_path,
        harness=args.harness,
        status_filter=args.status,
        workspace_filter=args.workspace.strip() if args.workspace else None,
        model_filter=args.model.strip() if args.model else None,
        since_ms=since_ms,
        until_ms=until_ms,
        min_prompt_tokens=args.min_prompt,
        hit_ratio_threshold=args.hit_ratio,
        group_by=args.group_by,
    )

    if args.format == "json":
        print(
            json.dumps(
                {
                    "timezone": str(local_tz),
                    "min_prompt_tokens": args.min_prompt,
                    "hit_ratio_threshold": args.hit_ratio,
                    "series": estimates,
                },
                indent=2,
            )
        )
    else:
        print(render_markdown(estimates, str(local_tz), args.min_prompt, args.hit_ratio))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
