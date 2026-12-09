"""Speech recognition with faster-whisper (CPU, int8). Word timings only; the words themselves come from the script."""
from __future__ import annotations

from .align import Heard

_MODELS: dict[tuple[str, int], object] = {}


def transcribe(wav: str, model_name: str = "small", threads: int = 4, language: str = "en") -> list[Heard]:
    from faster_whisper import WhisperModel
    key = (model_name, threads)
    if key not in _MODELS:
        _MODELS[key] = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads)
    model = _MODELS[key]
    segments, _ = model.transcribe(wav, language=language, task="transcribe", vad_filter=True, word_timestamps=True, beam_size=5, condition_on_previous_text=False)
    return [Heard(w.start, w.end, w.word) for s in segments for w in (s.words or [])]
