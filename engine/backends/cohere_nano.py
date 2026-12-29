"""
Default Cohere Transcribe 2.0 Nano backend entry point.
Re-exports `CohereNanoCpuEngine` for the pluggable `engine/model_registry.json` loader.
"""

from transcribe_worker import CohereNanoCpuEngine

__all__ = ["CohereNanoCpuEngine"]
