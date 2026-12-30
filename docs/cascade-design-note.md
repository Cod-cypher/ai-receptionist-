# Cascade pipeline: design note (stage 0)

> **Note, 30 December 2026.** The `chatgpt` (OpenAI realtime) and `stream` voice pipelines were removed from the code on 30 December 2026; they are in git history at commit `c7959a5`. Where this document describes them, their files (`realtime-voice.gateway.ts`, `openai-realtime-conversation.ts`, `realtime-instructions.ts`, the realtime simulator, replay and fuzzer) or their settings (`AI_REALTIME_*`, `AI_TRANSCRIPTION_*`, `AI_TTS_*`), it describes code that is no longer there, and `npm run realtime:check`, `realtime:eval`, `realtime:explain`, `call:replay`, `call:fuzz`, `call:regress` and `voice:check` no longer exist. `VOICE_PIPELINE` is now `gather` or `cascade`. The rest of this document is left as it was written.

Branch `feat/cascade`, from `feat/conversation-fixes` at e395e88. No code changed.

Provider keys in `.env` (names only): `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `TYPESAFE_API_KEY`, plus `AI_PROVIDER`, `AI_OPENAI_RESPONSE_MODEL`, `AI_ANTHROPIC_RESPONSE_MODEL`.

Today the text-model interface has no tool calls; ElevenLabs streams `ulaw_8000` over HTTP on Turbo v2.5; the old `stream` pipeline (427 lines) has none of the floor, playback or own-turns work.

## A. Two routes

**Route 1: a new `RealtimeConversation` under the existing gateway.**
- **Added:** one class of about 800 lines that answers `requestResponse`, `submitToolResults`, `addNote`, `truncate` and `commit` the way OpenAI does.
- **Changed:** little.
- **Leans on:** all of `realtime-voice.gateway.ts` (5,857 lines) and `kernel/reply.ts` (1,759).
- **Carries over:** every gateway test, the simulator, all 19 journal rules and the fuzz.
- **The catch:** that code is shaped by OpenAI's limits: speak-first/save-after, stale replies, response ids, prompt echoes, transcript disputes, guardrails that stop a reply already playing. The new class would have to fake response and item ids and caller transcripts. Checking text before audio, and one call returning text plus a tool call, both go against that contract.
- **Risks:** mismatches in the faked events; the old complexity kept for good; nothing can be deleted.

**Route 2: a small new gateway for this mode, reusing the clean parts.**
- **Reused unchanged:** the floor (barge-in), the playback ledger with Twilio marks and clears, own-turns, LiveWords with Deepgram (pre-open, stall rule, reconnect), the clerk (`applyIntakeOperation`), the judge, `checkReply` / `checkReplyAgainstAction`, caller-words, the stream gate, the journal, leads and notifications.
- **New:**
  - the gateway glue, about 1,200 to 1,500 lines;
  - a small pure turn machine of about 400 lines: words, then clerk, then a known line or the model, then the check, then the voice;
  - a `TextModel` interface with OpenAI and Anthropic adapters (streamed text plus an optional tool call), about 350 lines;
  - an ElevenLabs Flash streaming voice over WebSocket, about 200 lines;
  - a history store, the prompt files, and usage counting.
- **Changed:** `telephony.module.ts`, `main.ts` (attach the new socket), the voice controller (TwiML for `cascade`), and the simulator: a stand-in text model and voice, and a transcriber that reports a socket opening.
- **Carries over:** the floor, playback, own-turns, clerk, caller-words, location and guardrail tests; the simulator's caller scripts and scenarios; the fuzz harness; and the journal rules that read Twilio and the clerk (dead air, silence, transcript order, caller lines, one lead, confirmed details), once their turn marker is ours, as done for own mode.
- **Rewritten:** the glue, and a far smaller reply machine. There is no speak-first/save-after, no stale responses and no transcript reconciliation.
- **Risks:** losing hard-won edge fixes (dead air, talk-over, unheard asks); two gateways to keep until one is deleted; time.

**Recommendation: Route 2.** The parts that earned their keep are already separate pure machines. The parts that are hard are hard because of OpenAI Realtime, and this mode doesn't have them. The fuzz rules are what keep the old fixes from being lost.

## B. The known-line path, without delaying speech

The clerk decides the line from the state as read at turn end. The line goes straight to the voice. In parallel:
1. The clerk's own word readers save what they already read: a yes, a name, the year, the kind of vehicle, "don't know", the number.
2. If the words hold more than that (`carriesDetail`), one small extraction call runs in the background. Its only output is `update_call_information` arguments. It is never on the speech path, and empty output saves nothing. The result goes through the same evidence check.

The next turn's plan waits for that extraction, at most about 1.5 s, before it reads the state. If the extraction is late, the turn goes on without it and saves it when it lands.

## C. First audio on a model-written reply

1. Start the model call the moment the turn ends. Deepgram is finalised at our commit, and words arrived a median 574 ms after the last sound when it was healthy.
2. Keep the prompt prefix byte-identical so it is cached. Use a small, fast model, streamed. The judge runs beside the call, never in front of it.
3. Check sentence by sentence. The first complete sentence (or a clause of eight words or more) runs through `checkReply` and `checkReplyAgainstAction` and then goes to the voice. Later sentences are checked before each one is voiced; a rule that needs the whole reply, such as "two questions", stops the later sentence. If the first sentence fails: one regeneration, then the fixed fallback line.
4. Open the ElevenLabs WebSocket when the stream starts and keep it warm. Send each approved sentence with a flush, and send its 8 kHz μ-law straight to Twilio.
5. Keep the recorded acknowledgement or filler at turn end if the model is slow, re-recorded in the ElevenLabs voice.

**Rough budget from this laptop:** turn end about 340 ms, words 570, clerk 60, model first sentence 500 to 700, voice first audio 250 to 350, Twilio about 270. That is about 1.6 to 1.9 s to first sound. Every provider hop here costs about 300 ms of network (measured on 151e1a32), so a server near the providers would cut 0.5 to 1 s.

## D. Stages, each ending in a test call

1. **Talking skeleton:** pre-opened Deepgram, own-turns, one model call (no tools), ElevenLabs, floor and playback, greeting by the voice, our own history; stage times and usage journalled. *Call and chat; read the timings.*
2. **Clerk wired in:** state note; `update_call_information`, never forced; evidence check, shown on the lead; checks before audio, one regeneration, fallback line; known-line path with background extraction; fixed read-back, safety and goodbyes; lead and notifications. *Call through a full tow.*
3. **Hard parts:** barge-in, "Still there?", "say that again", spelling a name, a Deepgram stall, fillers in the new voice; the simulator transcriber reports its opening; fuzz rules ported. *Call to talk over it, go quiet, mumble, and drop Deepgram with a debug switch.*
4. **Side by side:** one setting picks the pipeline; `call:regress` on both; real calls compared on timings and outcomes.

## Deepgram down or stalled mid-call

- **Stall seen** (the existing rule): reconnect at once, sending the last 1.5 s first. Replies wait for words for up to 2 s.
- **Caller spoke and no words came:** "Sorry, the line cut out for a second. Could you say that again?", once.
- **Not back within about 8 s, or a second stall in the same turn:** "I'm having trouble hearing you. The team will call you back on this number." That creates the callback lead and ends the call.

**Backup transcriber:** a standby OpenAI transcription session would roughly double the listening cost. I'd build it only if stalls show up on real calls; the stall journal will tell us.

## E. Deletable once proven

The realtime conversation and gateway, most of `kernel/reply.ts`, `prediction.ts`, `transcript.ts`, the OpenAI side of `endpoint.ts`, `realtime-instructions.ts`, the speak-first/save-after/"what you heard" parts of `action-note.ts`, prompt-echo and dispute code, the OpenAI-voiced recordings, and the old `stream` gateway. The realtime path stays until you decide.

## F. For you to decide

1. **The text model.** Both keys exist. I'd build both adapters and measure first-sentence time from here before choosing. Candidates: OpenAI's small current model, and Claude Haiku 5.5.
2. **The voice.** ElevenLabs Flash v2.5, with your `ELEVENLABS_VOICE_ID`? The fillers and greeting get re-recorded in it.
3. **Backup transcriber:** none now, as above?
4. **The judge:** keep it beside the turn, never in front of it?
5. **Test calls:** run from this laptop, accepting about 300 ms per hop, or from a cloud machine?
6. **Background extraction on known-line turns:** acceptable, as in B?
