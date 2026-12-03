# Cascade build log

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
