# Swapping Speech Models in Ducttape

Ducttape ships with **Cohere Transcribe 2.0 Nano** (450M INT8 ONNX, 14 languages, local CPU) as its default engine, but the speech layer is intentionally pluggable. You can swap in **Faster-Whisper**, **Parakeet**, **Moonshine**, **SenseVoice**, or any custom local/remote model in 3 steps without touching Rust or React.

---

## How it works

1. The desktop app sends newline-delimited JSON commands (`status`, `download`, `load`, `delete`, `transcribe`) to `engine/transcribe_worker.py`.
2. On startup, `transcribe_worker.py` reads `engine/model_registry.json` and loads the Python class named under `active_backend`.
3. Every backend implements the 5 methods in `engine/backends/base.py` (`TranscriptionBackend`).

---

## 3-Step Guide for Beginners

### Step 1: Install your model's Python package
Open a terminal inside `engine/` and add whatever package your model needs:

```powershell
cd engine
uv add faster-whisper
```

### Step 2: Create a backend file in `engine/backends/`
Create `engine/backends/my_model.py` and subclass `TranscriptionBackend`:

```python
import time
from pathlib import Path
from typing import Any
from backends.base import TranscriptionBackend


class MyWhisperBackend(TranscriptionBackend):
    def __init__(self) -> None:
        self.model = None
        self.model_size = "small"

    def status(self) -> dict[str, Any]:
        return {
            "model": f"Faster-Whisper ({self.model_size})",
            "repo": "Systran/faster-whisper-small",
            "provider": "CPUExecutionProvider",
            "model_dir": str(Path.home() / ".cache" / "huggingface"),
            "downloaded": True,
            "loaded": self.model is not None,
            "size_mb": 466.0,
        }

    def download(self) -> dict[str, Any]:
        return self.load()

    def load(self) -> dict[str, Any]:
        if self.model is None:
            from faster_whisper import WhisperModel
            self.model = WhisperModel(self.model_size, device="cpu", compute_type="int8")
        return self.status()

    def delete(self) -> dict[str, Any]:
        self.model = None
        return self.status()

    def transcribe_file(
        self,
        wav_path: str,
        language: str = "auto",
        style: str = "Natural",
        remove_fillers: bool = True,
        spoken_corrections: bool = False,
        punctuation: bool = True,
        dictionary: list[str] | None = None,
        snippets: list[dict[str, str]] | None = None,
        max_tokens: int = 512,
    ) -> dict[str, Any]:
        if self.model is None:
            self.load()
        t0 = time.perf_counter()
        try:
            lang = None if language.lower() in ("auto", "auto-detect") else language[:2].lower()
            segments, _ = self.model.transcribe(wav_path, language=lang, vad_filter=True)
            text = " ".join(s.text.strip() for s in segments).strip()
        finally:
            Path(wav_path).unlink(missing_ok=True)
        return {
            "empty": len(text) == 0,
            "raw": text,
            "text": text,
            "elapsed_ms": round((time.perf_counter() - t0) * 1000),
        }
```

### Step 3: Activate it in `engine/model_registry.json`
Edit `engine/model_registry.json` and point `active_backend` to your new entry:

```json
{
  "active_backend": "my-whisper",
  "backends": {
    "cohere-nano-onnx": {
      "module": "backends.cohere_nano",
      "class": "CohereNanoCpuEngine",
      "display_name": "Cohere Transcribe 2.0 Nano",
      "repo": "AugmentedHearing/cohere-transcribe-2.0-nano-onnx",
      "model_dir_name": "cohere-transcribe-2.0-nano-onnx",
      "required_files": [
        "preprocessor.onnx",
        "encoder.int8.onnx",
        "decoder.int8.onnx",
        "vocab.txt"
      ]
    },
    "my-whisper": {
      "module": "backends.my_model",
      "class": "MyWhisperBackend",
      "display_name": "Faster-Whisper (small)",
      "repo": "Systran/faster-whisper-small"
    }
  }
}
```

Restart Ducttape and it will automatically use your new model everywhere: floating pill, global hotkeys, dictionary, snippets, and stream history all keep working identically. To switch back to the default, change `"active_backend"` back to `"cohere-nano-onnx"`.
