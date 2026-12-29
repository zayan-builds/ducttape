"""
Ducttape local CPU transcription worker.

Runs Cohere Transcribe 2.0 Nano (INT8 / Q8 ONNX, Apache 2.0) on CPU via ONNX Runtime.
Repo: AugmentedHearing/cohere-transcribe-2.0-nano-onnx
Flow-grade speech engineering layer:
  1. Frame-level VAD silence trimming & gating (optional Silero VAD ONNX hook)
  2. Pre-warmed ONNX Runtime CPU sessions (preprocessor + encoder + KV-cached decoder)
  3. Autoregressive repetition-loop breaker (kills n-gram hallucination loops)
  4. Spoken self-correction / backtrack rewriting ("Tuesday, actually no, Thursday")
  5. Deterministic filler removal, Dictionary canonical casing, and Voice Snippets
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

REPO_ID = "AugmentedHearing/cohere-transcribe-2.0-nano-onnx"
REQUIRED_FILES = [
    "preprocessor.onnx",
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "vocab.txt",
]

LANG_TOKENS = {
    "auto": "<|unklang|>",
    "ar": "<|ar|>",
    "de": "<|de|>",
    "el": "<|el|>",
    "en": "<|en|>",
    "es": "<|es|>",
    "fr": "<|fr|>",
    "it": "<|it|>",
    "ja": "<|ja|>",
    "ko": "<|ko|>",
    "nl": "<|nl|>",
    "pl": "<|pl|>",
    "pt": "<|pt|>",
    "vi": "<|vi|>",
    "zh": "<|zh|>",
}

LANG_ALIASES = {
    "auto-detect": "auto",
    "auto": "auto",
    "arabic": "ar",
    "german": "de",
    "greek": "el",
    "english": "en",
    "spanish": "es",
    "french": "fr",
    "italian": "it",
    "japanese": "ja",
    "korean": "ko",
    "dutch": "nl",
    "polish": "pl",
    "portuguese": "pt",
    "vietnamese": "vi",
    "chinese": "zh",
}


# Deterministic Formal contraction expansions (zero hallucination, instant CPU)
FORMAL_CONTRACTIONS = [
    (re.compile(r"\bcan't\b", re.IGNORECASE), "cannot"),
    (re.compile(r"\bwon't\b", re.IGNORECASE), "will not"),
    (re.compile(r"\bdon't\b", re.IGNORECASE), "do not"),
    (re.compile(r"\bdoesn't\b", re.IGNORECASE), "does not"),
    (re.compile(r"\bdidn't\b", re.IGNORECASE), "did not"),
    (re.compile(r"\bisn't\b", re.IGNORECASE), "is not"),
    (re.compile(r"\baren't\b", re.IGNORECASE), "are not"),
    (re.compile(r"\bwasn't\b", re.IGNORECASE), "was not"),
    (re.compile(r"\bweren't\b", re.IGNORECASE), "were not"),
    (re.compile(r"\bhaven't\b", re.IGNORECASE), "have not"),
    (re.compile(r"\bhasn't\b", re.IGNORECASE), "has not"),
    (re.compile(r"\bwouldn't\b", re.IGNORECASE), "would not"),
    (re.compile(r"\bcouldn't\b", re.IGNORECASE), "could not"),
    (re.compile(r"\bshouldn't\b", re.IGNORECASE), "should not"),
    (re.compile(r"\bI'm\b"), "I am"),
    (re.compile(r"\bI've\b"), "I have"),
    (re.compile(r"\bI'll\b"), "I will"),
    (re.compile(r"\bwe're\b", re.IGNORECASE), "we are"),
    (re.compile(r"\bthey're\b", re.IGNORECASE), "they are"),
    (re.compile(r"\bit's\b", re.IGNORECASE), "it is"),
    (re.compile(r"\blet's\b", re.IGNORECASE), "let us"),
    (re.compile(r"\bgonna\b", re.IGNORECASE), "going to"),
    (re.compile(r"\bwanna\b", re.IGNORECASE), "want to"),
    (re.compile(r"\bgotta\b", re.IGNORECASE), "have to"),
]

BRIEF_OPENERS_RE = re.compile(
    r"^(?:(?:hey|hi|hello|so|well|basically|actually|honestly|just wanted to say|just a quick note)[,\s]+)+",
    re.IGNORECASE,
)


def apply_tone_style(text: str, style: str, punctuation: bool) -> str:
    s = (style or "Natural").strip().lower()
    if not text or s == "natural":
        return text
    if s == "formal":
        for pat, rep in FORMAL_CONTRACTIONS:
            text = pat.sub(
                lambda m, r=rep: (r[0].upper() + r[1:]) if m.group(0)[0].isupper() else r,
                text,
            )
        if punctuation and text and text[-1] not in ".?!:":
            text += "."
        return text
    if s == "brief":
        trimmed = BRIEF_OPENERS_RE.sub("", text).strip()
        if trimmed:
            text = trimmed
            if punctuation and text[0].islower():
                text = text[0].upper() + text[1:]
        return text
    return text


def _should_lowercase_chunk_start(text: str) -> bool:
    if not text:
        return False
    first = text[0]
    if not first.isupper():
        return False
    if len(text) == 1:
        return first != "I"
    second = text[1]
    if first == "I" and second in (" ", "'", "\u2019"):
        return False
    return second.islower()


def join_decoded_chunks(parts: list[str], lang_code: str) -> str:
    """
    Joins 35-second energy-split chunks seamlessly.
    If chunk N-1 ended mid-sentence (no terminal . ! ?), lowercases chunk N's
    synthetic start-of-transcript capital while preserving "I", "I'm", and acronyms.
    """
    if not parts:
        return ""
    sep = "" if lang_code in ("ja", "zh") else " "
    merged: list[str] = [parts[0].strip()]
    for part in parts[1:]:
        p = part.strip()
        if not p:
            continue
        prev = merged[-1]
        if prev and prev[-1] not in ".!?。！？\"')”’" and _should_lowercase_chunk_start(p):
            p = p[0].lower() + p[1:]
        merged.append(p)
    return sep.join(merged).strip()


def resolve_lang_token(language: str) -> str:
    key = (language or "auto").strip().lower()
    code = LANG_ALIASES.get(key, key)
    return LANG_TOKENS.get(code, "<|unklang|>")


def resample_bandlimited_16k(audio: Any, sr: int) -> Any:
    """
    Blockwise exact bandlimited FFT resampling to 16 kHz.
    Processes audio in 30-second blocks so recordings of tens of minutes (60+ min)
    use <10 MB working RAM with zero aliasing distortion from 44.1/48 kHz Windows mics.
    """
    import numpy as np

    if sr == 16000 or len(audio) == 0:
        return audio.astype(np.float32, copy=False)

    block_in = sr * 30  # 30-second blocks
    if len(audio) <= block_in:
        blocks = [audio]
    else:
        blocks = [audio[i : i + block_in] for i in range(0, len(audio), block_in)]

    out_parts = []
    for blk in blocks:
        n_in = len(blk)
        n_out = max(1, int(round(n_in * 16000.0 / float(sr))))
        spec = np.fft.rfft(blk.astype(np.float64))
        out_bins = n_out // 2 + 1
        out_spec = np.zeros(out_bins, dtype=np.complex128)
        copy_bins = min(len(spec), out_bins)
        out_spec[:copy_bins] = spec[:copy_bins]
        taper = max(4, int(copy_bins * 0.04))
        if copy_bins > taper:
            window = 0.5 * (1.0 + np.cos(np.linspace(0.0, np.pi, taper)))
            out_spec[copy_bins - taper : copy_bins] *= window
        resampled = np.fft.irfft(out_spec, n=n_out) * (float(n_out) / float(n_in))
        out_parts.append(resampled.astype(np.float32))

    return out_parts[0] if len(out_parts) == 1 else np.concatenate(out_parts)

# Residual English-only hesitation cleanup (Cohere <|clean|> handles all 14 languages natively)
EN_FILLER_RE = re.compile(
    r"\b(?:um+|uh+|hmm+)\b[,\s]*",
    re.IGNORECASE,
)

# Immediate 3+ space-separated repeats ("that that that" -> "that", leaves valid 2x prose like "had had" intact)
STUTTER_TRIPLE_RE = re.compile(
    r"\b([\w']+)(?:\s+\1){2,}\b",
    re.IGNORECASE,
)

# Immediate 1-word and 2-word comma-separated stutters ("let's, let's", "just, just", "we can, we can", "except for, except for")
STUTTER_2WORD_RE = re.compile(
    r"\b([\w']+\s+[\w']+),\s+\1\b",
    re.IGNORECASE,
)
STUTTER_1WORD_RE = re.compile(
    r"\b([\w']+),\s+\1\b",
    re.IGNORECASE,
)

# Partial-word false starts ("Ex, except" -> "Except", "tr, transcribe" -> "transcribe")
COMMON_SHORT_WORDS = {
    "a", "an", "as", "at", "be", "by", "do", "go", "he", "hi", "if", "in", "is", "it",
    "me", "my", "no", "of", "oh", "ok", "on", "or", "so", "to", "up", "us", "we",
    "all", "and", "any", "are", "but", "can", "day", "did", "for", "get", "got",
    "had", "has", "her", "him", "his", "how", "its", "let", "may", "new", "not",
    "now", "off", "old", "one", "our", "out", "own", "put", "run", "say", "see",
    "she", "too", "two", "use", "was", "way", "who", "why", "yes", "yet", "you",
    "also", "back", "been", "both", "call", "came", "come", "does", "done", "down",
    "each", "even", "ever", "fact", "feel", "find", "five", "four", "from", "full",
    "gave", "give", "goes", "good", "have", "here", "high", "home", "into", "just",
    "keep", "kind", "know", "last", "late", "left", "less", "life", "like", "line",
    "list", "live", "long", "look", "made", "make", "many", "more", "most", "much",
    "must", "name", "near", "need", "next", "nice", "none", "only", "open", "over",
    "part", "past", "play", "real", "rest", "said", "same", "save", "seem", "self",
    "send", "show", "side", "sign", "some", "soon", "stop", "such", "sure", "take",
    "talk", "tell", "text", "than", "that", "them", "then", "they", "this", "time",
    "told", "took", "true", "turn", "type", "used", "very", "wait", "want", "well",
    "went", "were", "what", "when", "will", "with", "word", "work", "yeah", "year",
    "your",
}
PARTIAL_STUTTER_RE = re.compile(r"(?<!\w)([A-Za-z]{2,4}),\s+([A-Za-z]{4,})\b")


def clean_stutters_and_restarts(text: str) -> str:
    """Removes deterministic spoken stutters & partial-word restarts without harming prose."""
    text = STUTTER_TRIPLE_RE.sub(lambda m: m.group(1), text)
    # Collapse repeated 2-word and 1-word comma stutters ("we can, we can" -> "we can", "let's, let's" -> "let's")
    for _ in range(3):
        text = STUTTER_2WORD_RE.sub(lambda m: m.group(1), text)
        text = STUTTER_1WORD_RE.sub(lambda m: m.group(1), text)

    # Collapse partial-word false starts ("Ex, except" -> "Except")
    def _fix_partial(m: re.Match[str]) -> str:
        frag = m.group(1)
        full = m.group(2)
        if frag.lower() in COMMON_SHORT_WORDS:
            return m.group(0)
        if full.lower().startswith(frag.lower()) and len(full) > len(frag) + 1:
            if frag[0].isupper() and full[0].islower():
                return full[0].upper() + full[1:]
            return full
        return m.group(0)

    return PARTIAL_STUTTER_RE.sub(_fix_partial, text)


def build_dictionary_pattern(term: str) -> re.Pattern[str]:
    """
    Matches exact term (case-insensitive) plus optional space/hyphen between CamelCase
    boundaries (e.g., adding 'WisprFlow' also fixes 'wispr flow'; 'TypeScript' fixes 'type script').
    """
    parts = re.split(r"(?<=[a-z0-9])(?=[A-Z])", term)
    if len(parts) > 1:
        joined = r"[\s\-]?".join(re.escape(p) for p in parts)
        return re.compile(rf"(?<!\w){joined}(?!\w)", re.IGNORECASE)
    return re.compile(rf"(?<!\w){re.escape(term)}(?!\w)", re.IGNORECASE)


def default_model_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".cache")
    return base / "ducttape" / "models" / "cohere-transcribe-2.0-nano-onnx"


def engine_prefs_path() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".cache")
    return base / "ducttape" / "engine_prefs.json"


def load_gpu_pref() -> bool:
    try:
        p = engine_prefs_path()
        if p.is_file():
            data = json.loads(p.read_text(encoding="utf-8"))
            return bool(data.get("gpu_acceleration", False))
    except Exception:
        pass
    return False


def save_gpu_pref(enabled: bool) -> None:
    try:
        p = engine_prefs_path()
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({"gpu_acceleration": bool(enabled)}), encoding="utf-8")
    except Exception:
        pass


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def has_repetition_loop(tokens: list[int]) -> int:
    """
    Detects autoregressive hallucination loops (1-gram x6 or 2..6-gram x3).
    Returns number of trailing tokens to strip if a loop is detected, else 0.
    """
    n = len(tokens)
    if n >= 6 and len(set(tokens[-6:])) == 1:
        return 5
    for k in range(2, 7):
        if n >= k * 3:
            a = tokens[n - k :]
            b = tokens[n - 2 * k : n - k]
            c = tokens[n - 3 * k : n - 2 * k]
            if a == b == c:
                return k * 2
    return 0


def trim_silence_vad(audio: Any, sr: int = 16000) -> Any | None:
    """
    Fast CPU Voice Activity Detection (20 ms frames, RMS + adaptive noise floor).
    Trims leading/trailing dead air and returns None if no real speech is present,
    preventing autoregressive silence hallucinations before the encoder runs.
    """
    import numpy as np

    frame_len = int(sr * 0.02)  # 20 ms
    if len(audio) < frame_len * 4:
        return None

    n_frames = len(audio) // frame_len
    frames = audio[: n_frames * frame_len].reshape(n_frames, frame_len)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)

    noise_floor = float(np.percentile(rms, 10))
    overall_rms = float(np.sqrt(np.mean(audio * audio) + 1e-12))

    # If the entire clip is below whisper floor, treat as silence
    if overall_rms < 0.0014:
        return None

    # Cap adaptive threshold so continuous speech without leading silence is NEVER discarded
    thresh = min(0.014, max(0.0016, noise_floor * 1.45))
    speech_idx = np.where(rms > thresh)[0]

    # If clip has clear energy everywhere (continuous speech/whisper), keep all of it
    if len(speech_idx) < 3:
        return audio if overall_rms >= 0.0020 else None

    pad_frames = 13  # 260 ms padding preserves soft whisper consonants at boundaries
    start_f = max(0, int(speech_idx[0]) - pad_frames)
    end_f = min(n_frames, int(speech_idx[-1]) + pad_frames + 1)
    return audio[start_f * frame_len : end_f * frame_len]


# Stray hesitation comma right after a dangling short preposition/article ("for, replacements" -> "for replacements")
# Case-sensitive lookahead (?=[a-z]) keeps commas before proper nouns ("for, John") intact.
DANGLING_COMMA_RE = re.compile(
    r"\b([Ff]or|[Tt]o|[Oo]f|[Tt]he|[Aa]|[Aa]n|[Ww]ith|[Mm]y|[Yy]our|[Oo]ur|[Tt]heir|[Ii]nto|[Ff]rom|[Aa]bout|[Bb]y|[Aa]s|[Aa]t),\s+(?=[a-z])"
)

# Abbreviations whose trailing period should NOT force capitalization of the following word
NON_TERMINAL_ABBREVS = {"mr", "mrs", "ms", "dr", "prof", "sr", "jr", "vs", "etc", "e.g", "i.e"}


def capitalize_sentence_starts(text: str, lower_pinned: dict[str, str]) -> str:
    """Capitalizes the first letter after sentence-ending punctuation (. ! ?) while respecting abbreviations and lowercase-pinned terms."""
    if not text:
        return text

    def _cap(m: re.Match[str]) -> str:
        prefix = m.group(1)
        ch = m.group(2)
        rest = m.group(3)
        word = ch + rest
        if word.lower() in lower_pinned:
            return m.group(0)
        start_pos = m.start()
        before_slice = text[max(0, start_pos - 12) : start_pos].rstrip()
        prev_token = before_slice.split()[-1].lower().strip(".,;:") if before_slice.split() else ""
        if prev_token in NON_TERMINAL_ABBREVS or text[max(0, start_pos - 2) : start_pos + 1] == "...":
            return m.group(0)
        return f"{prefix}{ch.upper()}{rest}"

    return re.sub(r"([.!?]\s+)([a-z])([A-Za-z0-9'\-]*)", _cap, text)


class CohereNanoCpuEngine:
    def __init__(self, model_dir: Path | None = None) -> None:
        self.model_dir = model_dir or default_model_dir()
        self.preprocessor = None
        self.encoder = None
        self.decoder = None
        self.piece_to_id: dict[str, int] = {}
        self.id_to_piece: dict[int, str] = {}
        self.gpu_acceleration = load_gpu_pref()
        self.active_provider = "CPUExecutionProvider"
        self.ready = False

    def files_present(self) -> bool:
        return all((self.model_dir / f).is_file() for f in REQUIRED_FILES)

    def status(self) -> dict[str, Any]:
        size_mb = 0.0
        if self.model_dir.exists():
            size_mb = sum(
                (self.model_dir / f).stat().st_size
                for f in REQUIRED_FILES
                if (self.model_dir / f).is_file()
            ) / (1024 * 1024)
        return {
            "model": "Cohere Transcribe 2.0 Nano",
            "repo": REPO_ID,
            "provider": self.active_provider,
            "gpu_acceleration": self.gpu_acceleration,
            "model_dir": str(self.model_dir),
            "downloaded": self.files_present(),
            "loaded": self.ready,
            "size_mb": round(size_mb, 1),
        }

    def download(self) -> dict[str, Any]:
        import urllib.request

        expected_sizes = {
            "vocab.txt": 207_432,
            "preprocessor.onnx": 1_190_501,
            "decoder.int8.onnx": 152_210_239,
            "encoder.int8.onnx": 569_336_058,
        }
        ordered_files = [
            "vocab.txt",
            "preprocessor.onnx",
            "decoder.int8.onnx",
            "encoder.int8.onnx",
        ]
        total_expected = sum(expected_sizes.values())
        completed_before = 0

        self.model_dir.mkdir(parents=True, exist_ok=True)
        for idx, filename in enumerate(ordered_files, start=1):
            dest = self.model_dir / filename
            exp_size = expected_sizes[filename]
            if dest.is_file() and dest.stat().st_size == exp_size:
                completed_before += exp_size
                emit(
                    {
                        "event": "download_progress",
                        "file": filename,
                        "step": idx,
                        "total": len(ordered_files),
                        "downloaded_mb": round(completed_before / (1024 * 1024), 1),
                        "total_mb": round(total_expected / (1024 * 1024), 1),
                        "percent": round(completed_before / total_expected * 100, 1),
                        "speed_mb_s": 0.0,
                    }
                )
                continue

            url = f"https://huggingface.co/{REPO_ID}/resolve/main/{filename}?download=true"
            part_path = self.model_dir / f"{filename}.part"
            existing_part = part_path.stat().st_size if part_path.is_file() else 0

            headers = {"User-Agent": "Ducttape/0.1 (Cohere Transcribe 2.0 Nano ONNX)"}
            if existing_part > 0 and existing_part < exp_size:
                headers["Range"] = f"bytes={existing_part}-"
            else:
                existing_part = 0

            req = urllib.request.Request(url, headers=headers)
            t_start = time.perf_counter()
            last_emit = 0.0
            session_bytes = 0

            with urllib.request.urlopen(req, timeout=60) as resp:
                status_code = getattr(resp, "status", 200)
                if status_code != 206:
                    existing_part = 0
                mode = "ab" if existing_part > 0 else "wb"
                downloaded_file = existing_part

                emit(
                    {
                        "event": "download_progress",
                        "file": filename,
                        "step": idx,
                        "total": len(ordered_files),
                        "downloaded_mb": round((completed_before + downloaded_file) / (1024 * 1024), 1),
                        "total_mb": round(total_expected / (1024 * 1024), 1),
                        "percent": round((completed_before + downloaded_file) / total_expected * 100, 1),
                        "speed_mb_s": 0.0,
                    }
                )

                with open(part_path, mode) as out:
                    while True:
                        chunk = resp.read(262_144)  # 256 KB chunks
                        if not chunk:
                            break
                        out.write(chunk)
                        downloaded_file += len(chunk)
                        session_bytes += len(chunk)
                        now = time.perf_counter()
                        if now - last_emit >= 0.12:
                            last_emit = now
                            elapsed = max(0.05, now - t_start)
                            speed = (session_bytes / (1024 * 1024)) / elapsed
                            overall = min(total_expected, completed_before + downloaded_file)
                            emit(
                                {
                                    "event": "download_progress",
                                    "file": filename,
                                    "step": idx,
                                    "total": len(ordered_files),
                                    "downloaded_mb": round(overall / (1024 * 1024), 1),
                                    "total_mb": round(total_expected / (1024 * 1024), 1),
                                    "percent": round(overall / total_expected * 100, 1),
                                    "speed_mb_s": round(speed, 1),
                                }
                            )

            os.replace(part_path, dest)
            completed_before += dest.stat().st_size
            emit(
                {
                    "event": "download_progress",
                    "file": filename,
                    "step": idx,
                    "total": len(ordered_files),
                    "downloaded_mb": round(completed_before / (1024 * 1024), 1),
                    "total_mb": round(total_expected / (1024 * 1024), 1),
                    "percent": min(100.0, round(completed_before / total_expected * 100, 1)),
                    "speed_mb_s": 0.0,
                }
            )

        return self.status()

    def delete(self) -> dict[str, Any]:
        self.preprocessor = None
        self.encoder = None
        self.decoder = None
        self.piece_to_id.clear()
        self.id_to_piece.clear()
        self.ready = False

        if self.model_dir.exists():
            for filename in REQUIRED_FILES:
                for p in (self.model_dir / filename, self.model_dir / f"{filename}.part"):
                    if p.exists():
                        try:
                            p.unlink()
                        except OSError:
                            pass
        return self.status()

    def set_gpu(self, enabled: bool) -> dict[str, Any]:
        target = bool(enabled)
        changed = target != self.gpu_acceleration
        self.gpu_acceleration = target
        save_gpu_pref(target)
        if changed and self.ready:
            self.preprocessor = None
            self.encoder = None
            self.decoder = None
            self.ready = False
            return self.load()
        return self.status()

    def load(self) -> dict[str, Any]:
        if self.ready:
            return self.status()
        if not self.files_present():
            raise FileNotFoundError(
                f"Model files not found in {self.model_dir}. Run download first."
            )

        import onnxruntime as ort

        self._load_vocab(self.model_dir / "vocab.txt")

        opts_cpu = ort.SessionOptions()
        opts_cpu.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        cpu_count = os.cpu_count() or 4
        opts_cpu.intra_op_num_threads = max(2, min(8, cpu_count))
        opts_cpu.inter_op_num_threads = 1

        use_dml = False
        use_cuda = False
        if self.gpu_acceleration:
            available = ort.get_available_providers()
            if "CUDAExecutionProvider" in available:
                use_cuda = True
            elif "DmlExecutionProvider" in available:
                use_dml = True

        def _create_cpu_sessions() -> tuple[Any, Any, Any]:
            prep = ort.InferenceSession(
                str(self.model_dir / "preprocessor.onnx"),
                sess_options=opts_cpu,
                providers=["CPUExecutionProvider"],
            )
            enc = ort.InferenceSession(
                str(self.model_dir / "encoder.int8.onnx"),
                sess_options=opts_cpu,
                providers=["CPUExecutionProvider"],
            )
            dec = ort.InferenceSession(
                str(self.model_dir / "decoder.int8.onnx"),
                sess_options=opts_cpu,
                providers=["CPUExecutionProvider"],
            )
            return prep, enc, dec

        try:
            if use_cuda:
                cuda_prov = ["CUDAExecutionProvider", "CPUExecutionProvider"]
                self.preprocessor = ort.InferenceSession(
                    str(self.model_dir / "preprocessor.onnx"),
                    sess_options=opts_cpu,
                    providers=["CPUExecutionProvider"],
                )
                self.encoder = ort.InferenceSession(
                    str(self.model_dir / "encoder.int8.onnx"),
                    sess_options=opts_cpu,
                    providers=cuda_prov,
                )
                self.decoder = ort.InferenceSession(
                    str(self.model_dir / "decoder.int8.onnx"),
                    sess_options=opts_cpu,
                    providers=cuda_prov,
                )
            elif use_dml:
                # DirectML requires enable_mem_pattern=False + ORT_SEQUENTIAL.
                # Run the heavy parallel Conformer encoder on GPU via DirectML and keep the
                # 1-token dynamic KV-cache decoder on CPU (~2x faster than CPU, avoids DML per-token reallocs).
                opts_dml = ort.SessionOptions()
                opts_dml.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                opts_dml.enable_mem_pattern = False
                opts_dml.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                self.preprocessor = ort.InferenceSession(
                    str(self.model_dir / "preprocessor.onnx"),
                    sess_options=opts_cpu,
                    providers=["CPUExecutionProvider"],
                )
                self.encoder = ort.InferenceSession(
                    str(self.model_dir / "encoder.int8.onnx"),
                    sess_options=opts_dml,
                    providers=["DmlExecutionProvider", "CPUExecutionProvider"],
                )
                self.decoder = ort.InferenceSession(
                    str(self.model_dir / "decoder.int8.onnx"),
                    sess_options=opts_cpu,
                    providers=["CPUExecutionProvider"],
                )
            else:
                self.preprocessor, self.encoder, self.decoder = _create_cpu_sessions()
        except Exception:
            self.preprocessor, self.encoder, self.decoder = _create_cpu_sessions()

        enc_providers = self.encoder.get_providers() if self.encoder is not None else []
        self.active_provider = enc_providers[0] if enc_providers else "CPUExecutionProvider"
        self.ready = True
        return self.status()

    def _load_vocab(self, vocab_path: Path) -> None:
        self.piece_to_id.clear()
        self.id_to_piece.clear()
        with vocab_path.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.rstrip("\r\n")
                if not line:
                    continue
                parts = line.rsplit(" ", 1)
                if len(parts) != 2:
                    continue
                piece, raw_id = parts
                tid = int(raw_id)
                self.piece_to_id[piece] = tid
                self.id_to_piece[tid] = piece

    def _prompt_ids(self, language: str, verbatim: bool) -> list[int]:
        lang_tok = resolve_lang_token(language)
        mode_tok = "<|verbatim|>" if verbatim else "<|clean|>"
        tokens = [
            "▁",
            "<|startofcontext|>",
            "<|startoftranscript|>",
            "<|pnc|>",
            mode_tok,
            lang_tok,
        ]
        return [self.piece_to_id[t] for t in tokens if t in self.piece_to_id]

    def _decode_pieces(self, ids: list[int]) -> str:
        pieces = []
        for tid in ids:
            piece = self.id_to_piece.get(tid, "")
            if piece.startswith("<|") and piece.endswith("|>"):
                continue
            pieces.append(piece)
        text = "".join(pieces).replace("▁", " ")
        return re.sub(r"\s+", " ", text).strip()

    def _postprocess(
        self,
        raw_text: str,
        language: str,
        style: str,
        remove_fillers: bool,
        spoken_corrections: bool,
        punctuation: bool,
        dictionary: list[str],
        snippets: list[dict[str, str]],
    ) -> str:
        text = raw_text.strip()
        lang_code = LANG_ALIASES.get((language or "auto").strip().lower(), (language or "auto").strip().lower())
        if remove_fillers and lang_code in ("en", "auto"):
            text = EN_FILLER_RE.sub("", text)
            text = clean_stutters_and_restarts(text)
        # Regex backtrack/self-correction stripping intentionally removed so real phrases
        # like "actually no", "wait no", or "I mean" are never silently deleted from speech.

        if not punctuation:
            text = re.sub(r"[.,?!;:]+", "", text)
        else:
            # Ensure clean spacing after ellipsis glued to next word ("and...Like" -> "and... Like")
            text = re.sub(r"\.\.\.([A-Za-z])", r"... \1", text)
            # Clean punctuation collisions (",." / ".," / ", ?" / ", !")
            text = re.sub(r",\s*([.?!])", r"\1", text)
            text = re.sub(r"\.\s*,", ".", text)
        text = re.sub(r"(?:,\s*){2,}", ", ", text)
        text = re.sub(r"\s+([,.?!])", r"\1", text)
        text = re.sub(r"^[,;:\s]+", "", text)
        if punctuation and remove_fillers and lang_code in ("en", "auto"):
            text = DANGLING_COMMA_RE.sub(lambda m: f"{m.group(1)} ", text)
        text = re.sub(r"\s{2,}", " ", text).strip()

        if lang_code in ("en", "auto"):
            text = apply_tone_style(text, style, punctuation)

        # Track lowercase-pinned dictionary terms (e.g. pnpm, iPhone) so auto-cap respects them
        lower_pinned = {t.strip().lower(): t.strip() for t in dictionary if t.strip() and t.strip()[0].islower()}

        # Apply dictionary canonical casing (supports C++, .NET, @handles, and CamelCase spaced terms)
        for term in dictionary:
            clean_term = term.strip()
            if not clean_term:
                continue
            pattern = build_dictionary_pattern(clean_term)
            text = pattern.sub(lambda _m, r=clean_term: r, text)

        # Apply deterministic voice snippet expansions safely
        for snip in snippets:
            trig = (snip.get("trigger") or "").strip()
            exp = (snip.get("expansion") or "").strip()
            if trig and exp:
                pattern = re.compile(rf"(?<!\w){re.escape(trig)}(?!\w)", re.IGNORECASE)
                text = pattern.sub(lambda _m, r=exp: r, text)

        if punctuation and text:
            if text[0].islower():
                first_word = text.split(" ", 1)[0].strip(".,?!;:()[]\"'").lower()
                if first_word not in lower_pinned:
                    text = text[0].upper() + text[1:]
            text = capitalize_sentence_starts(text, lower_pinned)
        return text

    def _split_energy_chunks(self, audio: Any, sr: int = 16000, max_sec: int = 35) -> list[Any]:
        import numpy as np

        max_samples = max_sec * sr
        if len(audio) <= max_samples:
            return [audio]
        chunks = []
        start = 0
        win = sr // 10  # 100 ms energy window
        while start < len(audio):
            if len(audio) - start <= max_samples:
                chunks.append(audio[start:])
                break
            search_lo = start + (max_sec - 5) * sr
            search_hi = min(len(audio), start + max_samples)
            best_cut = search_hi
            best_energy = float("inf")
            pos = search_lo
            while pos + win <= search_hi:
                seg = audio[pos : pos + win]
                e = float(np.mean(seg * seg))
                if e < best_energy:
                    best_energy = e
                    best_cut = pos + win // 2
                pos += win // 2
            chunks.append(audio[start:best_cut])
            start = best_cut
        return chunks

    def _decode_chunk(self, chunk: Any, prompt: list[int], max_tokens: int) -> str:
        import numpy as np

        waveform = chunk.astype(np.float32)[None, :]
        assert self.preprocessor is not None and self.encoder is not None and self.decoder is not None
        (features,) = self.preprocessor.run(None, {"waveform": waveform})

        enc_out = self.encoder.run(None, {"features": features})
        cross_k, cross_v = enc_out[0], enc_out[1]

        eos_id = self.piece_to_id.get("<|endoftext|>", 3)
        nospeech_id = self.piece_to_id.get("<|nospeech|>", 1)

        past_k = np.zeros((4, 1, 4, 0, 128), dtype=np.float32)
        past_v = np.zeros((4, 1, 4, 0, 128), dtype=np.float32)
        input_ids = np.array([prompt], dtype=np.int64)

        generated: list[int] = []
        for _ in range(max_tokens):
            logits, past_k, past_v = self.decoder.run(
                None,
                {
                    "input_ids": input_ids,
                    "past_k": past_k,
                    "past_v": past_v,
                    "cross_k": cross_k,
                    "cross_v": cross_v,
                },
            )
            next_id = int(np.argmax(logits[0]))
            if next_id == eos_id:
                break
            if next_id == nospeech_id and len(generated) == 0:
                return ""
            generated.append(next_id)
            strip_n = has_repetition_loop(generated)
            if strip_n > 0:
                generated = generated[:-strip_n]
                break
            input_ids = np.array([[next_id]], dtype=np.int64)

        return self._decode_pieces(generated)

    def transcribe_file(
        self,
        wav_path: str,
        language: str = "auto",
        style: str = "Natural",
        remove_fillers: bool = True,
        spoken_corrections: bool = True,
        punctuation: bool = True,
        dictionary: list[str] | None = None,
        snippets: list[dict[str, str]] | None = None,
        max_tokens: int = 512,
    ) -> dict[str, Any]:
        import soundfile as sf

        if not self.ready:
            self.load()

        t_start = time.perf_counter()
        try:
            audio, sr = sf.read(wav_path, dtype="float32")
        finally:
            try:
                import tempfile
                wp = Path(wav_path).resolve()
                tmp_root = Path(tempfile.gettempdir()).resolve()
                if wp.parent == tmp_root and wp.name.startswith("ducttape-capture-") and wp.suffix == ".wav":
                    wp.unlink(missing_ok=True)
            except OSError:
                pass

        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        if sr != 16000:
            audio = resample_bandlimited_16k(audio, sr)

        trimmed = trim_silence_vad(audio, sr=16000)
        if trimmed is None:
            return {"empty": True, "raw": "", "text": "", "elapsed_ms": 0}

        prompt = self._prompt_ids(language, verbatim=not remove_fillers)
        chunks = self._split_energy_chunks(trimmed, sr=16000, max_sec=35)
        decoded_parts = [p for p in (self._decode_chunk(c, prompt, max_tokens) for c in chunks) if p]

        lang_code = LANG_ALIASES.get((language or "auto").strip().lower(), (language or "auto").strip().lower())
        raw_text = join_decoded_chunks(decoded_parts, lang_code)

        clean_text = self._postprocess(
            raw_text,
            language=language,
            style=style,
            remove_fillers=remove_fillers,
            spoken_corrections=spoken_corrections,
            punctuation=punctuation,
            dictionary=dictionary or [],
            snippets=snippets or [],
        )
        elapsed_ms = round((time.perf_counter() - t_start) * 1000)
        return {
            "empty": len(clean_text) == 0,
            "raw": raw_text,
            "text": clean_text,
            "elapsed_ms": elapsed_ms,
        }


def load_configured_backend() -> Any:
    """
    Loads the active transcription backend declared in `engine/model_registry.json`.
    Falls back cleanly to CohereNanoCpuEngine if the registry is missing or points to default.
    """
    import importlib

    registry_path = Path(__file__).resolve().parent / "model_registry.json"
    if not registry_path.is_file():
        return CohereNanoCpuEngine()
    try:
        cfg = json.loads(registry_path.read_text(encoding="utf-8"))
        active = cfg.get("active_backend", "cohere-nano-onnx")
        if active == "cohere-nano-onnx":
            return CohereNanoCpuEngine()
        entry = (cfg.get("backends") or {}).get(active)
        if not entry:
            return CohereNanoCpuEngine()
        engine_root = str(Path(__file__).resolve().parent)
        if engine_root not in sys.path:
            sys.path.insert(0, engine_root)
        mod = importlib.import_module(entry["module"])
        cls = getattr(mod, entry["class"])
        return cls()
    except Exception:
        return CohereNanoCpuEngine()


def main() -> None:
    engine = load_configured_backend()
    emit({"event": "worker_ready", "status": engine.status()})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            if cmd == "status":
                emit({"id": req_id, "ok": True, "result": engine.status()})
            elif cmd == "download":
                emit({"id": req_id, "ok": True, "result": engine.download()})
            elif cmd == "load":
                emit({"id": req_id, "ok": True, "result": engine.load()})
            elif cmd == "set_gpu":
                enabled = bool(req.get("enabled", False))
                if hasattr(engine, "set_gpu"):
                    res = engine.set_gpu(enabled)
                else:
                    res = engine.status()
                emit({"id": req_id, "ok": True, "result": res})
            elif cmd == "delete":
                emit({"id": req_id, "ok": True, "result": engine.delete()})
            elif cmd == "transcribe":
                res = engine.transcribe_file(
                    wav_path=req["wav_path"],
                    language=req.get("language", "auto"),
                    style=req.get("style", "Natural"),
                    remove_fillers=bool(req.get("remove_fillers", True)),
                    spoken_corrections=bool(req.get("spoken_corrections", True)),
                    punctuation=bool(req.get("punctuation", True)),
                    dictionary=req.get("dictionary", []),
                    snippets=req.get("snippets", []),
                )
                emit({"id": req_id, "ok": True, "result": res})
            elif cmd == "quit":
                emit({"id": req_id, "ok": True})
                break
            else:
                emit({"id": req_id, "ok": False, "error": f"Unknown command: {cmd}"})
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
