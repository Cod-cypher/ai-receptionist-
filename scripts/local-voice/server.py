"""
The local test voice's helper: a speech engine on this computer, behind HTTP on
127.0.0.1 only. The API starts it when CASCADE_VOICE_PROVIDER=local and stops it
when it stops (apps/api/src/integrations/cascade/local-voice.ts).

  GET  /health  -> {"engine", "voice", "rate", "on"} once the model is loaded and warm
  POST /speak   {"text": "..."} -> raw 16-bit little-endian mono PCM, streamed
                sentence by sentence, Content-Type audio/pcm;rate=<rate>;channels=1

One sentence is made at a time: the engine uses every core for a fraction of a
second, and two at once would both start later. A caller that goes away (the
receptionist was interrupted) ends its request at the next sentence.

The engine is a setting (--engine), and nothing on the Node side depends on it:
- kokoro (the default): Kokoro-82M through kokoro-onnx, 24 kHz. The more natural
  voice. It uses a graphics card when onnxruntime has one (CUDA, then DirectML)
  and the processor otherwise. On a four-core laptop processor it makes audio
  about as slowly as it is spoken (first audio about 1.5 s, measured 31 December
  2026 on an i7-8665U): for a stronger machine.
- piper: a Piper voice, 22.05 kHz. Plainer, and about seven times faster on the
  same laptop (first audio about 0.2 s).
Another engine is one more class here with `name`, `rate` and `speak`.

Kokoro's model and voices are Apache 2.0, kokoro-onnx MIT. Piper's engine is GPL-3.0 (https://github.com/OHF-Voice/piper1-gpl). It runs
as this separate process, for testing; it is not part of what is shipped.

When standard input closes, the API that started this is gone, and it exits.
"""

import argparse
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class PiperEngine:
    """A Piper voice: `<models>/<voice>.onnx` with its `.onnx.json` beside it."""

    name = "piper"

    def __init__(self, models: Path, voice: str, threads: int = 0):
        from piper_tts import PiperVoice

        path = models / f"{voice}.onnx"
        if not path.exists():
            raise SystemExit(
                f"No Piper voice at {path}. Fetch it with: python -m piper_tts.download_voices {voice} --data-dir {models}"
            )
        self.voice = PiperVoice.load(str(path))
        self.rate = int(self.voice.config.sample_rate)

    def speak(self, text: str):
        """16-bit PCM, one piece a sentence, each as soon as it is made."""
        for chunk in self.voice.synthesize(text):
            yield chunk.audio_int16_bytes


class KokoroEngine:
    """Kokoro-82M: `<models>/kokoro-v1.0.onnx` and `<models>/voices-v1.0.bin`; the voice is a name in the latter."""

    name = "kokoro"
    rate = 24_000

    def __init__(self, models: Path, voice: str, threads: int = 0):
        import onnxruntime as ort
        from kokoro_onnx import Kokoro

        model = models / "kokoro-v1.0.onnx"
        voices = models / "voices-v1.0.bin"
        for path in (model, voices):
            if not path.exists():
                raise SystemExit(
                    f"No Kokoro file at {path}. Both are at https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.1"
                )
        # A graphics card when this onnxruntime has one, else the processor.
        have = ort.get_available_providers()
        providers = [p for p in ("CUDAExecutionProvider", "DmlExecutionProvider") if p in have] + ["CPUExecutionProvider"]
        options = ort.SessionOptions()
        if threads > 0:
            options.intra_op_num_threads = threads
        session = ort.InferenceSession(str(model), options, providers=providers)
        self.provider = session.get_providers()[0]
        self.kokoro = Kokoro.from_session(session, str(voices))
        if voice not in self.kokoro.get_voices():
            raise SystemExit(f"Kokoro has no voice {voice!r}. It has: {', '.join(sorted(self.kokoro.get_voices()))}")
        self.voice = voice

    def speak(self, text: str):
        """16-bit PCM, one piece a sentence: Kokoro makes a sentence whole, so the first is not held for the rest."""
        import numpy as np

        for sentence in re.split(r"(?<=[.?!])\s+", text):
            if not sentence.strip():
                continue
            samples, _rate = self.kokoro.create(sentence, voice=self.voice, speed=1.0, lang="en-us")
            yield (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()


ENGINES = {"kokoro": KokoroEngine, "piper": PiperEngine}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine", default="kokoro", choices=sorted(ENGINES))
    parser.add_argument("--voice", required=True)
    parser.add_argument("--models", required=True)
    parser.add_argument("--port", type=int, default=5055)
    parser.add_argument("--threads", type=int, default=0, help="processor threads for the model; 0 leaves it to onnxruntime (kokoro only)")
    parser.add_argument("--stay", action="store_true", help="keep running when standard input closes (run by hand)")
    args = parser.parse_args()

    engine = ENGINES[args.engine](Path(args.models), args.voice, args.threads)
    # The first sentence after loading is several times slower: paid here, not on a call.
    for _ in engine.speak("Okay. One moment."):
        pass
    turn = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args) -> None:  # one line a sentence would bury the API's own log
            pass

        def do_GET(self) -> None:
            if self.path != "/health":
                self.send_error(404)
                return
            body = json.dumps({"engine": engine.name, "voice": args.voice, "rate": engine.rate, "on": getattr(engine, "provider", "CPUExecutionProvider")}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:
            if self.path != "/speak":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
                text = str(json.loads(self.rfile.read(length) or b"{}").get("text") or "").strip()
            except (ValueError, AttributeError):
                self.send_error(400, "the body is not JSON")
                return
            if not text:
                self.send_error(400, "no text")
                return
            self.send_response(200)
            self.send_header("Content-Type", f"audio/pcm;rate={engine.rate};channels=1")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            try:
                with turn:
                    for audio in engine.speak(text):
                        self.wfile.write(f"{len(audio):x}\r\n".encode() + audio + b"\r\n")
                        self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
            except OSError:
                # The caller went away: nothing more is made for it.
                self.close_connection = True

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True

    if not args.stay:

        def gone_with_parent() -> None:
            try:
                while sys.stdin.buffer.read(1024):
                    pass
            finally:
                os._exit(0)

        threading.Thread(target=gone_with_parent, daemon=True).start()

    print(f"local-voice ready: {engine.name} {args.voice} at {engine.rate} Hz on 127.0.0.1:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
