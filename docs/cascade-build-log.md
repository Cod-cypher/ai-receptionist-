# Cascade build log

> **Note, 30 December 2026.** The `chatgpt` (OpenAI realtime) and `stream` voice pipelines were removed from the code on 30 December 2026; they are in git history at commit `c7959a5`. Where this document describes them, their files (`realtime-voice.gateway.ts`, `openai-realtime-conversation.ts`, `realtime-instructions.ts`, the realtime simulator, replay and fuzzer) or their settings (`AI_REALTIME_*`, `AI_TRANSCRIPTION_*`, `AI_TTS_*`), it describes code that is no longer there, and `npm run realtime:check`, `realtime:eval`, `realtime:explain`, `call:replay`, `call:fuzz`, `call:regress` and `voice:check` no longer exist. `VOICE_PIPELINE` is now `gather` or `cascade`. The rest of this document is left as it was written.

Branch `feat/cascade`. Route 2 (a small new gateway), as approved in `docs/cascade-design-note.md`.
Everything here is **simulation only** unless it says **real providers**.

Commits: `6a003e6` (text model, voice, line bank, prompt, sentences, history), `de4f481` (gateway and wiring),
`8995cae` (simulator, rules, fuzzer, hard-case fixes), `98ce421` (text-model measurements and fixes), and the
measurement commit after it.

---

## Stage 1: the talking skeleton

**Built**

- `apps/api/src/integrations/telephony/twilio/cascade-voice.gateway.ts`: the new gateway on its own WebSocket
  path, `/api/telephony/twilio/cascade`, attached only when `VOICE_PIPELINE=cascade` (`main.ts`). The voice
  webhook returns that path and pre-opens Deepgram for it (`twilio-voice.controller.ts`).
- Reused unchanged: the stream gate, the playback machine (marks, clears, rewind), our own turn detector
  (`kernel/own-turns.ts`, Silero and Smart Turn), `LiveWords` with Deepgram (pre-open, Finalize, the stall
  rule, reconnect), the floor (`kernel/floor.ts`, barge-in), the journal.
- The turn: turn ends, Deepgram is finalised, words waited for (1.2 s at most; 2 s while Deepgram is
  stalled), the clerk reads them, then a known line or one streamed model call, each sentence checked, the
  voice, playback.
- History (`cascade/history.ts`): replies enter only as heard; a dropped reply never enters; one state note,
  replaced each turn, on the last message; the system prompt is identical every turn.
- Calls end cleanly on hang-up, the business's maximum call length, or a provider failure (then
  `PROVIDER_ERROR`, a callback, and Twilio's existing after-stream apology).
- Transcript: caller lines (`caller_speech`) and what the caller heard of each reply (`[interrupted]` marked).
- Per turn, journalled and logged as `TURN_TIMING`: turn end, words in, clerk done, model's first text,
  first sentence approved, voice's first audio, first frame sent (all from the caller's last sound).
- Per call, `AI_USAGE`: transcriber minutes, model requests and tokens (cached counted apart), voice characters.
- Settings: `VOICE_PIPELINE=cascade`, `CASCADE_TEXT_MODEL` (openai | anthropic), `CASCADE_OPENAI_MODEL`,
  `CASCADE_ANTHROPIC_MODEL`, `ELEVENLABS_MODEL`. Start-up refuses `cascade` without `DEEPGRAM_API_KEY`,
  `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` and the chosen model's key.

**Left out**: nothing the brief asked for in stage 1.

**Decisions the brief did not cover**

1. Deepgram on the cascade path ignores `AI_REALTIME_LIVE_WORDS` (it is the only transcriber), and the turn
   models are always loaded for it. The chatgpt path's factories behave as before.
2. Defaults: words wait 1.2 s, 2 s while stalled; reply at most 160 tokens.
3. A turn's words are read from Deepgram's positions in the audio; if its count of audio has gone adrift,
   from the clock instead (what it made out since the turn began). Simpler than giving up the words.
4. The turn detector gets its own per-frame voice gauge. At first I fed it the floor's gauge, which reads
   nothing while the receptionist is playing, so a caller talking over a reply could never open a turn
   (found by the fuzzer, fixed).
5. Every business's greeting is recorded at start-up with the fixed lines (`main.ts`), so the greeting is
   never synthesised while the caller waits.

**Known gaps**: the voice and the text model are proven against stand-ins only, except as measured below.

---

## Stage 2: the clerk

**Built**

- The clerk reads the words at turn end (`state` op with the words); its readers save what they recognise.
- Known-line path (decision 5): only when the words are a plain, complete answer to the pending question
  (`plainAnswer`: at most 8 words, no question mark, one sentence, a complete answer by the word lists) and
  the readers did not take them. The line is an acknowledgement plus the plan's next sample question. The
  answer is saved by one background extraction call off the speech path; the next turn waits for it at
  most 1.5 s.
- Model path: one streamed call returns the words and, optionally, `update_call_information`,
  `get_business_information`, `request_callback`, `end_call`. Never forced.
- Clerk decides from words alone: a bare yes or no (at most 4 words) to the callback number and to the
  read-back; a plain answer at the read-back step goes straight to the read-back; a question about the
  arrival time or the price alone gets the ready answer plus the question on the table.
  **The model is still needed for**: corrections, a yes with more after it, questions about the business,
  complaints, small talk, and any answer that is not plain.
- Evidence: every value the clerk saves keeps `{ turn, words }` (`ConversationContext.fieldEvidence`); the
  lead's notes show it per detail. Only the cascade path turns this on.
- Said exactly by the voice, never by the model: read-back (and the rest of a cut read-back), safety line,
  arrival-time and price answers, goodbyes, silence lines, not-caught line, line-cut line.
- Leads, callbacks and notifications go through the intake and `CallSessionService` as today.
- New prompt (`cascade/cascade-prompt.ts`): no "what you heard", no "a reply either speaks or calls a tool",
  no how-you-sound section.

**A save the clerk rejects after the reply has moved on**: the reply is not interrupted. The refusal is
kept (`refused`) and the next turn's note opens with "Not saved last turn (field): reason", so the model
asks again rather than carrying on as if saved. If the refused save left a question still needed, the
clerk's plan asks it anyway.

**Decisions the brief did not cover**

6. A question sentence from the model is held until the model has finished and its saves have landed,
   then checked against the plan as it is then. Without this, "What's the make and model?" could be said
   for a detail the same reply had just saved. Cost: a question waits for the tool call's JSON
   (about 100–300 ms), usually while the first sentence is already playing.
7. A save that leaves the plan at the read-back: the read-back is said at once, word for word, and any
   question the model wrote is dropped. The intake counts a read-back as put the moment it is planned; on
   this path it must also be spoken (found by the fuzzer: a correction was confirmed without being read back).
8. A first sentence refused when the plan has moved to a fixed line (read-back, safety): the fixed line,
   no second try.
9. A reply that asks nothing, with a question still to put: the plan's own sample question is said after it.
10. A business question: the model's lookup, then one more call with the fact. The judge's verdict is used
    only to switch to the safety line, if it comes before the first sentence is approved.
11. Save arguments that say nothing (null, empty, "unknown", "not provided") are dropped before the clerk
    sees them: the real models sent `customerName: null` and `location: "unknown"` on lines with no detail.
12. The note carries the next question after the pending one ("If what they just said answers that, save
    it and ask next, like: …") so the model can save and move on in one reply.
13. The system prompt now says every reply has words, written first, and a save carries only this line's
    new details (added after measurement, below).

**Known gaps**: asks are counted when the clerk plans them; if the model chooses a different question,
the count is on the wrong question. The background extraction is told only the action, not the full note.

---

## Stage 3: the hard cases

**Built**

- Barge-in in full, through the floor: play through a brief sound, pause, resume, stop, with the existing
  thresholds (700 ms talked-over for our own turn ends). A cut read-back is finished from where the caller
  stopped hearing (`renderReadBackRest`). A question stopped or dropped before it was heard is not counted
  (`ask_unheard`). Words said on a turn whose reply never played are carried into the next turn: its words
  are read from the oldest unanswered turn's start.
- Silence: "Still there?" after 7 s, silence goodbye when the intake ends it, 25 s after "hold on".
- Voice but no words: the not-caught line once; a second in a row gets the question on the table.
- Deepgram stalled or down: a new connection, sent the last 1.5 s first; words waited up to 2 s; half a line
  from a Deepgram that has gone quiet is not taken; the line-cut line once; not back within 8 s while the
  caller talks: apology, callback made, goodbye. A connection that went down is opened again every 3 s.
- Text model slow: a filler after 1.1 s, stall lines after 5 s, failure after three. Failing: one retry,
  then the question on the table in fixed words; with nothing to ask, callback and goodbye.
- Voice failing: one retry of the utterance, then the call ends as a failure (callback, after-stream apology).
- Fillers, greeting and every fixed line recorded once in the call voice, kept per voice and model
  (`LineBank` over the line store).
- Simulator: `testing/cascade-simulated-call.ts` (stand-ins for Deepgram reporting its socket opening and
  answering Finalize, the text model and the voice), every realtime scenario ported (`ALL_SCENARIOS`,
  `REALISTIC_SCENARIOS`), a fuzzer (`cascade-fuzz.test.ts`) and 23 targeted tests.

**Decisions the brief did not cover**

14. A recorded line is not started over a caller who is talking: it goes through the voice, whose first
    audio the floor holds until they stop. A filler waits for 300 ms of quiet.
15. "Back" for the 8 s rule means a connection open again; the clock restarts there (it had ended a call
    just as the caller started talking again).
16. `LiveWords.revive` (new, additive): reopens a failed connection. Only this path calls it.
17. Simulator: the Deepgram stand-in settles on Finalize a round trip later, but never words not yet said;
    a reopened connection hears again what was said in the last 1.5 s. Both are on only for cascade calls,
    so the realtime path's simulated calls are entry for entry as before (goldens unchanged).
18. Rules: "the lead holds what the caller last said" is not asked of a call where Deepgram made nothing
    of a detail line (the scripted caller never repeats it) or of the scenario built on two transcribers
    disagreeing (this path has one).

**Rules ported** (from `invariants.ts` and `call-invariants.ts` into `cascade-invariants.ts`)

| Rule | Ported? | Why not |
|---|---|---|
| one-reply-per-turn, words-in-the-wrong-turn, confirmed-details, confirmed-without-a-yes, one-lead, line-written-twice | yes | |
| one-voice, after-teardown, one-goodbye, caller-line-lost, starts-over-caller, past-the-limit | yes | |
| dead-air | yes, as turn-left-unanswered (8 s) | |
| after-stop, after-ending, asked-after-ending | no | read OpenAI's response and note entries; the cascade's goodbye aborts the reply outright |
| transcript-order, superseded-heard, heard-in-full | no | read OpenAI items and truncations; the playback machine they guard is shared and tested |
| marks-echoed-once | no | playback machine, unchanged and tested |
| said-twice | no | a repeat after "What?" is right here |
| filler-ahead-of-reply, left-in-silence, line-left-open, call-result | no | covered by the targeted tests and the fuzzer's hygiene check (torn down, no timer left, never cut off) |
| new: unchecked-speech, two-questions, call-hygiene | new | |

---

**More decisions, made after the real-provider runs below**

19. OpenAI is called through Node's own fetch: the SDK's bundled fetch ended every streamed reply with
    "Premature close" on this machine (Node 24). Reasoning is switched off for gpt-5 models.
20. The model's connection is warmed with a one-token request while the greeting plays (a call's first
    request took 2.3 to 3.2 s to its first word cold).
21. A reply the caller stops or supersedes is silenced, not aborted: its model request runs on so its saves
    land (OpenAI sends tool calls after the words; a stopped "Thanks, Michael" lost the name).
22. While waiting for the yes to the read-back, the model's own question is dropped and the read-back
    question (or the rest of a cut read-back) is asked instead: a "Yeah" to "Is this the best number?" was
    taken as the yes to the read-back.
23. A model sentence of more than four words that the caller heard in the last reply is not said again.
24. A reply whose first sentence is refused is still read to its end for its saves (fuzz seed 293: a price
    sentence was refused, the stream was dropped, and the correction "Expedition, not Explorer" with it; the
    caller then confirmed the old vehicle).
25. When the model fails twice on a turn whose words are not a bare yes or no, the background read still
    saves what they said, and the next turn waits for it.
26. The rule exemption in decision 18 also covers a stretch of a line Deepgram made nothing of (fuzz seeds
    329 and 462: "I'm on [Highway 10,] near exit 42").
27. The background read behind a known line gets one retry (fuzz seed 609: it failed, and "Ford Explorer",
    already answered with "Got it. And who am I speaking with?", was never saved).

**End checks**: full suite 64 files, 2,987 tests passed (4 skipped), golden fingerprints unchanged; run
twice, the second time after every change but decision 27's one-line retry. 1,000 fuzz seeds on the new path:
clean after decision 27 (the runs before it found seeds 329, 462, 293 and 609, all fixed or explained above).

**Found at the very end, and fixed**: the gateway imported `CallSessionService` and `BusinessConfigService`
as types only. The gateway is registered in the telephony module on every pipeline, so Nest could not build
it and **the API would not have started on any pipeline**, the old one included. No test builds the Nest
application, so the suite passed. Found by starting the built API (`node dist/main.js`); fixed by importing
them as values. After the fix the API starts on `VOICE_PIPELINE=chatgpt`, and on `cascade` when ElevenLabs
values are present.

**`.env`**: I set `VOICE_PIPELINE=cascade` (that line only) and started the built API. It refused to start:
`ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` are required for `cascade` and are empty here. Left that way,
the API would not start at all, so I put the line back to `chatgpt` (the file is byte-for-byte as before).
With placeholder ElevenLabs values given in the process environment only, the API starts, the cascade
gateway listens on its path, and the line bank logs that it cannot make its lines (as it should with a
fake key) without stopping anything.

---

## Measured with real providers (3–4 December 2026)

**Keys on this machine**: OpenAI and Deepgram are set. **ANTHROPIC_API_KEY, ELEVENLABS_API_KEY and
ELEVENLABS_VOICE_ID are empty.** So the Anthropic adapter and the ElevenLabs voice are built and unit-tested
against fakes, but **not measured**, and every voice figure below is a stand-in (first audio 300 ms after its
words, the round trip measured to every provider from here).

### Text models (`measure-text-models.ts`, 20 short caller lines, real prompt, notes and tools)

| Model | First words median / p90 | First sentence median / p90 | Tools right | Words in reply |
|---|---|---|---|---|
| gpt-4.1-mini (first prompt) | 627 / 913 ms | 721 / 974 ms | 13 / 20 | 4 / 20 |
| gpt-4.1-mini | 708 / 1,140 ms | 842 / 1,430 ms | 11 / 20 | 19 / 20 |
| gpt-4o-mini | 688 / 786 ms | 816 / 882 ms | 10 / 20 | 11 / 20 |
| **gpt-5.4-mini** (default) | 902 / 1,398 ms | 945 / 1,401 ms | **18 / 20** | 19 / 20 |
| gpt-5.4-nano | 689 / 862 ms | 701 / 863 ms | 14 / 20 | 20 / 20 |
| gpt-4.1-nano | retired by OpenAI | | | |
| claude-haiku-5-5 | not measured: no key | | | |

With the first prompt gpt-4.1-mini answered 16 of 20 lines with a save and no words at all; the prompt now
says words come first. The older models also invented details on lines that had none (a name "John",
"can't move", location "unknown"); gpt-5.4-mini's two misses were re-saving a known detail and a null name,
both now harmless. **Default: gpt-5.4-mini**, because a wrong save is worse on a call than 200 ms. Cost: about
1,700 input tokens and 30 output a request; the 20 cost about 1 cent on gpt-4.1-mini. I do not have
gpt-5.4-mini's price; check it before relying on a cost per call.

### Recorded calls replayed (`cascade-audio-replay.ts`: real Deepgram, real Silero and Smart Turn, real gpt-5.4-mini, stand-in voice)

Median from the caller's last sound to the first audio sent, new path against the old path on the same call:

| Call | New | Old | Typical new turn (ms after last sound) |
|---|---|---|---|
| 073065aa | 2,271 ms (11 turns) | 2,251 ms (10) | end 256, words 640, clerk 645, first text 1,800–2,000, voice/frame 2,100–2,400 |
| d16a64b4 | 2,469 ms (13) | 1,644 ms (15) | same shape; Deepgram slow on turn 1 (1.5 s) |
| 7a0baa79 | 2,286 ms (13) | 1,981 ms (14) | same shape |

Where the time goes: our turn end ~256 ms (1,024–1,504 when the ceiling decides), Deepgram's settled words
~400 ms after that (a round trip after Finalize), the clerk ~5 ms, then **the model's first words 1.1–1.3 s
later**. That one stage is the whole difference. The voice here is a 300 ms stand-in; ElevenLabs may be slower.

Details saved, new vs old: on 073065aa and 7a0baa79 the new path saved the same service, location, vehicle and
name as the old path. On d16a64b4 it did not take "Pizza Corolla" as a make (the old path did) and did not save
"can't move". In all three the caller's audio answers the old receptionist's questions at the old times, so
some turns answer questions the new path never asked; read the replies with that in mind.

What a caller would have heard that is wrong (final run): on d16a64b4 the callback number was asked four
turns running (the caller's recorded answers did not fit the new questions, but four asks is too many); the
model sometimes says details back itself ("You said you need a tow on Saint Michael Avenue…") although the
prompt forbids it; on 7a0baa79 one model reply after the read-back still asked "Does that sound right?".

Spend: Deepgram about 17 minutes of audio, OpenAI about 200,000 input tokens. Well under one US dollar in all.

---

## Speed and OpenRouter brief (4 December 2026)

Commits `788ad6b` (voice through OpenRouter), `7b876a4` (questions counted when heard), `e4b63f3` (speaking split
from saving, early reply, acknowledgement, known follow-ups, no summaries), `549a2b1` (start-up test), `38c6fb4`
(reply-only measurement), `c79b46c` (text models through OpenRouter as a setting), `a9f6859` (voice samples),
`4876b02` (replay tool), `f8b28ea` (extraction saves every detail), and this log.

**Decisions**

- **A. Two model calls a model-written turn.** The reply model (`CASCADE_REPLY_MODEL`, default gpt-5.4-nano)
  gets a shorter prompt (`cascadeReplyPrompt`), no tools, the note in its reply-only form, and is streamed. The
  extract model (`CASCADE_EXTRACT_MODEL`, default gpt-5.4-mini) gets the caller's words, what the receptionist
  had just said, and tools only (`update`, `callback`, `end`): no prose. Callback and ending moved to the
  extraction, so the reply never decides them. A first sentence that is not a question is said at once; a
  question waits for the extraction at most 300 ms past the moment it is ready, and fully when one thing or
  none is left to ask (then a wrong question is the read-back said twice). A question is dropped while the
  read-back awaits its answer, and when the extraction makes the read-back due.
- **The business lookup tool was removed.** The business's facts are in the reply prompt; the lookup cost a
  second round trip on the turns where it was called.
- **B. The reply starts at our turn end** on the words so far (`EarlyReply`). It follows the words: when
  they change it restarts ("the words grew"); kept when the settled words match after normalising. Noise,
  empty words and a bare yes or no do not start one.
- **C. A recorded acknowledgement** ("Got it." / "Okay.") plays as soon as the words are in, on a model-written
  turn whose words are a detail; never two turns running, never for a question or a complaint. It plays as a
  filler (not in the history); the note says it was heard, and a reply sentence that only acknowledges is
  not said after it.
- **D. Known follow-ups added:** a plain service answer gets the location question; a location the rules
  call complete by a rule (not by default) is saved by the clerk itself (`judge: false`) and the next
  question follows; a yes to the callback number in a few words ("Yeah, that's the best number") gets the
  read-back. The extraction still reads the line beside them.
- **E. d16a64b4's number asked four times:** two counted asks plus two uncounted repeats
  (`talkedOfSomethingElse`, which let a repeat go uncounted when the caller spoke of something else). Fixed
  by G. Test: `NUMBER_DODGED` in the simulator (asked about time, apologising, "hurry up"): at most two
  number questions, then the read-back. It fails without the fix.
- **F. A model sentence that restates saved details is not said** (`summary-check.ts`): three kinds of
  saved detail named, or two with summing-up words ("so you…", "I've got…", "to confirm…"). The service
  counts only beside two others ("a tow for the Corolla" is a question, not a summary).
- **G. A question is counted when it is heard**, by the topics in the words the caller heard
  (`question_heard`), and only for asks, the number check and clarifications. With that on, the uncounted
  repeats are off.
- **H. `app-startup.test.ts`** builds the API and starts it on all four pipelines with placeholder keys; it
  fails on a type-only import of an injected service (checked).
- **I–K, M. Voice through OpenRouter** (`openrouter-voice.ts`, `CASCADE_VOICE_PROVIDER=openrouter`, the
  default): `POST /api/v1/audio/speech` with `response_format: pcm`, one request a sentence, started
  together and played strictly in order; barge-in aborts every request in flight. PCM is 24 kHz 16-bit mono
  (the response says so), so the existing 24 kHz to 8 kHz mu-law converter serves; anything else is refused.
  A ping every 20 s keeps the connection warm. The API needs no ElevenLabs key on this provider.
- **Text models through OpenRouter** (`CASCADE_TEXT_MODEL=openrouter`, not the default): added because the
  OpenAI account ran out of credit on 4 December 2026. Model names get their maker ("openai/gpt-5.4-nano");
  reasoning is set to none for every model there, as Claude Haiku 5.5 otherwise thought, unseen, and spent
  the whole reply on it.
- The simulator's stall test moved to 12.4 s: with the early reply, the old moment fell before any words.
- **The extraction saves every detail, whatever was asked** (`f8b28ea`). The first replays on real providers
  saved one detail in fourteen turns on d16a64b4, and no lead was made on any of the three calls: the extract
  model answered "none" to any line that did not answer the question just asked ("Michael." after "Who am I
  speaking with?" included), and never took "not moving" as what is wrong. The prompt now says to save every
  detail, that the problem in their words is the condition, and gives examples. Each extraction's outcome is
  journalled.

**Measured (real providers, 4 December 2026)**

Reply call alone (A, `measure-text-models.ts --reply`, 20 caller lines, first sentence):

| Route | Median | p90 | Ignored the note | Asked the wrong thing |
|---|---|---|---|---|
| gpt-5.4-nano, OpenAI direct | 912 ms | 1,666 ms | 2 | 0 |
| gpt-5.4-nano through OpenRouter | 687 ms | 812 ms | 1 | 0 |
| Claude Haiku 5.5 through OpenRouter | 826 ms | 990 ms | 0 | 1 |

The two ignored notes were a question asked when the caller said "hold on" and when they said goodbye. The
direct run was the last before the OpenAI account ran out of credit; its p90 includes one 4.5 s reply.

Voice through OpenRouter (N, `measure-voices.ts`, 20 sentences, warm connection, voice sarah):

| Model | First audio median / p90 | Whole sentence median / p90 | Cost |
|---|---|---|---|
| eleven-flash-v2.5 | 606 / 640 ms | 647 / 737 ms | $0.040 per 1,000 characters |
| eleven-flash-v2 | 696 / 753 ms | 715 / 787 ms | $0.040 |
| eleven-turbo-v2.5 | 688 / 838 ms | 707 / 864 ms | $0.040 |

OpenRouter sends each sentence nearly whole: first audio is close to the whole sentence's time.

Recorded calls replayed (P: real Deepgram, Silero and Smart Turn, gpt-5.4-nano replies and gpt-5.4-mini
reads through OpenRouter, the real Sarah voice, the takes recorded by the API). Median from the caller's last
sound to the first audio:

| Call | Now | Before this brief (300 ms stand-in voice) | Old path on the real call |
|---|---|---|---|
| 073065aa | 2,025 ms | 2,271 ms | 2,251 ms |
| d16a64b4 | 2,193 ms | 2,469 ms | 1,644 ms |
| 7a0baa79 | 2,192 ms | 2,286 ms | 1,981 ms |

All 38 turns: median 2,192 ms, p90 3,561 ms. By path (D): model-written 31 of 40 turns (first sound median
2,006 ms), known line 3 (1,481 ms), goodbye 3 (1,437 ms), fixed line 1, nothing said 2. On model-written
turns: our turn end 384 ms, Deepgram's settled words 713 ms, the model's first words 626 ms after the clerk
(1.1–1.3 s before A), the voice's first audio 615 ms after the sentence. Early reply (B) kept on 21 of 31
model turns: first words 581 ms after the clerk against 741 ms when not kept. Acknowledgement (C) on 5 turns,
heard 680 ms after the last sound (the model's reply on those turns came about 1.3 s later). The slowest
turn (8.3 s, 7a0baa79 turn 6) was the network: the model took 7 s for one sentence and Deepgram fell 5 s
behind in the same seconds.

Details saved now match the old path on all three calls (7a0baa79: "1 73rd Street", the old path "173rd
Street"; d16a64b4: "Toyota" filled in for "Pizza Corolla", marked inferred), each was read back and
confirmed, and a lead was made on all three.

**Still wrong on the replays:** after a read-back the reply model asks things of its own ("Is the car in a
safe spot…?", "Are there any lights on the dash?"); one model-written check of a single detail ("Did I get
your vehicle as a Corolla?"); a refused question costs a second model call (0.6–1 s). The caller's recorded
answers fit the old receptionist's questions, not these, so some turns are not a fair test.

**What stays model-written:** questions and complaints, small talk, line checks, unfinished lines, asks for
time, why-questions, corrections, a detail with a question, a location the rules do not positively call
complete, answers with several details, vehicles and conditions the plain-answer rules do not catch, and
anything during the read-back other than a bare yes or no.

**End checks.** Full suite: 3,013 passed, 0 failed (before the cutter fix below). 1,000 fuzz seeds: the first
run hung on seed 229. The sentence cutter looped for ever on a number before a stop ("…at Highway 10. A
driver…"), which on a real call would stop the whole process and every call on it; fixed in `09048c5`, with
the cutter's first tests. Run again: 997 of 1,000 hold every rule. Open:
- seed 534: a reply's audio sent again after another's had begun (two voices);
- seed 731: "My name is Jacob." had no reply for 8.2 s;
- seed 901: a location said slowly in pieces saved with its repeats ("Highway 10, I'm Highway 10, I'm on
  Highway 10, near exit 42…") and confirmed so.

`.env` left as it was: with the OpenAI account out of credit, the default text route gives no replies.

---

## LONG RUN brief (4 December 2026)

### Part 1: faults from real call df64611e (done)

Each item has its test in `testing/cascade-real-call-df64611e.test.ts` (24 tests), built from the call's own
turns, plus tests beside the new modules. After each item: the changed files' tests and 200 fuzz seeds.

| Item | Commit | What was done |
|---|---|---|
| 1 Late words | `7486ef2` | An empty turn waits while Deepgram is behind the audio (`LiveWords.caughtUpTo`); a filler covers it; "I didn't catch that" only when it has caught up and found nothing, never once the caller has the floor again. The simulated Deepgram can now run behind (`lagMs`). |
| 2 Half answers | `65b70e7` | `cascade/fragments.ts`: words ending mid-phrase, or the caller going on within 1.5 s, make a fragment; its saves are held, the parts read as one answer; a location in pieces keeps no piece twice. A recorded "Go ahead." if they do not go on. |
| 3 Phone numbers | `21f7815` | `cascade/phone-words.ts`: figures or words, any grouping, 7–15 digits, any country. A number that does not come through gets "That number didn't come through. Could you say it again, slowly?" (two wordings). A refused caller ID is never read back; "I don't have another" closes the question; the lead says no callback number was confirmed. |
| 4 Service | `7130790` | `cascade/service-words.ts`: "Something else" gets "What do you need help with?"; a model question on another topic is refused while the service is open; a service named after closing is kept (`CallSessionService.recordLateDetail`). |
| 5 Locations | `6af0349` | Strict rules on the cascade path (two roads in one sentence; a landmark needs a name); the judge lifts a rule-partial location only at 0.8; the read-back gives a partial location as its road or not at all, a complete one cut to ten words. |
| 6 Names | `4c440b8` | `doubtfulName`: a name one letter from a vehicle word said on the call, or not name-like, is checked once by the clerk. |
| 7 Closing | `468d474` | A question is cut and said whole or not at all; the judge closing the call says the goodbye at once; no question once closing; a yes in more words to the read-back is taken. |
| 8 Vehicle | `7c413ba`, `4789551` | No make-and-model ask once a kind and a year are saved; at most two vehicle asks in a call. |
| 9 call:audio | `de9b4cf` | `callerTurns` reads the cascade's own turns (`cascade/turn`) and the words it used (`cascade/words`, joined turns marked); `--transcribe` asks Deepgram alone on a cascade call. Run on df64611e: 22 turns, all wavs, transcript and decisions written. |

**Left out**: nothing the items asked for.

**Decisions the brief did not cover**

1. **A number that cannot be put in E.164 without a guess is saved as said** (digits, with "+" if said),
   cascade only (`SlotValidationContext.anyCountry`). The older paths still accept North American and
   E.164 numbers only.
2. **A late service is written onto the record that already exists**: the callback's reason or the lead's
   notes get a line, and a `FIELD_EXTRACTED` event is logged. No new lead is made after closing.
3. **The judge's upgrade floor is 0.8 on the cascade path only** (the call's partial location was lifted at
   0.61). The 800 ms wait for the judge was already the save timeout; it is unchanged.
4. **The name check is the cascade path's one clarification.** `MAX_CLARIFICATIONS_PER_CALL` stays 0 for
   every other doubt, which is left to the read-back as before.
5. **"car" and "bike" are not vehicle words for the name check**: "Mike" is one letter from "bike".
6. **A yes in several sentences** is taken when the first opens with a yes-like word and every sentence
   agrees or thanks (`agreesInFull`); `readYesNo` alone refuses multi-sentence lines.
7. **The goodbye waits up to 4 s** for a caller who is speaking over it before hanging up, so late words are
   read.
8. **Statement clauses are still cut early**: only a clause that opens a question waits for its sentence. A
   statement that then failed a check could still be cut; I kept the early cut because it is the speed of
   most replies. Revisit if the rehearsal shows it.

**Seen in the tests and left for Part 3**: the early reply asks "Where are you right now?" again after a
partial location; "What's wrong with it?" can be asked twice; the name can be asked twice in a row in other
words; a goodbye can be cut by barge-in.

### Part 2: safeguards lost in the rewrite (done)

**Audit (item 10).** Two read-only passes: one over the old gateway (`realtime-voice.gateway.ts`), its reply
machine (`kernel/reply.ts`), the floor and the action note; one over the 103 commits since 16 November. The
cascade shares `conversation/*`, the floor, own turns, playback, live words and the caller-words readers, so
anything living there is in both paths unless gated. 38 behaviours that protect a caller:

| Behaviour | Where it lived | In the new path? | Ported now, or why not |
|---|---|---|---|
| Late words are not empty words | gateway `wordsWaitOver`, reply.ts | yes | item 1 (`waitForLateWords`) |
| No "didn't catch that" over a caller speaking; once only; a noise gets nothing | gateway `notCaught`, `wordless` | yes | `noWords` |
| Waiting on a sentence broken off | `waitForMore` 'broke off' | yes | item 2 (`endsMidPhrase`, "Go ahead.") |
| Patience for answers people think over (an address) | `waitForMore` 'thinking it over', AI_REALTIME_PATIENCE_MS | partly | **ported**: 600 ms more for a non-whole answer to a `THOUGHT_OVER` question (`thinkingItOver`) |
| Spelling a name | `spellingName` | no | not ported: off in .env (AI_REALTIME_SPELL_NAME=off); item 6's name check covers the doubtful name |
| Words carried over a dropped reply | `unansweredWords`, `carried` | yes | `unansweredFrom`, `wordsOf(turn, from)` |
| Stale reply dropped when the caller takes the floor; history keeps only what was heard | floor, reply.ts `dropUnheard` | yes | `dropUnheard`, `history.heard`, `unheard` in the note |
| Questions never heard not counted | floor `ask.unheard` → `unask` | yes | counted when heard (`question_heard`) |
| Unheard read-back question not counted | `COUNTED_ASK` + `unask` | no | **ported**: `ask.unheard` for AWAIT_CONFIRMATION sent to the intake |
| Safety advice given again if talked over | floor `ADVICE_TAIL_MS` → `unask` | no | **ported**: `ask.unheard` for HANDLE_SAFETY; line replies now carry the plan they put |
| A cut read-back is finished from where they stopped hearing | floor `read_back_cut` | **no (broken)** | **fixed**: the stopped reply was looked up after stopping had removed it, so `read_back_cut` never fired on the cascade |
| Two-ask limit | next-action `MAX_ASKS` | yes (shared) | — |
| "What?" is not a try; the question put again plainly | intake `notCaught` | partly | **ported**: the "said again" check no longer refuses the question after "What?" |
| "I don't know" / "I already told you" closes a question | intake `callerUnsure`, `saidAlready` | yes (shared) | — |
| Complaint owned with no apology; sorry once a call | action note, `saidSorry` | partly (prompt only) | **ported**: apologies heard are tracked; a second is refused before it is said; "no apology" in the complaint rule |
| Asked why, the reason first | `reasonFor` | yes | turn note |
| Longer wait after "hold on" | `isPatient` → 25 s | yes | `checkIdle` |
| A refused save's reason reaches the next line | `runTools` | partly | **ported**: every save's refusal (the clerk's own too) goes into the next note, except a number already told to the caller |
| Silence check-in; caller let go even if the backend fails | `handleSilence` | partly | **ported**: no "Still there?" if they spoke meanwhile; own count when the intake fails |
| A failed state read says nothing | — | no | **ported**: the question on the table (or the not-caught line) instead of silence |
| Never greet twice | `greetingSaid` | yes | `start()` |
| A few senseless words over the greeting get "How can I help?" | `overGreeting` | no | **ported** (`GREETING_AGAIN_LINE`, recorded) |
| A click written as one or two words is noise | `isBlip`, 120 ms | no | **ported** (yes, no, okay kept) |
| The receptionist's own words come back as the caller's | `isEcho` | no | **ported** (4+ words found in the last heard reply) |
| "Hello?" said over a reply is answered by the reply | `isPresenceCheck` in overlap | partly | **ported** |
| Filler fits the line ("Let me see." to a question) | `fillerKind` | partly | **ported** (question or turn by the words so far) |
| Ack never two turns running; a reply that only acked is followed by the question | `ackAtTurnEnd`, `followBareAck` | yes | `plannedAck`, end of `modelReply` |
| Price and arrival-time guardrails; second question | `checkGuardrails`, `stopStrayQuestion` | yes | `take()` |
| Callback number asks limited | `MAX_ASKS` | partly | **ported**: "say it again slowly" twice at most, then the counted question |
| A read-back correction may ask which detail | next-action `anyQuestion` | partly | **ported**: the hold on questions while the yes is awaited lets them through during a correction |
| Goodbye rules; nothing asked once ending | reply.ts `beginEnding` | yes | item 7 |
| Hang-up loses nothing | `teardown` | yes | `releaseHeld`, `lateDetail` |
| Max call length | `callTooLong` | yes | `limitTimer` |
| Reply stall and model failure | `REPLY_STALL_MS` | yes | `armStall`, `modelFailed` |
| Transcriber stall and reconnect | `liveStalled` | yes | `armHealth`, `cannotHear` |
| Saves held to the caller's words; no detail from a complaint | intake `unfoundedStated` | yes (shared) | — |
| Location and read-back wording rules | location.ts, spoken-lines | yes (shared) | — |
| Disputed transcripts kept as not clearly heard | `hearingOfTurn` (two transcribers) | no | not ported: one transcriber. Deepgram's confidence is journalled only; the read-back is the check. Revisit if the rehearsal shows misheard details kept |

Headline: of 38, **15 were missing or partly there**; **14 are ported now** (one of them a fault in the
cascade's own wiring), **2 are left out** with the reasons above (spelling a name, two transcripts).

**Tests (item 11)**: `testing/cascade-safeguards.test.ts` (8 calls): safety advice talked over is given again in
other words; an address said with a pause is read as one answer; sorry once; a number that never came through is
asked for again twice at most; "Hello?" over a reply; senseless words over the greeting; a quiet caller let go
with the intake failing; a plain call unchanged. 453 cascade, kernel and line tests and 200 fuzz seeds pass.

**Decisions the brief did not cover**

1. **Patience is 600 ms from the turn's end**, the old path's setting, measured from the turn end so the wait for
   settled words counts toward it. Only for answers that are not whole (`completeAnswer`).
2. **Echo needs four words or more** that the caller heard in the last model reply; shorter matches are common
   words.
3. **A reply's `asked` is the clerk's state when it was made**, not the plan field: the judge moves the state
   without always sending a plan.
4. **Found, not fixed here**: the early reply is begun on the plan from before the turn, so on the danger call
   the model said the safety advice a second time to a caller who had heard it. Part 3 takes the questions
   away from the model, which removes this route.

### Part 3: the clerk leads (done)

| Item | What changed | Test |
|---|---|---|
| 12 | An answer, a detail or an acknowledgement gets the clerk's own line, chosen after that turn's details are read (`answer()` → `clerkSays`); the reply model is not called | `cascade-clerk-leads.test.ts` item 12: a plain tow makes a lead with no reply request |
| 13 | A question, a complaint, small talk or a line check goes to the model with an answer-only note: ONE short sentence, no question, no topic, no details said back. Only the first sentence is taken; a refused one is written once more, then "Okay." and the clerk's line. The clerk's line follows the sentence | item 13: why / complaint / small talk each get one sentence with no question; the model is asked only on those three turns |
| 14 | `CLERK_LINES`: every question wording with no name, road or vehicle in it, the service follow-ups, the number-again lines, the price and arrival answers, the read-back question and the take-your-time line are recorded at start in the current voice. `clerkLine` never picks the wording said last when the question has another. Lines with a detail in them are voiced live | item 14: question lines come from recordings; no line said twice running |
| 15 | A stored ack ("Okay." / "Got it." / "Alright." / "Right.") plays when a detail turn's words are in, never the one played last, none before an answer to a question or complaint | item 15: acks first on their turn, never repeated back to back, none on the why / complaint / small-talk turns |
| 16 | Several details in one turn: the clerk's line is chosen after the read, so it asks about something not said | item 16: "I need a tow, my name is Mike, my Honda Civic broke down on I-95 at exit 12" saves all five, and the next question is not about service, name, vehicle or road |

**Decisions the brief did not cover**

1. **The clerk's line after a model sentence is voiced live**, joined to the sentence: a recording sent after a
   live sentence would be heard first (recordings go out whole the moment they are chosen).
2. **The clerk waits for the read at most 2.5 s** (`CLERK_READ_WAIT_MS`), and not at all when the clerk saved the
   detail itself (a location answer) or the words were a plain answer it reads itself. Past 2.5 s it asks on what
   is saved; a late save still lands and the next line accounts for it.
3. **An "unknown" line that saved nothing and left the plan unchanged goes to the model**, not the clerk: it is
   probably something the caller wanted answered, and repeating the question at them is what df64611e did.
4. **The early reply (brief B) is begun only for lines the model answers**, with the same answer-only note. This
   also removes the Part 2 finding: the early reply could no longer ask a stale question.
5. **A recorded line now counts as heard for the turn** (`firstFrameAt`, and the turn's words are no longer carried
   into the next): before, every turn answered from a recording had its words read again with the next turn's.
6. **Multi-part clerk lines** (an answer then the question, two recordings) are tagged `part` so "one reply per
   turn" still holds.
7. **The simulated model's "asks its own question" fault** now fires on the answer-only note too, so the refusal is
   exercised.
8. **A year is not the start of a phone number** (`saysAYear`): fuzz seed 45 held "It's 2019." as part of a number
   while the number was asked, then lost it when Deepgram stalled. One figure from 1950 to 2049 and nothing else.
9. **The simulator reads a joined turn whole**: when a half answer is read again with what followed it, the
   scripted model now saves what both parts say, as a real model reading the joined words does (seeds 143, 189).

**Tests rewritten**: the simulated-call tests that expected a model reply on every turn (A, B, slow / failing
model, rule breaker) now run on a call with questions, a complaint and small talk in it (`ASKS_AND_ANSWERS`),
because a plain call no longer calls the reply model at all.

**Seen, not fixed here**: a known line waits for the read, so the clerk's question lands ~1.6–1.9 s after the
last sound in the simulator (the ack is heard at ~0.5–0.7 s). Part 5 measures this on the replays.

Cascade tests (70), cascade module and journal tests (97) and 200 fuzz seeds pass.

### Part 4: the open fuzz faults (done)

Each seed was first run on the code from before the LONG RUN (a separate worktree at `38851f6`) to see its
mechanism; two of the three passed on the new code only because the turn path had changed, so each was fixed at
its cause, not taken as fixed.

| Seed | Fault | Cause | Fix | Test |
|---|---|---|---|---|
| 534 | Two replies' audio sent mixed (two voices) | A reply began while the voice was still making the one before; each one's frames went to Twilio as they came | A reply's audio waits until no earlier live reply is still being made, then goes in order (`replyStillComing`, `waitingAudio`) | `cascade-fuzz-faults.test.ts`: the rule case by case, seeds 534 and 997 |
| 731 | "My name is Jacob." unanswered 8.2 s | The model failed, a slow retry was refused, and a slow retry again: no limit on the chain | The model has 3 s after the words, across failures, refusals and retries; past it "Okay." and the clerk's question (`MODEL_DEADLINE_MS`). A model failure now falls back to the clerk's line too. The read wait counts from the words, not from the sentence. A request given up is no longer waited on (`untilAborted`; the early reply's replay stops on abort) | a call whose model takes 6 s gets "Okay." and the next question 3 s after the words |
| 901 | A location said as Deepgram reconnected saved with its start twice | A new connection's words and the stalled one's running text for the same audio were both kept | For the cascade only (`newConnectionWins`), a new connection's words replace an older one's over the same audio; the older keeps what it heard before them | `live-words.test.ts` (both settings), seed 901's location has no repeats |

Found on the way, and fixed:

- **Seed 815: words said as Deepgram stalled reached no connection.** The new connection was sent only the last
  1.5 s, but the old one had stalled before the caller began. It is now sent the audio from where the old one got
  to (up to 6 s back). Test: seed 815's "I'm at 5532 Big River Drive" is heard and saved.
- **Seed 869: no line at all** after a plain yes (8 s of silence). With the door left open once ("Whenever you need
  a tow…"), the clerk had nothing left to say. It now asks what they need again, in another wording.
- **Seeds 958 and 940: a half line never written down** when what followed it was lost to a stall, or the caller
  hung up. It goes in the transcript as heard, with nothing saved from it.

**Decisions the brief did not cover**

1. **The simulator was wrong in three places, and was fixed**, because each made a fault look real or hid one: a
   reconnected Deepgram reported the whole line, even words from before the audio it was sent; a line begun while
   it was reconnecting was heard twice; a turn re-read with a noise after it lost the first part's saves.
2. **The fuzz invariant "caller line lost" now accepts turns the gateway judged a sound** (blip, echo, a word over
   the greeting), as it already did noise: the reason is in the journal, and the realtime path does the same.
3. **The deadline is 3 s after the words**, not after the turn end: the words can be late (item 1), and the model
   cannot start before them.

1,000 fuzz seeds hold every rule. Cascade, realtime and module tests: 1,828 pass.

### Part 5: speed (done)

**Item 18: why call df64611e's worst reply took 5.1 s, and the voice up to 1.3 s.** From the call's journal
(times from the caller's last sound, turn 3, "Hi. How's it going?"):

| Stage | At | Took | Why |
|---|---|---|---|
| Our turn end | 0.32 s | 0.32 s | Smart Turn, normal |
| Deepgram's settled words | 0.62 s | 0.30 s | normal |
| The model's first words | 1.82 s | 1.20 s | the early reply was begun on "Hi. How's it", dropped when the words grew, begun again, then waited for the clerk and the judge (about 0.75 s) before it was used |
| The voice's first audio | 3.90 s | **2.06 s** | the call's first live sentence: OpenRouter's speech route was cold. The ping every 20 s keeps only the connection to OpenRouter open |
| First frame sent | 5.11 s | **1.21 s** | held: Deepgram heard the caller start again just as the audio arrived, and the floor does not start over a caller. Correct |

The voice's start on the other turns: 0.45–0.75 s for most, 1.1–1.3 s on four. Length explains part of it
(the 198-character read-back took 1.27 s: OpenRouter answers a request nearly whole), but "Thanks." also took
1.28 s once, which is OpenRouter's side and not ours.

Fixed (ours):
- **The speech route is woken as each call opens** with "Okay.", asked for and thrown away (five characters a
  call, about $0.0002), so the first real sentence does not pay for a cold route. On for live calls only
  (`primeSpeech`). Not yet seen on a real call.
- **A sentence over 90 characters is sent in pieces** where it pauses (each at least 25 characters), all asked
  for at once and played in order, so first audio no longer waits for the whole read-back.
- **The model's 1.2 s on turn 3 is gone from the clerk's turns** (Part 3: the model is not called on a detail),
  and is now capped at 3 s after the words on the turns it does answer (Part 4).

Not ours: the 1.2 s hold (the caller was making sound), and OpenRouter's own variance.

Tests: `openrouter-voice.test.ts` (the read-back's pieces; numbers with commas left whole; priming on request,
off by default).

**Item 20: Deepgram's streaming voice (Aura-2), measured only, not switched.** The same 20 lines, one at a time on
one warm connection, from this machine, 4 December 2026 (`measure-aura.ts`; the current voice by `measure-voices.ts`):

| Voice | First audio median / p90 | Whole line median / p90 | Price |
|---|---|---|---|
| Aura-2 Thalia (Deepgram, WebSocket, phone audio asked for directly) | **335 / 343 ms** | 1,461 / 2,126 ms | $0.030 per 1,000 characters |
| ElevenLabs Flash v2.5 Sarah through OpenRouter (current) | 699 / 769 ms | 754 / 887 ms | $0.040 per 1,000 characters (OpenRouter's figure) |

Aura-2 starts about 0.36 s sooner and streams the rest as it speaks (the whole line comes in real time); the
current voice sends each sentence nearly whole. Samples to listen to: `apps/api/.cache/voice-samples/aura-thalia.wav`,
`aura-andromeda.wav`, `aura-helena.wav`, beside the existing ones. Switching would also mean re-recording every
stored line in the new voice. Not done: the brief says measure only. Cost of both runs: about 7 US cents.

**Item 19: after Part 3, the three recorded calls replayed** (`cascade-audio-replay.ts 073065aa d16a64b4 7a0baa79`,
real Deepgram, turn models, OpenRouter models and voice, the clerk's lines recorded up front as the API records
them; 4 December 2026). The replay now prints the share of turns whose first sound was a stored recording, and
first sound by path.

| Call | Turns answered | Stored audio first | Clerk line (known line) median | Model median | All turns median |
|---|---|---|---|---|---|
| 073065aa | 11 | 5 (45 %) | 862 ms (7 turns) | 2,712 ms (4) | 1,985 ms |
| d16a64b4 | 13 | 2 (15 %) | 898 ms (6) | 2,425 ms (7) | 2,189 ms |
| 7a0baa79 | 14 | 6 (43 %) | 1,405 ms (6) | 2,690 ms (6) | 2,131 ms |
| **All three** | 38 | **13 (34 %)** | **1,127 ms (18)** | **2,425 ms (17)** | — |

Last sound to first audio by path, across the three: a stored acknowledgement first, median 898 ms (12 turns);
a clerk line, median 1,127 ms (its slow ones, 1.8–2.6 s, are lines with a name or vehicle in them, voiced live,
with no acknowledgement in front because the turn's words came late); a model reply, median 2,425 ms, p90 about
3.2 s. The model turns are the caller's questions and chat, and more of them than on a live call: the recorded
caller was answering the old receptionist, so on this path many of their lines land as off-script remarks.
The rehearsal (Part 6) measures the same split with a caller who answers what was asked.

Decision not covered by the brief: the share counts a turn as stored when its first frame came from a recording
other than a filler (an acknowledgement or a clerk line); a filler in front of a model reply does not count, as
it answers nothing. Spend: about 15 US cents (6.5 Deepgram minutes, the voice's characters, the models' tokens).

### Part 6: rehearsal with a talking caller (done, two runs still fail on read-back length)

**The harness (item 21)**: `testing/cascade-rehearsal.ts` (`22281db`). A caller played by gpt-5.4-mini through
OpenRouter is given a persona and the facts of its breakdown and answers whatever the receptionist says. Its lines
are voiced by OpenRouter's speech route in another voice (Brian), turned into 8 kHz mu-law with a little line hiss,
and sent to the real cascade gateway as Twilio frames in real time. Deepgram, Silero and Smart Turn, the clerk, the
models and the current voice (Sarah) all run as on a call; the database is the in-memory session. Run:
`CASCADE_REHEARSAL_DIR=<dir> npx tsx src/integrations/telephony/twilio/testing/cascade-rehearsal.ts [a b ...] --runs 2 --parallel 2`.
It writes each run's journal and score, prints the transcript, a score table and the spend (OpenRouter key usage
before and after, Deepgram minutes).

**Scenarios (item 22)**: a to l as the brief lists them, each run twice. The caller pauses ("...") for 1.6 s in c,
is silent for 10 s in i, and hangs up after its fourth line in l.

**Scoring (item 23)**: each expected detail right, wrong or missing; the callback number; a question asked twice
(by topic, from what the caller heard); a question about something already said; a silence over 3 s from a caller
line's end to the next receptionist audio; "didn't catch that" over a line that had words; the read-back said,
correct (location and vehicle, no refused number) and under 8 s; lead or callback as expected; median first sound.

**First run against last run** (24 runs each; the last full run is after round 3 of the fixes):

| | First run | Last full run |
|---|---|---|
| Runs passing every check | 3 of 24 | 22 of 24 |
| Details saved right | 108 of 110 | 110 of 110 |
| Runs with a question asked twice | 10 | 0 |
| Runs asking about something already said | 7 | 0 |
| Silences over 3 s | 0 | 0 |
| "Didn't catch that" with words there | 0 | 0 |
| Read-back correct | 19 of 21 | 22 of 22 |
| Read-back over 8 s | 14 of 21 | 2 of 22 (both scenario f) |
| Lead or callback right | 23 of 24 | 24 of 24 |
| Turns whose first sound was stored audio | 53 % | 53 % |

The scorer was corrected between the two (see decisions), so the first run's counts are as that scorer gave them.

**Scenario f after the last full run**: f1 read the place twice ("at 300 Reunion Boulevard, going to 300 Reunion
Boulevard...", 11.9 s); fixed in round 4. A rerun found f2's "a tow to 300 Reunion Boulevard" saved as the
destination and the pickup lost (a callback, not a lead); fixed in round 5. The second rerun: both runs saved every
detail and made a lead; both read-backs were 8.6 and 9.3 s; one run said "I didn't catch that" before the caller
spoke (round 6). **Still failing**: scenario f's read-back is over 8 s, because a 12-digit foreign number read digit
by digit takes about 4 s on its own.

**Timings by path, last full run** (last sound to first audio; 167 turns):

| Path | Turns | First sound median / p90 | Own line median |
|---|---|---|---|
| Clerk's known line (ack first) | 107 | 576 / 1,895 ms | 1,561 ms |
| Fixed line | 24 | 1,282 / 1,683 ms | 1,327 ms |
| Goodbye | 22 | 1,248 / 1,531 ms | 1,248 ms |
| Model answer | 14 | 2,139 / 2,935 ms | 2,139 ms |
| All | 167 | 821 / 2,103 ms | 1,514 ms |

First run, same split: known line 567 ms (own line 1,530), fixed line 1,241, goodbye 1,267, model 2,678 (p90 3,468).

**Fixes (item 24)**, each with its test in `testing/cascade-rehearsal-faults.test.ts` unless named:

| Round | Commit | Fault (run) | Fix |
|---|---|---|---|
| 1 | `9d2b081` | Goodbye after the first sentence (f2) | The model's end_call or callback is done only when the caller's words ask for it (`caller-intent.ts`) |
| 1 | | Caller ID asked again after it was said out (d1, e1, h1) | The number they call from, said with a yes, confirms it |
| 1 | | Eight read-backs (e1) | At most three read-backs and two "What should I change?", then the call ends for confirmation on the call back |
| 1 | | "Near some gas station" taken as a place (g1) | A generic kind after some / a / any names no place (strict rules) |
| 1 | | A line for a turn the caller went on from (f1, c1) | Not said; a line with no audio is not heard or counted |
| 1 | | "Still there?" under a long line (b1, k) | The wait restarts when a line begins |
| 1 | | "c x five" not the CX-5; "rental Kia Sorento" as the kind (k, f1) | Spoken model names read as written; the kind is a kind word |
| 1 | | House number lost (h2) | Words ending on a comma are waited on for 2 s |
| 1 | | The model's answer cut at a comma (d1) | Cut at sentence ends only |
| 1 | | "20 team" saved as 2020 (g2) | A two-figure year only as people say one |
| 1 | | 9 s read-backs (a) | A long place read as its street address or highway spot (`next-action.test.ts`) |
| 2 | `599bf7e` | "Can you still drive it?" after "It's dead." (j2) | A late read: the clerk waits up to 2.5 s more rather than plan on the rules alone |
| 2 | | "Oliver Hart," met with "Go ahead." (f2) | A comma with nothing after it, once waited on, is a finished line |
| 2 | | "1540 Oak Lawn, not 1450" saved as said; a landmark replacing the address (e, c2) | A correction keeps what it puts right; a landmark alone is added to a findable place (`location.test.ts`) |
| 2 | | Read-backs at 9.7 s (d1, g2) | Highway spot as road and marker; a named vehicle by make and model (`next-action.test.ts`) |
| 3 | `832675f` | Service asked twice after "Something else. Something else." (j2) | One thing said over is read as said once (`saidOnce`) |
| 3 | | Read-backs at 8.4 s (d) and "plus 4 4 7, 7 0 0..." (f) | A caller ID just confirmed is not said again; a foreign number grouped by its country code (cascade only) |
| 4 | `89887b2` | Place read twice (f1) | A destination that is the pickup place is not kept (`samePlace`) |
| 5 | `2b66a26` | Pickup saved as the destination, lead lost (f2) | A destination the model marked as guessed, with no place given yet, is the place |
| 6 | `cf4f3cf` | "I didn't catch that" before the caller spoke (f2) | A turn opened by words with none of its own is not answered. **No test**: no simulation reproduces it yet |

**Decisions the brief did not cover**

1. **The caller is gpt-5.4-mini, its voice OpenRouter's Brian**, both through OpenRouter: different from the
   receptionist's voice, and nothing calls OpenAI directly.
2. **Two runs at a time** (`--parallel 2`): a full pass takes about 10 minutes, not 20. Not measured: whether two
   calls at once on this machine slow the timings.
3. **The scorer was corrected twice, not to make runs pass**: questions are counted from what the caller heard
   (the first version counted planned questions); scenario d may ask the name twice, because the caller asks
   "why do you need that?" in place of answering; the read-back judged is the last full one (a caller who corrects
   a detail hears it again), and the longest is timed.
4. **Scenario e now corrects the house number** (1450 to 1540) rather than a detail the receptionist never reads
   back.
5. **A foreign number is not shortened in the read-back** to meet 8 s: the read-back is the caller's one chance to
   catch a wrong digit.
6. **The phantom-turn rule (round 6) is in without a test of its own.** The likely cause is words Deepgram gives
   without a place in the audio, which `wordsCame` places "now"; the turn detector is shared with the older path, so
   it was not changed. Simulated late, duplicate and unplaced finals did not reproduce it.
7. **A synthetic caller speaks more cleanly than a real one**: plain words, no noise in the room, no accent, a
   steady pace and patience. Passing here does not prove a real call.

**Spend for Part 6**: about $2.95 (five rehearsal runs, $0.06 to $0.89 each).

### Finish (item 25)

- Full suite once (`npm test`): shared 39 and API 3,093 tests pass, 4 skipped.
- 1,000 fuzz seeds on the cascade path: no failures.
- `npm run build` (shared, then API): clean.
- The API started on the current `.env` (cascade, OpenRouter text models, Sarah): all routes mapped, "Cascade
  voice gateway listening", "Listening on port 3000", no errors; stopped after 30 s. Its startup line names the
  text models `openai:openai/gpt-5.4-...`: that is the client's wire format, pointed at OpenRouter's URL.
- **Spend for the whole LONG RUN**: about $3.20 of the $8 limit (OpenRouter and Deepgram).


## Understanding in context (4 December 2026, after real call abfbb3e4)

Call abfbb3e4: "Yeah." and "I need that too." to "Is it a tow you need, or something else?" were read as no detail
three times; the service was asked six times and nothing else; the model said "the towing team will call you" with
nothing sent; "I need that too", written "I need that to", was taken for half a line and "Go ahead." said over the
caller.

Built (commits abf6c2d..e15cb0e, not pushed):

- **Understanding** (`cascade/understanding.ts`): for every caller turn, what the reply means as an answer to the
  question asked word for word (yes, no, the option, a detail, don't know, none) and what else the caller did
  (asked, complained, small talk). The clerk's word rules read the lines they are certain of; the rest go to
  gpt-5.4-mini in a request of its own beside the save. The model's reading is settled with the word rules
  (`settleUnderstanding`), and what it means is done (`meaningOf`, `applyMeaning`): a yes to the tow question saves a
  tow, a yes to the number confirms it, "don't know" closes the question.
- **First try failed**: understanding asked in the save's own request made the save stop saving names and places
  (scoreboard 79.6% against 86.7% before). The save is back to its old request, unchanged.
- **Two asks, then the next topic** on the cascade path (no open-door hold); the clerk never puts a question whose
  asks are used; "something else" still gets its one follow-up.
- **No promises** of a call or help under way before a lead or callback: in the note, refused in the sentence check,
  out of the system prompt; the silence goodbye promises a call only when one was made.
- **"that to"** at the end of a line is "too".
- **Scoreboard** (`cascade/scoreboard`, `npm run cascade:scoreboard`): the 324 caller lines of the 24 journals on this
  machine, labelled (48 marked unsure); `--live`, `--replay`, `--rules`, `--unsure`.
- **Personas m to q** in the rehearsal, from the real transcripts; a third ask and a promise before the read-back are
  hard failures; the first scenario named is no longer dropped when `--parallel` is not given.

**Scoreboard** (gpt-5.4-mini, second live run; after replayed on that run's model outputs with the final code):

| | answer | also | both | certain labels only |
|---|---|---|---|---|
| before | 90.7% | 94.4% | 86.1% | 87.0% |
| after | 94.8% | 94.4% | 89.5% | 91.3% |

**Rehearsal** (personas, twice each): n 2/2 pass, q 2/2 pass; m 0/2 (lead and all details right both times, failed
only the harness's asked-twice rule on the location detail follow-up); o 0/2 (service asks used by questions back:
callback, not lead; a number misheard as "8 Weaven Scene 4098408" saved as 84098408 over the confirmed caller ID); p
0/2 (both location asks used by complaints: callback, not lead).

**Open**: an ask answered only by a complaint or a question back still counts as one of the two; a partial number
replaces the confirmed caller ID; the old save's junk saves ("There am I" as a location, "Schaut zu" as a name);
"Yes, this is Michael." said by the receptionist (m2). No real call on this code yet.

**Spend**: about $0.88 (scoreboard two live runs $0.45, rehearsal 12 runs $0.43).
