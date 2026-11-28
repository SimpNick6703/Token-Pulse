#!/usr/bin/env python3
"""Analyze multi-agent token consumption and Direct API equivalent cost from the Token Pulse ledger.

Usage examples:
    python3 analyze_usage.py --hours 24 --format markdown
    python3 analyze_usage.py --harness claude_code --plan-usd 100 --format markdown
    python3 analyze_usage.py --status deleted --format json
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sqlite3
import sys
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple, TypedDict

logger = logging.getLogger("token_pulse")

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
TZ_RE = re.compile(r"^([+-])(\d{2}):(\d{2})$")
SUFFIX_RE = re.compile(r"-(xhigh|high|medium|low|thinking|tiered|customtools)$")
DATE_SUFFIX_RE = re.compile(r"-\d{8}$")
PROVIDER_PREFIX_RE = re.compile(r"^(copilot|anthropic|google|openai|deepseek)/")

FALLBACK_RATES: Dict[str, Tuple[float, float, float, float, float]] = {
    "mid-high": (3.00, 3.75, 6.00, 0.15, 15.00),
    "light": (0.30, 0.375, 0.60, 0.015, 1.50),
}


class RateSpec(TypedDict):
    input_per_m: float
    cache_write_5m_per_m: float
    cache_write_1h_per_m: float
    cache_read_per_m: float
    output_per_m: float
    matched_model: str
    rate_source: str


class ContextTierSpec(TypedDict, total=False):
    threshold: int
    input: float
    cacheWrite5m: float
    cacheWrite1h: float
    cacheRead: float
    output: float


class ModelCatalogEntry(TypedDict, total=False):
    provider: str
    input: float
    cacheWrite5m: float
    cacheWrite1h: float
    cacheRead: float
    output: float
    contextTier: ContextTierSpec


class PricingCatalog(TypedDict):
    verified_at: str
    aliases: Dict[str, str]
    tier_defaults: Dict[str, ModelCatalogEntry]
    models: Dict[str, ModelCatalogEntry]


@dataclass
class TokenCounts:
    """Aggregated additive token counts and equivalent Direct API cost."""

    turns: int = 0
    input_tokens: int = 0
    cache_write_tokens: int = 0
    cache_write_5m_tokens: int = 0
    cache_write_1h_tokens: int = 0
    cache_read_tokens: int = 0
    output_tokens: int = 0
    thinking_tokens: int = 0
    cost_with_cache: float = 0.0
    cost_without_cache: float = 0.0

    @property
    def total_input(self) -> int:
        return self.input_tokens + self.cache_write_tokens + self.cache_read_tokens

    @property
    def grand_total(self) -> int:
        return self.total_input + self.output_tokens

    @property
    def cache_hit_pct(self) -> float:
        if self.total_input <= 0:
            return 0.0
        return (self.cache_read_tokens / self.total_input) * 100.0

    @property
    def cache_savings(self) -> float:
        return max(0.0, self.cost_without_cache - self.cost_with_cache)

    def add(
        self,
        inp: int,
        cw5m: int,
        cw1h: int,
        cr: int,
        out: int,
        thinking: int,
        rates: RateSpec,
        cw_total: Optional[int] = None,
    ) -> None:
        cw = cw_total if cw_total is not None else (cw5m + cw1h)
        self.turns += 1
        self.input_tokens += inp
        self.cache_write_tokens += cw
        self.cache_write_5m_tokens += cw5m
        self.cache_write_1h_tokens += cw1h
        self.cache_read_tokens += cr
        self.output_tokens += out
        self.thinking_tokens += thinking
        self.cost_with_cache += (
            (inp * rates["input_per_m"])
            + (cw5m * rates["cache_write_5m_per_m"])
            + (cw1h * rates["cache_write_1h_per_m"])
            + (cr * rates["cache_read_per_m"])
            + (out * rates["output_per_m"])
        ) / 1_000_000.0
        self.cost_without_cache += (
            ((inp + cw + cr) * rates["input_per_m"]) + (out * rates["output_per_m"])
        ) / 1_000_000.0


@dataclass
class SessionReport:
    """Per-session aggregated usage summary."""

    session_key: str
    harness: str
    conversation_id: str
    role: str
    status: str
    telemetry_mode: str
    workspace: str
    title: str
    parent_id: str
    models_used: List[str] = field(default_factory=list)
    model_switches: int = 0
    first_ts: Optional[datetime] = None
    last_ts: Optional[datetime] = None
    totals: TokenCounts = field(default_factory=TokenCounts)
    by_model: Dict[str, TokenCounts] = field(default_factory=dict)


def parse_tz_offset(offset_str: Optional[str]) -> timezone:
    """Parse an explicit ±HH:MM offset or fall back to the host local timezone."""
    if not offset_str:
        now_offset = datetime.now().astimezone().utcoffset() or timedelta(0)
        return timezone(now_offset)
    m = TZ_RE.match(offset_str.strip())
    if not m:
        raise ValueError(f"Invalid --tz-offset '{offset_str}'; expected +05:30 or -07:00")
    sign = 1 if m.group(1) == "+" else -1
    delta = timedelta(hours=int(m.group(2)), minutes=int(m.group(3))) * sign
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


def default_pricing_path() -> Path:
    """Locate bundled pricing.json relative to the installed package or repo root."""
    pkg_local = Path(__file__).resolve().parent / "pricing.json"
    if pkg_local.is_file():
        return pkg_local
    return Path(__file__).resolve().parents[3] / "config" / "pricing.json"


def load_pricing_catalog(pricing_path: Optional[Path] = None) -> PricingCatalog:
    """Load shared pricing.json merged with any cached live pricing overrides."""
    base_path = pricing_path or default_pricing_path()
    aliases: Dict[str, str] = {}
    models: Dict[str, ModelCatalogEntry] = {}
    tier_defaults: Dict[str, ModelCatalogEntry] = {}
    verified_at = ""

    if base_path.is_file():
        raw = json.loads(base_path.read_text(encoding="utf-8"))
        verified_at = str(raw.get("verifiedAt", ""))
        aliases = dict(raw.get("aliases") or {})
        tier_defaults = dict(raw.get("tierDefaults") or {})
        models = dict(raw.get("models") or {})

    cache_path = resolve_ledger_path().parent / "pricing-cache.json"
    if cache_path.is_file():
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(cached.get("models"), dict):
                models.update(cached["models"])
            if cached.get("verifiedAt"):
                verified_at = str(cached["verifiedAt"])
        except (OSError, ValueError):
            logger.warning("Ignoring unreadable pricing cache at %s", cache_path)

    return {
        "verified_at": verified_at,
        "aliases": aliases,
        "tier_defaults": tier_defaults,
        "models": models,
    }


def normalize_model_key(model: str, catalog: PricingCatalog) -> str:
    """Normalize raw model identifiers to canonical catalog keys."""
    raw = model.strip().lower()
    if not raw or raw in ("unknown", "<synthetic>"):
        return raw or "unknown"
    stripped = PROVIDER_PREFIX_RE.sub("", raw)
    if stripped in catalog["aliases"]:
        return catalog["aliases"][stripped]
    if stripped in catalog["models"]:
        return stripped

    without_suffix = DATE_SUFFIX_RE.sub("", SUFFIX_RE.sub("", stripped))
    if without_suffix in catalog["aliases"]:
        return catalog["aliases"][without_suffix]
    if without_suffix in catalog["models"]:
        return without_suffix

    for key in sorted(catalog["models"].keys(), key=len, reverse=True):
        if stripped.startswith(key) or without_suffix.startswith(key):
            return key
    return stripped


def resolve_rates(
    model: str,
    tier: str,
    custom_rates: Optional[RateSpec],
    catalog: PricingCatalog,
    total_context_tokens: int = 0,
    inference_geo: str = "",
    service_tier: str = "",
) -> RateSpec:
    """Determine per-1M token pricing rates including context cliff and regional multipliers."""
    if custom_rates is not None:
        return custom_rates

    if tier in FALLBACK_RATES:
        td = catalog["tier_defaults"].get(tier)
        if td:
            return {
                "input_per_m": float(td.get("input", 3.0)),
                "cache_write_5m_per_m": float(td.get("cacheWrite5m", 3.75)),
                "cache_write_1h_per_m": float(td.get("cacheWrite1h", 6.0)),
                "cache_read_per_m": float(td.get("cacheRead", 0.15)),
                "output_per_m": float(td.get("output", 15.0)),
                "matched_model": tier,
                "rate_source": "tier_override",
            }
        i, cw5, cw1, cr, o = FALLBACK_RATES[tier]
        return {
            "input_per_m": i,
            "cache_write_5m_per_m": cw5,
            "cache_write_1h_per_m": cw1,
            "cache_read_per_m": cr,
            "output_per_m": o,
            "matched_model": tier,
            "rate_source": "tier_override",
        }

    normalized = normalize_model_key(model, catalog)
    spec = catalog["models"].get(normalized)

    if spec is not None:
        ctx_tier = spec.get("contextTier")
        if ctx_tier and total_context_tokens > int(ctx_tier.get("threshold", 0)):
            inp = float(ctx_tier.get("input", spec.get("input", 3.0)))
            cw5 = float(ctx_tier.get("cacheWrite5m", inp * 1.25))
            cw1 = float(ctx_tier.get("cacheWrite1h", inp * 2.0))
            cr = float(ctx_tier.get("cacheRead", inp * 0.1))
            out = float(ctx_tier.get("output", spec.get("output", 15.0)))
            rate_source = "exact_long_context"
        else:
            inp = float(spec.get("input", 3.0))
            cw5 = float(spec.get("cacheWrite5m", inp * 1.25))
            cw1 = float(spec.get("cacheWrite1h", inp * 2.0))
            cr = float(spec.get("cacheRead", inp * 0.1))
            out = float(spec.get("output", 15.0))
            rate_source = "exact"
        matched_model = normalized
    else:
        lower = model.lower()
        bucket = "light" if any(k in lower for k in ("flash", "lite", "haiku", "mini", "nano")) else "mid-high"
        td = catalog["tier_defaults"].get(bucket)
        if td:
            inp = float(td.get("input", 3.0))
            cw5 = float(td.get("cacheWrite5m", inp * 1.25))
            cw1 = float(td.get("cacheWrite1h", inp * 2.0))
            cr = float(td.get("cacheRead", inp * 0.1))
            out = float(td.get("output", 15.0))
        else:
            inp, cw5, cw1, cr, out = FALLBACK_RATES[bucket]
        matched_model = "fallback"
        rate_source = "fallback"

    mult = 1.0
    if inference_geo and inference_geo.lower() != "global" and (
        (spec and spec.get("provider") == "anthropic") or normalized.startswith("claude-")
    ):
        mult *= 1.1
    if service_tier.lower() == "batch":
        mult *= 0.5

    return {
        "input_per_m": inp * mult,
        "cache_write_5m_per_m": cw5 * mult,
        "cache_write_1h_per_m": cw1 * mult,
        "cache_read_per_m": cr * mult,
        "output_per_m": out * mult,
        "matched_model": matched_model,
        "rate_source": rate_source,
    }


def resolve_ledger_path() -> Path:
    """Resolve the persistent Token Pulse SQLite ledger path.

    Example:
        >>> path = resolve_ledger_path()
        >>> path.name
        'ledger.sqlite'
    """
    env_dir = os.environ.get("PLUGIN_DATA")
    if env_dir:
        return Path(env_dir) / "ledger.sqlite"
    return Path.home() / ".gemini" / "antigravity" / "plugin_data" / "token-pulse" / "ledger.sqlite"


def row_int(row: sqlite3.Row, col: str, default: int = 0) -> int:
    """Safely read an optional integer column from a ``sqlite3.Row``.

    Returns ``default`` if ``col`` does not exist in legacy schemas or is ``NULL``.
    """
    if col not in row.keys():
        return default
    val = row[col]
    return int(val) if val is not None else default


def row_str(row: sqlite3.Row, col: str, default: str = "") -> str:
    """Safely read an optional text column from a ``sqlite3.Row``.

    Returns ``default`` if ``col`` does not exist in legacy schemas or is ``NULL``.
    """
    if col not in row.keys():
        return default
    val = row[col]
    return str(val) if val is not None else default


def load_from_ledger(
    ledger_path: Path,
    harness: str,
    status_filter: str,
    conv_filter: Optional[str],
    since_dt: Optional[datetime],
    until_dt: Optional[datetime],
    tier: str,
    custom_rates: Optional[RateSpec],
    local_tz: timezone,
    catalog: PricingCatalog,
    workspace_filter: Optional[str] = None,
) -> List[SessionReport]:
    """Read and aggregate sessions/turns from ``ledger.sqlite`` in read-only mode.

    Example:
        >>> catalog = load_pricing_catalog()
        >>> reports = load_from_ledger(resolve_ledger_path(), "all", "active", None, None, None, "auto", None, timezone.utc, catalog)
    """
    conn = sqlite3.connect(f"{ledger_path.resolve().as_uri()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        sessions_rows = conn.execute("SELECT * FROM sessions").fetchall()
        by_key: Dict[str, sqlite3.Row] = {str(r["session_key"]): r for r in sessions_rows}

        selected_keys: Optional[set[str]] = None
        if conv_filter:
            selected_keys = set()
            queue = [conv_filter]
            seen_cids = {conv_filter}
            while queue:
                cid = queue.pop(0)
                for r in sessions_rows:
                    if r["conversation_id"] == cid:
                        selected_keys.add(str(r["session_key"]))
                    if r["parent_id"] == cid and r["conversation_id"] not in seen_cids:
                        seen_cids.add(str(r["conversation_id"]))
                        queue.append(str(r["conversation_id"]))

        reports_map: Dict[str, SessionReport] = {}
        since_ms = int(since_dt.timestamp() * 1000) if since_dt else None
        until_ms = int(until_dt.timestamp() * 1000) if until_dt else None

        query = "SELECT * FROM turns WHERE 1=1"
        params: List[int] = []
        if since_ms is not None:
            query += " AND ts_ms >= ?"
            params.append(since_ms)
        if until_ms is not None:
            query += " AND ts_ms <= ?"
            params.append(until_ms)
        query += " ORDER BY ts_ms ASC"

        for t in conn.execute(query, params):
            if row_int(t, "is_synthetic", 0) == 1 or t["model"] == "<synthetic>":
                continue
            s_key = str(t["session_key"])
            s_row = by_key.get(s_key)
            if not s_row:
                continue
            if selected_keys is not None and s_key not in selected_keys:
                continue
            if harness != "all" and s_row["harness"] != harness:
                continue
            st = str(s_row["status"])
            if status_filter == "active" and st != "active":
                continue
            if status_filter == "deleted" and st not in ("deleted", "archived"):
                continue
            ws = row_str(s_row, "workspace", "")
            if workspace_filter and ws != workspace_filter:
                continue

            rep = reports_map.get(s_key)
            if rep is None:
                raw_models = row_str(s_row, "models_json", "[]") or "[]"
                try:
                    parsed_models = [str(m) for m in json.loads(raw_models) if m]
                except ValueError:
                    parsed_models = []
                rep = SessionReport(
                    session_key=s_key,
                    harness=str(s_row["harness"]),
                    conversation_id=str(s_row["conversation_id"]),
                    role=str(s_row["role"]),
                    status=st,
                    telemetry_mode=row_str(s_row, "telemetry_mode", "full") or "full",
                    workspace=ws,
                    title=str(s_row["title"] or s_row["conversation_id"][:8]),
                    parent_id=str(s_row["parent_id"]),
                    models_used=parsed_models,
                    model_switches=row_int(s_row, "model_switches", 0),
                )
                reports_map[s_key] = rep

            inp = int(t["input_tokens"])
            cw_total = int(t["cache_write_tokens"])
            cw5m = row_int(t, "cache_write_5m_tokens", 0)
            cw1h = row_int(t, "cache_write_1h_tokens", 0)
            if cw5m + cw1h == 0 and cw_total > 0:
                cw5m = cw_total
            elif cw_total > cw5m + cw1h:
                cw5m += cw_total - (cw5m + cw1h)

            cr = int(t["cache_read_tokens"])
            out = int(t["output_tokens"])
            thinking = row_int(t, "thinking_tokens", 0)
            model = str(t["model"])
            rates = resolve_rates(
                model,
                tier,
                custom_rates,
                catalog,
                total_context_tokens=inp + cw5m + cw1h + cr,
                inference_geo=row_str(t, "inference_geo", ""),
                service_tier=row_str(t, "service_tier", ""),
            )
            rep.totals.add(inp, cw5m, cw1h, cr, out, thinking, rates, cw_total=cw_total)
            mc = rep.by_model.setdefault(model, TokenCounts())
            mc.add(inp, cw5m, cw1h, cr, out, thinking, rates, cw_total=cw_total)
            if model != "unknown" and model not in rep.models_used:
                rep.models_used.append(model)

            dt = datetime.fromtimestamp(float(t["ts_ms"]) / 1000.0, tz=timezone.utc).astimezone(local_tz)
            if rep.first_ts is None or dt < rep.first_ts:
                rep.first_ts = dt
            if rep.last_ts is None or dt > rep.last_ts:
                rep.last_ts = dt

        return list(reports_map.values())
    finally:
        conn.close()


def render_markdown(reports: List[SessionReport], tz_label: str, plan_usd: float = 0.0) -> str:
    """Format multi-agent reports as Markdown tables."""
    lines: List[str] = []
    grand = TokenCounts()
    model_totals: Dict[str, TokenCounts] = {}
    harness_totals: Dict[str, TokenCounts] = {}

    for rep in reports:
        grand.turns += rep.totals.turns
        grand.input_tokens += rep.totals.input_tokens
        grand.cache_write_tokens += rep.totals.cache_write_tokens
        grand.cache_write_5m_tokens += rep.totals.cache_write_5m_tokens
        grand.cache_write_1h_tokens += rep.totals.cache_write_1h_tokens
        grand.cache_read_tokens += rep.totals.cache_read_tokens
        grand.output_tokens += rep.totals.output_tokens
        grand.thinking_tokens += rep.totals.thinking_tokens
        grand.cost_with_cache += rep.totals.cost_with_cache
        grand.cost_without_cache += rep.totals.cost_without_cache

        ht = harness_totals.setdefault(rep.harness, TokenCounts())
        ht.turns += rep.totals.turns
        ht.input_tokens += rep.totals.input_tokens
        ht.cache_write_tokens += rep.totals.cache_write_tokens
        ht.cache_write_5m_tokens += rep.totals.cache_write_5m_tokens
        ht.cache_write_1h_tokens += rep.totals.cache_write_1h_tokens
        ht.cache_read_tokens += rep.totals.cache_read_tokens
        ht.output_tokens += rep.totals.output_tokens
        ht.thinking_tokens += rep.totals.thinking_tokens
        ht.cost_with_cache += rep.totals.cost_with_cache
        ht.cost_without_cache += rep.totals.cost_without_cache

        for model, mc in rep.by_model.items():
            agg = model_totals.setdefault(model, TokenCounts())
            agg.turns += mc.turns
            agg.input_tokens += mc.input_tokens
            agg.cache_write_tokens += mc.cache_write_tokens
            agg.cache_write_5m_tokens += mc.cache_write_5m_tokens
            agg.cache_write_1h_tokens += mc.cache_write_1h_tokens
            agg.cache_read_tokens += mc.cache_read_tokens
            agg.output_tokens += mc.output_tokens
            agg.thinking_tokens += mc.thinking_tokens
            agg.cost_with_cache += mc.cost_with_cache
            agg.cost_without_cache += mc.cost_without_cache

    lines.append(f"## Token Pulse Ledger Report ({tz_label})")
    lines.append("")
    lines.append(
        f"- **Sessions:** {len(reports)} | **Turns:** {grand.turns:,} | "
        f"**Grand Total:** {grand.grand_total:,} tokens"
    )
    lines.append(
        f"- **Fresh Input:** {grand.input_tokens:,} | "
        f"**Cache Write:** {grand.cache_write_tokens:,} (5m: {grand.cache_write_5m_tokens:,}, 1h: {grand.cache_write_1h_tokens:,}) | "
        f"**Cache Read:** {grand.cache_read_tokens:,} ({grand.cache_hit_pct:.1f}% hit) | "
        f"**Output:** {grand.output_tokens:,} (thinking: {grand.thinking_tokens:,})"
    )
    lines.append(
        f"- **Direct API Cost:** ${grand.cost_with_cache:.4f} "
        f"(without KV cache: ${grand.cost_without_cache:.4f}; saved ${grand.cache_savings:.4f})"
    )
    if plan_usd > 0:
        first_all = min((r.first_ts for r in reports if r.first_ts), default=None)
        last_all = max((r.last_ts for r in reports if r.last_ts), default=None)
        window_days = max(1.0, (last_all - first_all).total_seconds() / 86400.0) if (first_all and last_all) else 30.0
        prorated = plan_usd * (window_days / 30.0)
        mult = grand.cost_with_cache / prorated if prorated > 0 else 0.0
        net = grand.cost_with_cache - prorated
        lines.append(
            f"- **vs ${plan_usd:.2f}/mo Plan ({window_days:.1f}d = ${prorated:.2f} prorated):** "
            f"{mult:.2f}x API value ({'saved' if net >= 0 else 'below'} ${abs(net):.2f})"
        )
    lines.append("")

    if harness_totals:
        lines.append("### By Coding Agent")
        lines.append("")
        lines.append("| Agent | Turns | Fresh In | Cache Write | Cache Read | Output | Grand Total | Hit % | Direct API |")
        lines.append("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for h, ht in sorted(harness_totals.items(), key=lambda kv: kv[1].grand_total, reverse=True):
            lines.append(
                f"| `{h}` | {ht.turns} | {ht.input_tokens:,} | {ht.cache_write_tokens:,} | "
                f"{ht.cache_read_tokens:,} | {ht.output_tokens:,} | {ht.grand_total:,} | "
                f"{ht.cache_hit_pct:.1f}% | ${ht.cost_with_cache:.4f} |"
            )
        lines.append("")

    lines.append("### By Session")
    lines.append("")
    lines.append("| Agent | State | Mode | Models | Session | Turns | Grand Total | Hit % | Direct API |")
    lines.append("| :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: |")
    for rep in sorted(reports, key=lambda r: r.totals.grand_total, reverse=True)[:40]:
        t = rep.totals
        label = f"{rep.title[:30]} (`{rep.conversation_id[:8]}`)"
        models_col = (
            f"{len(rep.by_model)} ({rep.model_switches} sw)"
            if len(rep.by_model) > 1
            else (next(iter(rep.by_model.keys()), "unknown")[:20])
        )
        hit_col = "—" if rep.telemetry_mode == "output_only" else f"{t.cache_hit_pct:.1f}%"
        lines.append(
            f"| {rep.harness} | {rep.status} | {rep.telemetry_mode} | {models_col} | {label} | {t.turns} | "
            f"{t.grand_total:,} | {hit_col} | ${t.cost_with_cache:.4f} |"
        )
    lines.append("")

    if model_totals:
        lines.append("### By Model")
        lines.append("")
        lines.append("| Model | Turns | Fresh In | Cache Write | Cache Read | Output | Grand Total | Hit % | Direct API |")
        lines.append("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for model, mc in sorted(model_totals.items(), key=lambda kv: kv[1].grand_total, reverse=True):
            lines.append(
                f"| `{model}` | {mc.turns} | {mc.input_tokens:,} | {mc.cache_write_tokens:,} | "
                f"{mc.cache_read_tokens:,} | {mc.output_tokens:,} | {mc.grand_total:,} | "
                f"{mc.cache_hit_pct:.1f}% | ${mc.cost_with_cache:.4f} |"
            )
        lines.append("")

    return "\n".join(lines)


def serialize_report(rep: SessionReport) -> Dict[str, object]:
    """Convert SessionReport to a JSON-serializable dict."""
    t = rep.totals
    return {
        "session_key": rep.session_key,
        "harness": rep.harness,
        "conversation_id": rep.conversation_id,
        "role": rep.role,
        "status": rep.status,
        "telemetry_mode": rep.telemetry_mode,
        "title": rep.title,
        "parent_id": rep.parent_id,
        "models_used": rep.models_used,
        "model_switches": rep.model_switches,
        "first_ts": rep.first_ts.isoformat() if rep.first_ts else None,
        "last_ts": rep.last_ts.isoformat() if rep.last_ts else None,
        "turns": t.turns,
        "input_tokens": t.input_tokens,
        "cache_write_tokens": t.cache_write_tokens,
        "cache_write_5m_tokens": t.cache_write_5m_tokens,
        "cache_write_1h_tokens": t.cache_write_1h_tokens,
        "cache_read_tokens": t.cache_read_tokens,
        "total_input_tokens": t.total_input,
        "output_tokens": t.output_tokens,
        "thinking_tokens": t.thinking_tokens,
        "grand_total_tokens": t.grand_total,
        "cache_hit_pct": round(t.cache_hit_pct, 2),
        "cost_with_cache_usd": round(t.cost_with_cache, 6),
        "cost_without_cache_usd": round(t.cost_without_cache, 6),
        "cache_savings_usd": round(t.cache_savings, 6),
        "by_model": {
            m: {
                "turns": mc.turns,
                "grand_total_tokens": mc.grand_total,
                "cost_with_cache_usd": round(mc.cost_with_cache, 6),
            }
            for m, mc in rep.by_model.items()
        },
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Analyze Token Pulse persistent multi-agent ledger.")
    parser.add_argument("--conversation", help="Filter to a conversation UUID and its child subagents.")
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
        help="Filter by lifecycle state (deleted includes archived).",
    )
    parser.add_argument("--workspace", help="Filter by workspace/repository name.")
    parser.add_argument("--hours", type=float, help="Include turns within the last N hours.")
    parser.add_argument("--today", action="store_true", help="Include turns since 00:00 local time.")
    parser.add_argument("--since", help="Start timestamp (ISO-8601).")
    parser.add_argument("--until", help="End timestamp (ISO-8601).")
    parser.add_argument("--tz-offset", help="Local timezone offset, e.g. +05:30.")
    parser.add_argument("--tier", choices=["auto", "mid-high", "light"], default="auto", help="Reference API pricing tier.")
    parser.add_argument("--rates", help="Custom per-1M rates as input,cache_read,output.")
    parser.add_argument("--plan-usd", type=float, default=0.0, help="Monthly subscription plan USD to compare Direct API spend against.")
    parser.add_argument("--format", choices=["markdown", "json"], default="markdown", help="Output format.")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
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

    custom_rates: Optional[RateSpec] = None
    if args.rates:
        parts = [float(x.strip()) for x in args.rates.split(",")]
        if len(parts) != 3:
            raise ValueError("--rates requires 3 floats: input,cache_read,output")
        custom_rates = {
            "input_per_m": parts[0],
            "cache_write_5m_per_m": round(parts[0] * 1.25, 4),
            "cache_write_1h_per_m": round(parts[0] * 2.0, 4),
            "cache_read_per_m": parts[1],
            "output_per_m": parts[2],
            "matched_model": "custom",
            "rate_source": "custom",
        }

    ledger_path = resolve_ledger_path()
    if not ledger_path.is_file():
        print(
            f"Ledger not found at {ledger_path}. Open the Token Pulse sidecar or run sync_hook.mjs once first.",
            file=sys.stderr,
        )
        return 1

    conv_filter = args.conversation.strip() if args.conversation else None
    if conv_filter and not UUID_RE.match(conv_filter):
        raise ValueError(f"Invalid conversation UUID: {conv_filter}")

    catalog = load_pricing_catalog()
    reports = load_from_ledger(
        ledger_path, args.harness, args.status, conv_filter,
        since_dt, until_dt, args.tier, custom_rates, local_tz, catalog,
        workspace_filter=args.workspace.strip() if args.workspace else None,
    )

    if args.format == "json":
        print(json.dumps({"timezone": str(local_tz), "pricing_verified_at": catalog["verified_at"], "sessions": [serialize_report(r) for r in reports]}, indent=2))
    else:
        print(render_markdown(reports, str(local_tz), plan_usd=args.plan_usd))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
