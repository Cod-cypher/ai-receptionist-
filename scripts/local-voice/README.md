# The local test voice

An open speech model on this computer instead of a paid voice, for testing.
Production stays on ElevenLabs: the switch is one setting, `CASCADE_VOICE_PROVIDER`.

The API starts `server.py` when `CASCADE_VOICE_PROVIDER=local` and stops it when
it stops. The helper listens on 127.0.0.1 only. Nothing here is installed
system-wide and no model file is in git: both live in `LOCAL_VOICE_DIR`
(`D:/ai-models` when unset): `venv/`, and the model files of each engine in
`kokoro/` and `piper/`.

## Set-up, once

```
python -m venv D:/ai-models/venv
D:/ai-models/venv/Scripts/python -m pip install -r scripts/local-voice/requirements.txt
```

Kokoro's two files (about 350 MB) go in `D:/ai-models/kokoro`:
`kokoro-v1.0.onnx` and `voices-v1.0.bin`, from
https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.1

A Piper voice, if Piper is wanted (about 63 MB):

```
D:/ai-models/venv/Scripts/python -m piper_tts.download_voices en_US-ljspeech-medium --data-dir D:/ai-models/piper
```

## Settings (.env)

| To get | Lines |
|---|---|
| Kokoro | `CASCADE_VOICE_PROVIDER=local` |
| Piper | `CASCADE_VOICE_PROVIDER=local` and `LOCAL_VOICE_ENGINE=piper` |
| The paid voice again | `CASCADE_VOICE_PROVIDER=openrouter` (or `elevenlabs`) |

The fixed lines (greetings, fillers) are recorded once in each voice at the
API's first start in it and kept, each voice in a folder of its own, so going
back to a voice records nothing again.

## The two engines, measured on the laptop (i7-8665U, four cores, no graphics card; 31 December 2026)

| | First audio, processor busy (median / p90) | Audio made per second of work |
|---|---|---|
| Kokoro `af_heart` | 1,541 / 2,916 ms | 0.93 s (slower than it is spoken) |
| Piper `amy-medium` | 180 / 384 ms | 9 s |

Kokoro is the more natural voice and the default, meant for a machine with a
graphics card or a strong processor: it uses CUDA or DirectML when the
environment's onnxruntime has it (`onnxruntime-gpu` or `onnxruntime-directml`).
On the laptop, live sentences start late; the recorded lines do not.

## Licences

- Kokoro model and voices: Apache 2.0. kokoro-onnx: MIT.
- Piper's engine: GPL-3.0. It runs as a separate local process, for testing,
  and is not shipped. Whether that is acceptable beyond testing is the owner's
  decision, not settled here.
- Piper voices differ. The default, `en_US-ljspeech-medium`, was trained from
  scratch on the public-domain LJ Speech dataset (its model card).
  `hfc_female` is non-commercial and `lessac` research-only: not for this.
