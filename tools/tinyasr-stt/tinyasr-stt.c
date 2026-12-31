/* tinyasr-stt: a small helper the receptionist starts once per call. It reads phone audio on stdin and prints what
 * TinyASR hears on stdout, one JSON object per line.
 *
 *   tinyasr-stt <model.tzf> <silero_vad.onnx> [lang=en] [threads=1]
 *
 * stdin is a stream of frames: 1 byte type, 4 bytes length (little endian), then the payload.
 *   'A'  audio: 8 kHz mu-law, as Twilio sends it
 *   'C'  context: UTF-8 words to listen for (the towing key terms); applies from now on
 *   'F'  finalize: settle everything heard so far now, then keep listening (the caller's turn ended)
 * End of stdin settles what is left and exits.
 *
 * stdout lines: {"type":"ready"} once the model is loaded, then
 *   {"type":"events","offset":<seconds>,"finalize":<bool>,"events":[...tinyasr's own events...]}
 * where offset is how much audio had been heard when the current TinyASR session began: add it to every time in events. */
#include "tinyasr.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

static float MULAW[256], TAPS[16], hist[16];
static void mulaw_table(void) {
  for (int i = 0; i < 256; i++) {
    int u = ~i & 0xff, sign = u & 0x80, exp = (u >> 4) & 7, man = u & 15;
    int s = ((man << 3) + 0x84) << exp; s -= 0x84;
    MULAW[i] = (sign ? -s : s) / 32768.0f;
  }
  /* The point halfway between hist[7] and hist[8]: sinc at -7.5 .. 7.5, under a Hann window, summing to one. */
  double sum = 0;
  for (int k = 0; k < 16; k++) { double x = k - 7.5, w = 0.5 + 0.5 * cos(M_PI * x / 8.0); TAPS[k] = (float)(sin(M_PI * x) / (M_PI * x) * w); sum += TAPS[k]; }
  for (int k = 0; k < 16; k++) TAPS[k] = (float)(TAPS[k] / sum);
}

static tinyasr_models *models; static tinyasr_session *session; static const char *lang = "en";
static char *context; static double heard_s, offset_s;

static int open_session(void) {
  char err[512] = "";
  session = tinyasr_session_new(models, lang, NULL, 0, 0, err, sizeof err);
  if (!session) { printf("{\"type\":\"error\",\"message\":\"session failed\"}\n"); fflush(stdout); fprintf(stderr, "%s\n", err); return 0; }
  if (context) tinyasr_session_set_context(session, NULL, context, NULL, 0);
  offset_s = heard_s; return 1;
}
static void emit(const char *events, int finalize) {
  if (!events || strlen(events) <= 2) { if (!finalize) return; events = "[]"; }
  printf("{\"type\":\"events\",\"offset\":%.3f,\"finalize\":%s,\"events\":%s}\n", offset_s, finalize ? "true" : "false", events);
  fflush(stdout);
}
static int read_all(unsigned char *b, size_t n) { return fread(b, 1, n, stdin) == n; }

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: tinyasr-stt model.tzf silero_vad.onnx [lang] [threads]\n"); return 2; }
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
#endif
  if (argc > 3) lang = argv[3];
  char err[512] = "";
  models = tinyasr_load_file(argv[1], argv[2], err, sizeof err);
  if (!models) { fprintf(stderr, "load failed: %s\n", err); return 1; }
  tinyasr_set_threads(models, argc > 4 ? (uint32_t)atoi(argv[4]) : 1);
  mulaw_table();
  if (!open_session()) return 1;
  printf("{\"type\":\"ready\",\"version\":%u}\n", tinyasr_version()); fflush(stdout);

  unsigned char head[5]; unsigned char *buf = NULL; float *pcm = NULL; size_t cap = 0;
  while (read_all(head, 5)) {
    size_t n = head[1] | head[2] << 8 | head[3] << 16 | (size_t)head[4] << 24;
    if (n > (1u << 22)) return 3;
    if (n > cap) { cap = n; buf = realloc(buf, cap + 1); pcm = realloc(pcm, cap * 2 * sizeof(float)); }
    if (n && !read_all(buf, n)) break;
    if (head[0] == 'A') {
      /* 8 kHz to 16 kHz: each sample as it is, and between each two a point worked out from the 8 on either side
       * (a windowed sinc), which keeps the speech band clean where a straight line between samples would blur it.
       * Runs 8 samples (1 ms) behind the input. */
      for (size_t i = 0; i < n; i++) {
        memmove(hist, hist + 1, 15 * sizeof(float)); hist[15] = MULAW[buf[i]];
        float mid = 0; for (int k = 0; k < 16; k++) mid += hist[k] * TAPS[k];
        pcm[2 * i] = hist[7]; pcm[2 * i + 1] = mid;
      }
      heard_s += n / 8000.0;
      emit(tinyasr_session_push(session, pcm, n * 2), 0);
    } else if (head[0] == 'C') {
      buf[n] = 0; free(context); context = n ? strdup((char *)buf) : NULL;
      tinyasr_session_set_context(session, NULL, context, NULL, 0);
    } else if (head[0] == 'F') {
      emit(tinyasr_session_finish(session), 1);
      tinyasr_session_free(session);
      if (!open_session()) return 1;
    }
  }
  emit(tinyasr_session_finish(session), 1);
  tinyasr_session_free(session);
  return 0;
}
