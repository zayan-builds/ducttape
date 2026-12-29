"""
Abstract base interface for Ducttape speech-to-text backends.

Implement these 5 methods in a new file under `engine/backends/` and point
`engine/model_registry.json` to your module + class to swap models without
touching the Rust shell or React UI. See MODELS.md for a beginner walkthrough.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any


class TranscriptionBackend(ABC):
    @abstractmethod
    def status(self) -> dict[str, Any]:
        """Return model metadata: model, repo, provider, model_dir, downloaded, loaded, size_mb."""

    @abstractmethod
    def download(self) -> dict[str, Any]:
        """Download model weights locally (emitting download_progress events if desired)."""

    @abstractmethod
    def load(self) -> dict[str, Any]:
        """Load model weights into memory and return updated status()."""

    @abstractmethod
    def delete(self) -> dict[str, Any]:
        """Unload model and remove local weights from disk, returning updated status()."""

    @abstractmethod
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
        """Transcribe a mono WAV file of any length and return {empty, raw, text, elapsed_ms}."""
