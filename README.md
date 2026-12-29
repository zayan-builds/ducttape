# Ducttape

Local voice dictation for Windows powered by Cohere Transcribe 2.0 Nano (INT8 ONNX) and Tauri v2.

![Ducttape main window](assets/preview.jpg)

## What it does

- **Global dictation:** Hold `Right Ctrl + Right Shift` to talk, release to paste into any app. Double-tap `Right Shift` to lock hands-free. Press `Escape` to cancel.
- **Cursor-aware formatting:** Reads surrounding text before pasting so spacing, capitalization, and trailing punctuation fit mid-sentence edits and new lines.
- **Silent edit learning:** Watches text boxes briefly after dictation and logs recurring fixes as local snippet rules without popups (toggleable in Settings).
- **CPU and DirectML GPU:** Runs locally on CPU via ONNX Runtime, with an optional DirectML GPU acceleration toggle.
- **Whisper-safe capture:** Auto-gain microphone handling designed to stay intelligible at low speaking volumes.
- **14 languages:** Pin a single language or multi-select for auto-detection.
- **First-run guide:** Configure your shortcut, download the model (or import an existing local folder), and test dictation inside the app.

## Shortcuts

| Action | Default |
| --- | --- |
| Push to talk | Hold `Right Ctrl + Right Shift` |
| Hands-free lock | Double-tap `Right Shift` while holding |
| Cancel recording | `Escape` |

You can rebind single-key or two-key side-specific shortcuts in **Settings > General**.

## Requirements

- Windows 10 or 11
- Node.js and `pnpm`
- Rust toolchain (stable)
- [`uv`](https://docs.astral.sh/uv/) for Python environment setup
- Optional: DirectML-compatible GPU for faster encoding

## Quick start

```powershell
# 1. Install frontend packages
pnpm install

# 2. Set up the local Python ONNX engine
pnpm engine:setup

# 3. Run in development
pnpm tauri dev

# 4. Build the release desktop app
pnpm tauri build
```

On first launch, Ducttape opens the setup guide to download `Cohere Transcribe 2.0 Nano` locally, or you can point it to an existing model folder from disk.

## Privacy

Audio capture, transcription, snippet learning, and stream history stay on your machine. No account, no cloud API, and no telemetry. The bundled `Valley Sans` fonts are self-hosted offline.

## Swapping speech models

The speech engine is pluggable via `engine/model_registry.json` and `engine/backends/base.py`. See [MODELS.md](MODELS.md) for a 3-step guide to running another local or remote model without modifying Rust or React.

## Project layout

```text
assets/          App preview screenshot
src/
  components/    Floating pill, Settings modal, Welcome guide, UI controls
  lib/           Spring solver, audio cues, Tauri IPC bridge
src-tauri/src/   Tray, low-level hotkey state machine, audio capture, UIA context, edit learner, paste
engine/          Python ONNX Runtime worker, backend interface, model registry
```

## Status

Ducttape is in public beta (`v0.1.0-beta.1`). Expect occasional rough edges as hardware coverage and packaging (installer / `winget`) are rounded out. Issues and pull requests are welcome.

## License

- Ducttape: [Apache License 2.0](LICENSE)
- Default model ([Cohere Transcribe 2.0 Nano ONNX](https://huggingface.co/AugmentedHearing/cohere-transcribe-2.0-nano-onnx)): Apache License 2.0
- Typeface ([Valley Sans](https://github.com/HelsinkiTypeStudio/valley-sans)): SIL Open Font License 1.1
