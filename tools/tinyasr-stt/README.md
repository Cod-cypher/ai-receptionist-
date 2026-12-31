# tinyasr-stt

The helper program behind `CASCADE_STT_PROVIDER=tinyasr`: TinyASR (github.com/dkaraush/tinyasr, Apache 2.0) reading a
call's 8 kHz mu-law audio on stdin and printing what it hears as JSON lines. `apps/api/src/integrations/stt/tinyasr.provider.ts`
starts one per call. The protocol is described at the top of `tinyasr-stt.c`.

## Set up on Windows

1. Put `tinyasr-stt.exe` somewhere outside OneDrive with room, e.g. `D:\ai-models\tinyasr\`.
2. Download the English model `models/en-ru-uk.tzf.gz` from the TinyASR repository and unpack it to `en-ru-uk.tzf` (38 MB) beside it.
3. In `.env`:

       CASCADE_STT_PROVIDER=tinyasr
       TINYASR_BINARY=D:/ai-models/tinyasr/tinyasr-stt.exe
       TINYASR_MODEL=D:/ai-models/tinyasr/en-ru-uk.tzf
       TINYASR_VAD=./apps/api/.cache/models/silero_vad.onnx

   Remove `CASCADE_STT_PROVIDER` (or set it to `deepgram`) to go back. Nothing else changes.

## Build it yourself

    git clone https://github.com/dkaraush/tinyasr && cd tinyasr
    cargo build --release --features c-api
    gcc -O2 -Iinclude ../tinyasr-stt.c target/release/libtinyasr.a -lpthread -ldl -lm -o tinyasr-stt

The shipped `tinyasr-stt.exe` was cross-built on Linux (rust target `x86_64-pc-windows-gnu`, mingw-w64, linked with
`-static -lsynchronization -lws2_32 -luserenv -lbcrypt -lntdll -ladvapi32 -lkernel32`).

## How well it hears

On the hearing scoreboard's 40 real caller turns (31 December 2026), important words right:
Deepgram Nova-3 live at the time 44 of 50 on the 27 turns it logged; TinyASR through this helper 40 of 50 on the same
turns with the towing key terms, 56 of 74 on all 40. It misses "Corolla", "tow" and some one-word answers more often.
