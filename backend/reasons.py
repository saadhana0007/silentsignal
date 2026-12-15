"""Plain-language alert reasons (explainability requirement).

Gemini only ever receives STRUCTURED cues (signal, cue label, seconds), the score
and PAINAD items — never images, audio or patient identity. If the key is missing,
the call fails, times out (4 s) or returns something unsafe (drug names / doses),
we fall back to a deterministic template sentence. The demo never blocks on this.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from typing import Literal, Optional

from .config import settings

log = logging.getLogger("silentsignal.reasons")

Lang = Literal["en", "ta", "hi"]
LANGS: tuple[Lang, ...] = ("en", "ta", "hi")
CHECKS = ("reposition", "assess pain relief", "check device or dressing")
GEMINI_TIMEOUT_S = 9.0  # stop waiting and use the template text (first call of a session can take ~7 s)
# Deadline sent to Google with each request. The API refuses anything under 10 s
# ("Minimum allowed deadline is 10s"), so this must not follow GEMINI_TIMEOUT_S down.
GEMINI_SERVER_DEADLINE_MS = 10_000

# --------------------------------------------------------------------------- translations
CUE_GLOSSARY: dict[str, dict[str, str]] = {
    "brow lowering": {"ta": "புருவம் சுருக்குதல்", "hi": "भौंहें सिकोड़ना"},
    "eye squeeze": {"ta": "கண் இறுக்குதல்", "hi": "आँखें भींचना"},
    "eyes held shut": {"ta": "கண்களை மூடியபடி", "hi": "आँखें बंद रखना"},
    "nose wrinkle": {"ta": "மூக்கு சுளித்தல்", "hi": "नाक सिकोड़ना"},
    "upper lip raise": {"ta": "மேல் உதடு உயர்த்துதல்", "hi": "ऊपरी होंठ उठाना"},
    "mouth stretch": {"ta": "வாய் நீட்டுதல்", "hi": "मुँह खिंचना"},
    "jaw open": {"ta": "வாய் திறந்தபடி", "hi": "मुँह खुला"},
    "moaning": {"ta": "முனகல்", "hi": "कराहना"},
    "crying/shouting": {"ta": "அழுகை/கத்துதல்", "hi": "रोना/चिल्लाना"},
    "restless left hand": {"ta": "இடது கை அமைதியின்மை", "hi": "बायाँ हाथ बेचैन"},
    "restless right hand": {"ta": "வலது கை அமைதியின்மை", "hi": "दायाँ हाथ बेचैन"},
    "guarding left arm": {"ta": "இடது கையைக் காத்தல்", "hi": "बाएँ हाथ का बचाव"},
    "guarding right arm": {"ta": "வலது கையைக் காத்தல்", "hi": "दाएँ हाथ का बचाव"},
    "restless upper body": {"ta": "மேல் உடல் அமைதியின்மை", "hi": "ऊपरी शरीर बेचैन"},
}
CHECK_TEXT: dict[str, dict[str, str]] = {
    "reposition": {"en": "reposition", "ta": "நிலையை மாற்றவும்", "hi": "करवट/स्थिति बदलें"},
    "assess pain relief": {"en": "assess pain relief", "ta": "வலி நிவாரணத்தை மதிப்பிடவும்", "hi": "दर्द-निवारण का आकलन करें"},
    "check device or dressing": {"en": "check device or dressing", "ta": "சாதனம் அல்லது கட்டை சரிபார்க்கவும்", "hi": "उपकरण या पट्टी जाँचें"},
}
FRAME = {
    "en": "Bed {bed}: likely pain {score}/10 — {cues}. Suggested check: {check}.",
    "ta": "படுக்கை {bed}: வலி இருக்கலாம் {score}/10 — {cues}. பரிந்துரை: {check}.",
    "hi": "बेड {bed}: संभावित दर्द {score}/10 — {cues}. सुझाई गई जाँच: {check}.",
}
DURATION = {"en": "for {n} s", "ta": "{n} வினாடி", "hi": "{n} सेकंड तक"}
NO_CUES = {"en": "combined signals above this patient's baseline", "ta": "அடிப்படையை விட உயர்ந்த சமிக்ஞைகள்", "hi": "आधार-स्तर से ऊपर संकेत"}
LANG_NAME = {"en": "English", "ta": "Tamil", "hi": "Hindi"}

# Anything that smells like prescribing or diagnosing is rejected — decision support, not
# orders. Checked in all three scripts: a Tamil/Hindi drug name must not slip through.
_UNSAFE = re.compile(
    r"\b(\d+\s?(mg|mcg|ml|µg)|dose|dosage|diagnos\w*|morphine|fentanyl|paracetamol|acetaminophen|ibuprofen|"
    r"oxycodone|tramadol|codeine|diclofenac|ketorolac|opioid\w*|analgesic\w*)\b"
    # Hindi (Devanagari): morphine, paracetamol, ibuprofen, tramadol, fentanyl, dose, milligram, diagnosis
    r"|मॉर्फिन|मार्फिन|पैरासिटामोल|पेरासिटामोल|आइबुप्रोफेन|ट्रामाडोल|फेंटानिल|खुराक|मिलीग्राम|निदान"
    # Tamil: morphine, paracetamol, ibuprofen, tramadol, fentanyl, milligram, dose (மருந்தளவு), diagnosis (நோயறிதல்)
    r"|மார்பின்|பாராசிட்டமால்|பாரசிட்டமால்|ஐபுப்ரோஃபென்|டிராமடோல்|ஃபென்டானில்|மில்லிகிராம்|மி\.கி|மருந்தளவு|நோயறி",
    re.IGNORECASE,
)


def is_unsafe(text: str) -> bool:
    return bool(_UNSAFE.search(text))


def _tr(cue: str, lang: Lang) -> str:
    return cue if lang == "en" else CUE_GLOSSARY.get(cue, {}).get(lang, cue)


# --------------------------------------------------------------------------- rules
def suggested_check(cues: list[dict], painad: dict) -> str:
    """Rule-based next check, from the cues that fired (never a drug or a diagnosis)."""
    motion = [c["cue"] for c in cues if c["signal"] == "motion"]
    if any("guarding" in m for m in motion):
        return "check device or dressing"
    if painad.get("face", 0) >= 2:
        return "assess pain relief"
    if any("restless" in m for m in motion):
        return "reposition"
    return "assess pain relief"


def cue_phrase(cues: list[dict], lang: Lang = "en") -> str:
    """'brow lowering + eye squeeze for 40 s, moaning, restless left hand'."""
    face = [c for c in cues if c["signal"] == "face"]
    parts: list[str] = []
    if face:
        secs = int(round(max(c["seconds"] for c in face)))
        parts.append(" + ".join(_tr(c["cue"], lang) for c in face[:3]) + " " + DURATION[lang].format(n=secs))
    parts += [_tr(c["cue"], lang) for c in cues if c["signal"] == "voice"][:1]
    parts += [_tr(c["cue"], lang) for c in cues if c["signal"] == "motion"][:2]
    return ", ".join(parts) if parts else NO_CUES[lang]


def template_reason(bed_id: str, score: float, cues: list[dict], painad: dict, lang: Lang = "en",
                    check: Optional[str] = None) -> tuple[str, str]:
    check = check or suggested_check(cues, painad)
    text = FRAME[lang].format(bed=bed_id, score=round(score), cues=cue_phrase(cues, lang), check=CHECK_TEXT[check][lang])
    return text, check


# --------------------------------------------------------------------------- gemini
_client = None

# One call per alert returns all three languages and ONE suggested check, so the English,
# Tamil and Hindi cards always agree. The schema is enforced by the API (structured output).
REASONS_SCHEMA = {
    "type": "object",
    "properties": {
        "check": {"type": "string", "enum": list(CHECKS)},
        "en": {"type": "string"},
        "ta": {"type": "string"},
        "hi": {"type": "string"},
    },
    "required": ["check", "en", "ta", "hi"],
}


def _gemini():
    global _client
    if not settings.gemini_api_key:
        return None
    if _client is None:
        from google import genai
        from google.genai import types

        _client = genai.Client(
            api_key=settings.gemini_api_key,
            http_options=types.HttpOptions(timeout=GEMINI_SERVER_DEADLINE_MS),
        )
    return _client


def _thinking(model: str):
    """Keep "thinking" off or minimal: one sentence doesn't need it, and on 2.5-flash thinking
    tokens count against max_output_tokens, which can cut the reply off or empty it."""
    from google.genai import types

    m = model.lower()
    if "2.5-flash" in m:
        return types.ThinkingConfig(thinking_budget=0)
    if m.startswith("gemini-3"):
        return types.ThinkingConfig(thinking_level=types.ThinkingLevel.LOW)
    return None  # e.g. 2.5-pro can't disable thinking; the token budget below leaves room


def reasons_prompt(bed_id: str, score: float, cues: list[dict], painad: dict) -> str:
    facts = {"bed": bed_id, "discomfort_score_0_10": round(score, 1), "painad_partial_items": painad, "cues": cues}
    return (
        "You write the alert text a hospital nurse sees about a NON-VERBAL patient, from automated "
        "decision-support signals (face, voice, movement cues with how many seconds each lasted).\n"
        "Rules:\n"
        "- ONE short sentence per language, max 30 words, starting with the bed number.\n"
        "- Mention only cues listed below, with their durations; invent nothing.\n"
        "- Say 'likely pain' or 'possible discomfort', never a diagnosis or cause.\n"
        "- No drug names, doses or treatment orders.\n"
        f"- Choose ONE suggested check from exactly {list(CHECKS)} and end each sentence with it.\n"
        "- en = English, ta = Tamil (Tamil script), hi = Hindi (Devanagari). Same meaning in all three.\n\n"
        f"Signals: {json.dumps(facts, ensure_ascii=False)}"
    )


async def _ask_gemini(prompt: str, *, max_tokens: int, schema: Optional[dict] = None) -> Optional[str]:
    client = _gemini()
    if client is None:
        return None
    from google.genai import types

    cfg = types.GenerateContentConfig(
        temperature=0.2,
        max_output_tokens=max_tokens,
        response_mime_type="application/json" if schema else None,
        response_json_schema=schema,
        thinking_config=_thinking(settings.gemini_model),
    )
    try:
        resp = await asyncio.wait_for(
            client.aio.models.generate_content(model=settings.gemini_model, contents=prompt, config=cfg),
            timeout=GEMINI_TIMEOUT_S,
        )
        return (resp.text or "").strip() or None
    except Exception as exc:  # network, quota, timeout, bad model name… never crash the demo
        detail = str(getattr(exc, "message", "") or "")[:160]  # API's reason (never contains the key)
        log.warning("Gemini call failed (%s %s %s); using fallback",
                    type(exc).__name__, getattr(exc, "code", ""), detail)
        return None


def _clean(text: object) -> Optional[str]:
    """A usable sentence, or None (empty, too long, or prescribing/diagnosing)."""
    s = " ".join(str(text or "").split())
    if not s or len(s) > 300 or is_unsafe(s):
        return None
    return s


async def generate_reasons(
    bed_id: str, score: float, cues: list[dict], painad: dict
) -> tuple[dict[str, str], str, dict[str, str]]:
    """Returns (reasons by lang, suggested check, source by lang: 'gemini' | 'template').

    Each language falls back to its template on its own, so one bad translation never
    discards the others. If Gemini's check isn't one of ours, the rule-based check is used
    and the templates (which name that check) are kept for consistency."""
    templates = {lang: template_reason(bed_id, score, cues, painad, lang)[0] for lang in LANGS}
    rule_check = suggested_check(cues, painad)
    all_template = (templates, rule_check, {lang: "template" for lang in LANGS})

    raw = await _ask_gemini(reasons_prompt(bed_id, score, cues, painad), max_tokens=1024, schema=REASONS_SCHEMA)
    if not raw:
        return all_template
    try:
        data = json.loads(raw)
        check = str(data.get("check", "")).strip().lower()
    except (ValueError, TypeError, AttributeError):
        return all_template
    if check not in CHECKS:
        return all_template

    reasons: dict[str, str] = {}
    sources: dict[str, str] = {}
    for lang in LANGS:
        s = _clean(data.get(lang))
        reasons[lang] = s or template_reason(bed_id, score, cues, painad, lang, check=check)[0]
        sources[lang] = "gemini" if s else "template"
    return reasons, check, sources


# --------------------------------------------------------------------------- shift summary
SUMMARY_FRAME = {
    "en": ("{bed}: over the last {hours} h, mean discomfort {mean}/10 (peak {peak}/10). "
           "{alerts} alert(s): {confirmed} confirmed, {dismissed} dismissed, {open} open. "
           "Most frequent cues: {cues}. Breathing and consolability were not measured: please assess at rounds. "
           "Decision support only."),
    "ta": ("{bed}: கடந்த {hours} மணி நேரத்தில் சராசரி அசௌகரியம் {mean}/10 (அதிகபட்சம் {peak}/10). "
           "{alerts} எச்சரிக்கை(கள்): {confirmed} உறுதிசெய்யப்பட்டது, {dismissed} நிராகரிக்கப்பட்டது, {open} திறந்துள்ளது. "
           "அடிக்கடி தோன்றிய அறிகுறிகள்: {cues}. சுவாசம் மற்றும் ஆறுதல்படுத்தும் தன்மை அளவிடப்படவில்லை: சுற்றின்போது மதிப்பிடவும். "
           "முடிவெடுக்க உதவி மட்டுமே."),
    "hi": ("{bed}: पिछले {hours} घंटों में औसत असुविधा {mean}/10 (अधिकतम {peak}/10). "
           "{alerts} अलर्ट: {confirmed} पुष्टि, {dismissed} ख़ारिज, {open} खुले. "
           "सबसे आम संकेत: {cues}. साँस और सांत्वना-योग्यता नहीं मापी गई: राउंड पर आकलन करें. "
           "केवल निर्णय-सहायता."),
}
BED_WORD = {"en": "Bed {id}", "ta": "படுக்கை {id}", "hi": "बेड {id}"}
NONE_WORD = {"en": "none", "ta": "இல்லை", "hi": "कोई नहीं"}


def template_shift_summary(bed_id: str, stats: dict, lang: Lang = "en") -> str:
    hours = stats["hours"]
    return SUMMARY_FRAME[lang].format(
        bed=BED_WORD[lang].format(id=bed_id),
        hours=int(hours) if float(hours).is_integer() else hours,
        mean=stats["mean_score"], peak=stats["peak_score"], alerts=stats["alerts"],
        confirmed=stats["confirmed"], dismissed=stats["dismissed"], open=stats["open"],
        cues=", ".join(_tr(c, lang) for c in stats["top_cues"]) or NONE_WORD[lang],
    )


async def generate_shift_summary(bed_id: str, stats: dict, lang: Lang = "en") -> tuple[str, str]:
    """Gemini gets the bed number and statistics only: no name, age or condition."""
    fallback = template_shift_summary(bed_id, stats, lang)
    prompt = (
        "Write a 3-4 sentence handover summary for ward rounds about a non-verbal patient, from "
        "automated decision-support statistics below. Describe trends, alerts and nurse actions only. "
        "State ONLY what the numbers show. Never describe care, observations, treatment or nurse "
        "actions that are not in the statistics; if there were no nurse actions, say none were recorded. "
        "No diagnosis, no drug names or doses. Mention that breathing and consolability were not measured. "
        f"Write in {LANG_NAME[lang]}. Plain text, no markdown.\n\n"
        f"Stats: {json.dumps({'bed': bed_id, **stats}, ensure_ascii=False)}"
    )
    text = await _ask_gemini(prompt, max_tokens=1024)
    if not text or is_unsafe(text) or len(text) > 1500:
        return fallback, "template"
    return text, "gemini"
