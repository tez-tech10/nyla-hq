"""Local transcription for short clips: python3 whisper_local.py <audio> <model>. Prints JSON.

Needs faster-whisper (installed when the image is built with WITH_LOCAL_WHISPER=1).
"""

import json
import sys

from faster_whisper import WhisperModel


def main() -> None:
    audio, model_name = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "small"
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, info = model.transcribe(audio, word_timestamps=True, vad_filter=True)
    words, segs = [], []
    for seg in segments:
        segs.append({"start": round(seg.start, 3), "end": round(seg.end, 3), "text": seg.text.strip()})
        for w in seg.words or []:
            words.append({"w": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3)})
    json.dump({"language": info.language, "words": words, "segments": segs}, sys.stdout)


if __name__ == "__main__":
    main()
