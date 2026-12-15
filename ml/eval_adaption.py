"""Score the deployed Adaption model on the held-out examples, against the plain rules.

    python -m ml.eval_adaption                 # uses ADAPTION_* from .env, ml/artifacts/adaption/val.jsonl
    python -m ml.eval_adaption --limit 50      # quicker

Sends each example's prompt exactly as the live server would and compares the model's level with
the right answer. Calls that fail or come back unusable count as "fallback" (the live server would
use the rules for those).
"""
from __future__ import annotations

import argparse
import json
import re
import time
from collections import Counter
from pathlib import Path

from backend.config import settings
from backend.model_adapter import SYSTEM_PROMPT, AdaptionModel, RulesModel, parse_answer

VAL = Path(__file__).resolve().parent / "artifacts" / "adaption" / "val.jsonl"
LEVELS = ("none", "mild", "strong")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--file", type=Path, default=VAL)
    p.add_argument("--limit", type=int, default=0, help="only the first N examples")
    a = p.parse_args()
    if not (settings.adaption_endpoint and settings.adaption_model):
        raise SystemExit("Set ADAPTION_ENDPOINT, ADAPTION_API_KEY and ADAPTION_MODEL in .env first.")

    rows = [json.loads(line) for line in open(a.file, encoding="utf-8")]
    rows = rows[: a.limit] if a.limit else rows
    model = AdaptionModel(settings.adaption_endpoint, settings.adaption_api_key, settings.adaption_model,
                          timeout_s=max(settings.adaption_timeout_s, 15))
    rules = RulesModel()
    hits = {"model": 0, "rules": 0}
    confusion: Counter = Counter()
    fallbacks, times = 0, []
    for i, r in enumerate(rows, 1):
        user, want = r["messages"][1]["content"], json.loads(r["messages"][2]["content"])["level"]
        assert r["messages"][0]["content"] == SYSTEM_PROMPT, "val file was built with a different prompt"
        fused = float(re.search(r"fused_score=([\d.]+)", user).group(1))  # type: ignore[union-attr]
        t0 = time.perf_counter()
        try:
            got = model._ask_chat_text(user)
        except Exception as exc:  # noqa: BLE001
            got = None
            if i == 1:
                print(f"first call failed: {type(exc).__name__}: {exc}")
        times.append(time.perf_counter() - t0)
        if got is None:
            fallbacks += 1
            level = rules.confirm_pain_level({"fused_score": fused})["level"]
        else:
            level = got["level"]
        hits["model"] += level == want
        hits["rules"] += rules.confirm_pain_level({"fused_score": fused})["level"] == want
        confusion[(want, level)] += 1
        if i % 25 == 0:
            print(f"  {i}/{len(rows)}  model {hits['model'] / i:.0%}  rules {hits['rules'] / i:.0%}")

    n = len(rows)
    times.sort()
    print(f"\nAdaption model: {hits['model']}/{n} = {hits['model'] / n:.1%}   (fallbacks: {fallbacks})")
    print(f"Plain rules:    {hits['rules']}/{n} = {hits['rules'] / n:.1%}")
    print(f"Answer time: median {times[n // 2]:.2f}s, slowest {times[-1]:.2f}s "
          f"(live limit ADAPTION_TIMEOUT_S={settings.adaption_timeout_s:g}s)")
    print("\nright answer → model said")
    print("          " + "".join(f"{lv:>8}" for lv in LEVELS))
    for want in LEVELS:
        print(f"{want:>8}  " + "".join(f"{confusion[(want, lv)]:>8}" for lv in LEVELS))


if __name__ == "__main__":
    main()
