# Architecture, for audit

> **Note, 30 December 2026.** The `chatgpt` (OpenAI realtime) and `stream` voice pipelines were removed from the code on 30 December 2026; they are in git history at commit `c7959a5`. Where this document describes them, their files (`realtime-voice.gateway.ts`, `openai-realtime-conversation.ts`, `realtime-instructions.ts`, the realtime simulator, replay and fuzzer) or their settings (`AI_REALTIME_*`, `AI_TRANSCRIPTION_*`, `AI_TTS_*`), it describes code that is no longer there, and `npm run realtime:check`, `realtime:eval`, `realtime:explain`, `call:replay`, `call:fuzz`, `call:regress` and `voice:check` no longer exist. `VOICE_PIPELINE` is now `gather` or `cascade`. The rest of this document is left as it was written.

State of the code on branch `feat/typesafe-jev-decisions` on 27 November 2026. The last commit is `0290977`. **About 80 files of work done between 24 and 27 November are in the working tree and not committed**; this document describes the code with them. Written for someone who has not seen the project and has the repository in front of them.

How to read the claims here:

- **Measured** means a figure taken from a recorded real call or a paid test against the real services.
- **Simulated** means it holds on scripted calls run through the real gateway code, and nothing more.
- Sections 10 (security) and parts of 11 are **carried over from the review of 25 November and were not rechecked** for this version. They are marked.

## 0. What changed after this document was written (27 to 30 November 2026)

Sections 1 to 12 describe the code at commit `d8e8691`, which is the uncommitted work mentioned above, now committed. Four commits follow it. **Everything in them is proven on simulated calls only**: no paid run and no phone call has been made on this code. Where this section and a later one disagree, this section is right.

| Commit | What it changes | Sections it overrides |
|---|---|---|
| `d87d524` | No apology for a complaint about the call; "sorry" once a call at most, for a complaint about the company's service. No mid-call check of a doubted value (`CLARIFY_FIELD` is never planned): the value is marked not clearly heard and said in the read-back. Two transcripts are compared after normalising spellings (`comparable` in `caller-words.ts`); where they still differ the likelier reading is used. Makes and models are read against a list (`conversation/vehicle-names.ts`). | 2 (rule 5), 4 (step 8), 11 |
| `467abfb` | The caller's words are passed with the read of a turn's state and read by the backend **before** the plan is chosen (`readWords` in `intake.ts`); words that arrive later cause a second read before the reply is asked for. "I don't know" closes any question as caller unsure. A question is asked twice at most, never twice in the same words; a cross street once. The wait for words is 300 ms. | 4 (step 5), 5 ("Known gap"), 11 (first structural point) |
| `33d81f8` | Every turn a question waits on is answered by a reply that speaks and calls no tool; the save follows in its own reply. The model is given the list of details still needed and may ask for any of them; a reply is stopped only for a settled detail, a price, a time, a dispatch claim or thinking aloud. A recorded acknowledgement plays as the turn ends. 450 ms of the caller's voice stops a reply. | 4 (steps 6, 7), 6, 11 |
| Phase 5 commit | `transcriptionSettings` sends `languages` and `keywords` to `gpt-transcribe` / `gpt-live-transcribe`. The defaults are still `gpt-realtime-mini` and `gpt-4o-transcribe`: the new models have not been tried. | 3 (settings table) |

Settings now: `AI_REALTIME_PREDICT=off`, `AI_REALTIME_RELEASE=commit` (section 7 describes code that is switched off), `AI_REALTIME_SPEAK_FIRST=on` (the default), `AI_REALTIME_WORDS_WAIT_MS` 300.

Checks on 30 November: 2,766 unit tests pass (3 skipped), typecheck clean. 1,000 fuzzed simulated calls: 998 hold every rule. Seed 871: an address given in two halves is lost to the two-ask limit. Seed 682: the known late reply after a stopped one.

Known costs of these changes, measured in simulation:

- With the 300 ms wait, 22 replies in 317 on simulated calls with measured timings were asked for before any transcript of the caller's words had arrived (none at 500 ms). Those replies go by what the model heard.
- With two asks, a detail the caller gives badly twice is left for the towing team; with three it was sometimes rescued (seed 871).
- The old save-then-speak path still exists (`AI_REALTIME_SPEAK_FIRST=off`) and most unit tests of the gateway still exercise it.

To check any of this against the real services (costs money): `npm run call:regress -- --list`, then `npm run call:regress -- --all --label <name>`. It replays the recorded caller audio of ten real calls through the real gateway, model and transcribers and reports the gap before each reply, apologies, questions asked more than twice, and the outcome.

## 1. What the system does

A phone receptionist for towing companies. When a company's phone goes unanswered, the call is forwarded to a Twilio number. An AI voice answers, collects the details of the job, reads them back, saves a lead, and notifies the company. It never dispatches, quotes a price or promises an arrival time.

It is multi-tenant: one deployment serves several companies, each identified by the number that was dialled.

**Status.** A working prototype that takes real test calls, all made by the developer. It runs on one laptop behind a temporary Cloudflare tunnel. It has never been deployed, has no paying customer and has no CI. Eight real test calls since 25 November are described in section 9: six made a lead, two were hung up on, and the caller was audibly frustrated on most of them. Section 11 lists what is known to be wrong.

## 2. The design rules

1. **The backend decides; the model only listens and speaks.** A deterministic engine in code chooses the next question, validates every value, and decides when a lead or a callback is created. The voice model hears the caller, calls backend tools to save what it heard, and phrases the question it is given. It cannot create a lead, skip a step or confirm on the caller's behalf: those paths do not exist in its tool set, and confirmations are checked against a count of caller turns the model does not control.
2. **The gateway asks for every reply.** OpenAI's session is configured not to reply on its own (`create_response: false`, `interrupt_response: false`). Every `response.create` is issued by the gateway, numbered, and matched to the response that comes back.
3. **Timing decisions live in pure state machines** (the "call kernel", section 6): a function from a state and an event to a new state and a list of effects, with no sockets, clock or awaits. The gateway owns the sockets and timers and carries out the effects.
4. **The caller's audio is never cut by us.** The gateway never sends `input_audio_buffer.commit`. Only OpenAI's own detector ends a caller turn. Everything built to be faster works around that boundary, not through it (section 7).
5. **Two readings of every caller line.** OpenAI's transcript and Deepgram's are both kept. Where they disagree, a detail is saved as "not clearly heard" and checked with the caller.

## 3. Components

```
 Caller ──phone──▶ Twilio ──HTTPS webhooks──▶ ┌──────────────────────────────┐
                    │                          │ API (NestJS 11, Node ≥ 20)   │
                    └──WebSocket, 8 kHz μ-law─▶│                              │
                                               │  Voice gateway               │──WebSocket──▶ OpenAI Realtime
                                               │  (realtime-voice.gateway.ts) │              (hears, speaks, calls tools;
                                               │   + call kernel (6 machines) │               also out-of-band "predicted" replies)
                                               │        │                     │──WebSocket──▶ Deepgram nova-3
                                               │        ▼                     │              (live transcript, word positions)
                                               │  Call session service        │──HTTPS──────▶ TypeSafe "Jev"
                                               │        │                     │              (typed judgments)
                                               │        ▼                     │
                                               │  Conversation engine (pure)  │──HTTPS──────▶ Twilio WhatsApp
                                               │                              │              (lead notification; off)
                                               └───────┬───────────┬──────────┘
                                                       ▼           ▼
                                                  PostgreSQL      Redis          Local disk: call journal
                                                  (system of      (live call     (every event + both voices,
                                                   record, RLS)    context)       per call, unencrypted)

 Company staff ──browser──▶ Dashboard (Angular 19, static) ──/api──▶ API
```

| Part | Where | Notes |
|---|---|---|
| API | `apps/api` | NestJS 11, TypeScript. HTTP and two WebSocket gateways on one port. |
| Dashboard | `apps/dashboard` | Angular 19. Overview, leads, calls with transcript and decision trail, callbacks, settings. No tests. |
| Shared domain | `packages/shared` | The slot model, states, lead schema, notification formatting, phone normalisation. |
| Database | PostgreSQL (Docker Compose) | Drizzle ORM. Plain SQL migrations `apps/api/src/database/migrations/0000`–`0006`. |
| Cache | Redis | Live conversation context per call, one-hour TTL, in-process fallback if Redis is down. |
| Dev launcher | `scripts/dev.mjs` | Starts Postgres and Redis, a `cloudflared` quick tunnel, the API, the dashboard, and points the Twilio number at the tunnel. |

### Three voice pipelines exist; one is in use

`VOICE_PIPELINE` selects one. Only `chatgpt` is used and maintained.

| Value | How it works | Status |
|---|---|---|
| `chatgpt` | Twilio Media Streams + one OpenAI Realtime speech-to-speech session per call | **In use** |
| `stream` | Media Streams + separate speech recognition and synthesis + a text model | Legacy, not exercised |
| `gather` | Twilio `<Gather>`/`<Say>`, text model per turn | Legacy, not exercised |

### Settings in use on the laptop (27 November)

| Setting | Value | Meaning |
|---|---|---|
| `AI_REALTIME_MODEL` | `gpt-realtime-mini` | The voice model. Scheduled for shutdown on 20 January 2027. |
| `AI_REALTIME_VOICE` | `marin` | |
| `AI_REALTIME_TRANSCRIPTION_MODEL` | unset, so `gpt-4o-transcribe` | OpenAI's transcript of each caller turn |
| `AI_REALTIME_TURN_DETECTION`, `AI_REALTIME_SILENCE_MS` | `server_vad`, `450` | OpenAI ends a turn after 450 ms of quiet |
| `AI_REALTIME_LIVE_WORDS`, `DEEPGRAM_MODEL` | `deepgram`, `nova-3` | The second transcriber |
| `AI_REALTIME_TRANSCRIPT` | `openai` | Whose words are stored as the caller's line |
| `AI_REALTIME_SPEAK_FIRST` | `on` | Ask the next question before saving the answer, where the next question is known |
| `AI_REALTIME_PATIENCE_MS` | `600` | Extra wait after an unfinished answer to an open question |
| `AI_REALTIME_ENDPOINT` | unset, so `shadow` | The gateway's own end-of-turn detector runs (section 7) |
| `AI_REALTIME_PREDICT` | `speech` (since 27 Nov; `end` on 26 Nov) | Predictive response generation (section 7) |
| `AI_REALTIME_RELEASE` | `guarded` (since 26 Nov) | A predicted reply may be said before OpenAI ends the turn (section 7) |
| `AI_REALTIME_SPELL_NAME` | `off` | |
| TypeSafe model | `jev-latest` | The judge |
| `WHATSAPP_PROVIDER` | `console` | Notifications are logged, not sent |
| `CALL_JOURNAL_DIR`, `CALL_JOURNAL_AUDIO` | set; `on` | Every call is recorded to disk, **with both voices** (section 8) |

## 4. A call, step by step (`chatgpt` pipeline)

1. **Twilio → `POST /api/telephony/twilio/voice`** (`twilio-voice.controller.ts`). The request signature is verified (`TwilioSignatureGuard`). The dialled number is looked up to find the tenant. A `calls` row is created and the greeting chosen.
2. **TwiML reply** tells Twilio to open a media stream to `/api/telephony/twilio/realtime`, carrying the tenant id, the call id and an HMAC token over both plus Twilio's call id (`stream-gate.ts`).
3. **Stream start** (`realtime-voice.gateway.ts`). The token is checked, and the call must exist, be in progress and match Twilio's call id. The gateway opens an OpenAI Realtime session with the receptionist's instructions and its tools, and a Deepgram stream beside it. The greeting plays from a recording if one exists for its wording; otherwise the model speaks it and it is recorded for next time.
4. **While the caller speaks.** Each 20 ms frame goes to OpenAI and Deepgram, is measured for loudness, and feeds two kernel machines: the floor (is this speech, a noise, an interruption) and the end-of-turn detector. With `AI_REALTIME_PREDICT=speech`, once Deepgram's words so far read as a whole answer for 200 ms, a reply may be requested ahead of time (section 7).
5. **The turn ends** when OpenAI's detector says so. The gateway then:
   - reads the call's state from the backend and gets the one required action;
   - takes the caller's words: Deepgram's, placed by their position in the audio, or OpenAI's transcript if Deepgram is behind (waits up to 500 ms);
   - classifies the line (answer, question, complaint, small talk, unfinished, hesitation, asks to hear again, noise);
   - pins a short note to the model's conversation (what is saved, the required action, what the caller just said, both readings if they differ) and asks for a reply.
6. **The reply**, one of:
   - **Speak first, save after.** The caller's words plainly answer the question and the next question is known: the reply asks it at once (no tool allowed), and a second, silent response saves the answer.
   - **A predicted reply.** The same reply, already generated; played instead of asking the model (section 7).
   - **Save, then speak.** The model calls `update_call_information`; the backend validates, saves, may ask the judge, and returns the next action; the model then speaks. A recorded "Got it." covers the gap. This is the slow path (about 3 s, measured).
   - **A line that needs answering** (question, complaint, small talk): answered in one sentence, then the required question, with tools off.
7. **While the reply plays.** The model's words are checked as they stream: guardrails (prices, arrival times, dispatch claims, talking to itself) and whether the question asked is the one required. A failing reply is stopped and replaced. If the caller speaks, the floor machine pauses playback and decides between a brief sound (resume) and an interruption (stop, and tell the model how much was heard).
8. **Judgments.** TypeSafe's Jev returns typed answers with probabilities: is a location precise enough to drive to, is the caller in danger, did they confirm, what kind of line was that. A rules-based judge fills in when Jev is slow or absent (`resilient.judge.ts`, with a circuit breaker). The judge reads lines beside the call; no reply waits for it.
9. **Read-back and confirmation.** When every required detail is saved, the details are read back word for word from the backend's summary. A lead is created when the caller confirms, or unconfirmed if they hang up with everything collected. A question asked three times without an answer is left for the towing team; a call that ends without a required detail becomes a callback.
10. **Persistence.** The lead and its pending notification row are written in one transaction; delivery is attempted after the commit and retried by a sweeper (`notifications.service.ts`).
11. **End.** Twilio's status callback or the stream closing finalises the call. A row lock on the call makes the two finalisers safe against each other.

Every decision on a call is recorded in `call_events` and can be read with `npm run call:trace -- latest`.

## 5. The conversation engine

Pure functions, no I/O: `apps/api/src/conversation/`.

| File | Lines | Role |
|---|---|---|
| `next-action.ts` | 1,119 | The priority engine: from the saved values and history, the one thing to do next, the words to ask it in, and why. Ask limits per question. |
| `intake.ts` | 1,865 | Applies an operation (a save, a line of speech, a judgment, a completion) to the call's context; validates and refuses values. |
| `state-machine.ts` | 568 | `finish`, which every ending goes through and which chooses lead or callback; and the older turn-by-turn engine used by the legacy pipelines. |
| `guardrails.ts`, `response-check.ts` | | What may be said aloud; whether a reply follows the required action. |
| `risk.ts`, `location.ts` | | Rule-based danger and location-precision checks, overridden by Jev's judgment under stated conditions. |

**Answers read from the caller's own words.** The model is supposed to save what it hears, and on real calls it often did not. `intake.ts` therefore has small readers that take an answer straight from the transcript, each tied to the question it answers: movability, the model year, the kind of vehicle, the caller's name (as a fallback), "I don't know" to the vehicle, a yes to the callback number (`callerIdFromWords`), and "no, that's it" to a request for more of the location (`locationDetailDeclined`). The last two read either transcript. **Known gap (27 November):** these run when the model saves or when the caller's line is written, and on a fast turn the reply is chosen before either; on real call `d16a64b4` the cross street was asked again after "I don't know" for that reason.

**The voice layer's own logic** is in `apps/api/src/integrations/realtime/`: the prompt (`realtime-instructions.ts`), the per-turn note (`action-note.ts`), the caller-line classifier and transcript comparison (`caller-words.ts`, 1,337 lines), the tools (`realtime-tools.ts`), recorded lines (`filler-bank.ts`, `greeting-bank.ts`), Deepgram's words with their audio positions (`live-words.ts`), and the OpenAI session wrapper (`openai-realtime-conversation.ts`, 1,044 lines).

## 6. The call kernel

`apps/api/src/integrations/realtime/kernel/`. Each machine is pure and has its own test file, including a reference model or randomised test.

| Machine | Lines | Covers |
|---|---|---|
| `floor.ts` | 1,397 | Caller speech and barge-in: the gateway's own ear (loudness against the caller's level and the noise floor), holds, pause/resume/interrupt, noise blips |
| `reply.ts` | 1,776 | When a reply is asked for, which response counts as the turn's reply, what covers the caller's wait, retries, tool saves, speak-first and its save, endings |
| `playback.ts` | 1,137 | What audio has been sent to Twilio and heard by the caller (by Twilio's mark echoes); pause, rewind, resume, withheld and dropped replies |
| `transcript.ts` | 658 | Transcript lines in speaking order; which questions the caller heard on which turn |
| `endpoint.ts` | 289 | The gateway's own end-of-turn detector (section 7) |
| `prediction.ts` | 327 | The lifecycle of a reply made ahead of time (section 7) |

The gateway itself (`realtime-voice.gateway.ts`) is **5,432 lines**. It holds the content (plans, notes, words), the sockets, the timers, the journal, and the wiring between the machines.

The four older machines were extracted from the gateway so as to change nothing; each header lists, under "KEPT AS THE GATEWAY HAD IT", behaviour that looks wrong and was carried over. Those are known, unfixed faults.

## 7. End of turn, prediction and early release

This is the newest part (26–27 November), the least proven, and the part most worth an auditor's attention.

### The problem

Measured on real calls: OpenAI's end of turn reaches the gateway about 0.9 s after the caller's last sound, and the model's first sound comes about 0.65 s after it is asked. A reply therefore starts 1.6 s after the caller stops at best, and about 3 s when the model saves before it speaks.

### What OpenAI's API allows (verified)

Read in the API reference and confirmed by a paid probe against `gpt-realtime-mini` on 26 November (`realtime-predict-probe.ts`, about 5 US cents):

- A client `input_audio_buffer.commit` creates a user item and clears the buffer: a permanent boundary. Not used.
- A response with `conversation: 'none'` and its own `input` is generated outside the conversation, follows the session instructions, can run beside a default-conversation response, and can be cancelled by id. A cancelled one is billed nearly whole.
- An assistant message can be added to the conversation afterwards, as text only.
- A second utterance beginning 200–500 ms after the first lands in the **same** user item; 600 ms and later is a new item.

### The gateway's own detector (`kernel/endpoint.ts`)

Per frame and per Deepgram update it weighs: voiced or not (against this caller's level and the noise floor); this caller's own mid-sentence pauses so far; Deepgram's text for the stretch and whether it is settled; whether that text is a whole answer, unfinished or a hesitation; and the question on the table (open questions get more patience). It outputs **wait**, **likely** or **sure**. It never ends a turn.

Offline on 15 recorded calls (212 stretches of speech, `npm run call:endpoint`): sure on 60, with no false end at 0.5, 1, 2, 3 or 5 s, a median 293 ms before OpenAI; likely on 121, with 8 false ends. It never reached sure on 123 of 177 finished turns, mostly because Deepgram's words were not in or not plainly an answer. **Deepgram's lag is the limit.**

### Predictive response generation (`kernel/prediction.ts`)

A predicted reply is the speak-first reply, requested early as an out-of-band response and held.

| Phase | Meaning |
|---|---|
| predicting | asked for; no sound yet |
| withheld | sound arriving, kept back |
| ready | all of it here, kept back |
| released | being said, after the turn ended and the check passed |
| early | being said before the check (guarded release, below) |
| discarded | given up: cancelled, sound dropped |

Rules the machine keeps: one at a time; said only for the turn it was made for; at most 8 per call and none after 3 were discarded; never for name, address or confirmation questions (`NOT_PREDICTED` in the gateway).

**The check** when the turn's reply is decided: same question on the table, same follow-up question, no other reply under way, and the caller's finished line carries the same information as the words it was made from (`sameInformation`, `harmlessExtension`, `replyStillAnswers` in `caller-words.ts`). A correction, a different number or a different yes/no always fails it. The save is never made from the predicted words: it follows from the committed audio.

When requested: with `end`, when the detector says likely or sure; with `speech`, also while the caller is still speaking.

### Guarded early release (`AI_REALTIME_RELEASE=guarded`)

A held prediction with sound is said before the turn's reply has been decided when either (a) the detector is sure and the caller has been quiet 350 ms, before OpenAI has ended the turn, or (b) OpenAI has ended the turn. The 350 ms comes from the measured 600 ms merge window less the measured trip to the phone (270–320 ms): the caller cannot answer a reply before hearing it, and by then their answer is a new item.

It is then **adopted** as the turn's reply if it passes the check, or **retracted** (playback of that item stopped) if it fails, if another reply is asked for, or at once if the caller speaks again before their turn has ended. What the caller heard of a retracted reply is added to the conversation as an assistant message after the turn commits.

**Design point to review.** During the early phase the reply machine does not know the reply exists. Adoption is done by the gateway synthesising the events a normal reply would have produced (`afterPrediction`, case `adopt`). This avoided changing `reply.ts`, at the cost of the gateway imitating it.

### What is proven

| Claim | Evidence |
|---|---|
| Out-of-band prediction works as documented | Measured (paid probe) |
| A predicted reply saves time | Measured once: call `7a0baa79`, one turn, voice at 1.2 s against 1.7–3.9 s on the others |
| Harmless-extension rule | Simulated only |
| Guarded early release, adoption | Simulated only: 52 early replies kept on 300 forced simulated calls, no rule broken |
| Retraction when the caller goes on | One direct gateway test. Never occurred in a simulated call or a real one |
| Any benefit from `speech` + `guarded` on a real call | **None yet.** On the two real calls with both on (27 Nov), one prediction was made and discarded; no early release fired |

## 8. Data

**PostgreSQL** (`schema.ts`): `businesses`, `users`, `refresh_tokens`, `business_settings`, `services`, `phone_numbers`, `calls`, `call_events`, `transcripts`, `leads`, `callback_requests`, `notifications`, `audit_logs`.

Personal data held: caller phone numbers, names, locations, vehicle details, full call transcripts, and the decision trail, which includes every note sent to the model and every tool call. There is no retention or deletion policy for the database: everything is kept indefinitely.

**Call journal, on local disk** (`integrations/realtime/journal/`). With `CALL_JOURNAL_DIR` set, one file per call holds everything the call received and sent, in order, with times. **With `CALL_JOURNAL_AUDIO=on` (the laptop's setting since 25 November) the caller's voice and the receptionist's voice are also stored as WAV files.** The earlier version of this document said no audio is stored; that is no longer true on the laptop. The files are unencrypted, outside the database (so row-level security does not apply) and outside the repository. Files older than `CALL_JOURNAL_KEEP_DAYS` (default 14) are deleted when the API starts. Callers are not told they are recorded.

`npm run call:audio -- latest` writes a readable folder from a journal: the two voices separately and mixed, each turn, `transcript.txt` and `decisions.txt`.

**Tenant isolation**, three layers (carried over, not rechecked):
1. The access token carries `businessId`; no route accepts a business id as input (`jwt-auth.guard.ts`).
2. Every query filters on `business_id`.
3. Row-level security on every tenant table (`0000_init.sql`). The API connects as `towai_app`, which is not the table owner; every transaction first sets `app.business_id` (`database.module.ts`). Four narrow, named escape hatches exist for routing by phone number, the notification sweeper, login lookups and sign-up.

**Sent to third parties:**

| Service | What it receives |
|---|---|
| Twilio | The call itself; lead text if WhatsApp sending is on. |
| OpenAI | The caller's audio, the business's facts and instructions, saved call details, tool arguments, and for a predicted reply Deepgram's text of the caller's words. |
| Deepgram | The caller's audio. |
| TypeSafe | Lines the caller said and locations, as text. |
| Cloudflare (dev tunnel) | All traffic, while running from the laptop. |

## 9. Tests, and real calls

| Check | How | Result on 27 November (with the uncommitted changes) |
|---|---|---|
| Unit tests | `npm test` | 2,606 passed and 3 skipped in `apps/api` (50 files); 39 passed in `packages/shared`. |
| Type checking | `npm run typecheck -w @towai/api` | No errors. |
| Simulated calls | Part of `npm test`. The real gateway runs against a scripted caller, a scripted model, a simulated Deepgram and an in-memory backend that runs the real intake rules, in virtual time, with every delay drawn from a seeded generator. 28 caller scenarios; timings can be drawn from figures measured on real calls. | Pass. |
| Schedule fuzzer | `npm run call:fuzz -- --seeds 1000`. Each seed is a simulated call with its own timings and options, checked against 18 journal rules (`invariants.ts`: one voice at a time, no dead air, nothing said after a stop, one goodbye, …) and 6 call rules (`call-invariants.ts`: one reply per turn, words in the right turn, one lead, …). Predictions are drawn on a quarter of calls, early release on half of those. 200 seeds run in `npm test`. | 1,000 seeds: every rule held except one known open fault (lead 19, one seed). |
| Forced early release | Same file: 300 calls with `predict: speech` and `release: guarded` forced. | Pass for the two better-behaved scripted models. Four seeds fail with the `harsh` model (leads 20–22, section 11). |
| Golden calls | `golden-calls.test.ts`: fingerprints of 48 simulated calls. | Pass. 32 fingerprints were regenerated on 26 November when the save began carrying the second transcript; the calls kept their lengths. |
| Call replay | `npm run call:replay -- <journal>` | Not rerun since 25 November. A journal replays exactly only on code that has not changed that call's path. Journals containing predictions cannot be replayed yet. |
| Integration tests | `npm run test:e2e`, against a real Postgres. Needs Docker. | **Not run since October 2026.** Current state unknown. |
| Live check | `npm run realtime:check`: three short scripted calls against the real model, about 3 US cents. | Not run with the changes of 26–27 November. |
| Lint, CI | | None. |

**What the simulator does not show.** The scripted model follows its script; the real one improvises. The simulated transcribers write what the scenario says they hear; the real ones mishear, and that is the largest source of faults on real calls. Until 26 November the scripted caller did not know a predicted reply had been said and the dead-air rule assumed a reply begins after the turn it answers; both were corrected, and other assumptions of that kind may remain.

### Real calls since 25 November

All by the developer, from one phone. Every one has a journal with audio.

| Call | Local time | Outcome | What went wrong | State |
|---|---|---|---|---|
| `116f03e7` | 25 Nov | Lead | Eight faults, off-script call: a yes written "Ya." not taken, noise answered, asks miscounted, and others | Three fixed, simulated only; the rest open |
| `c2f3acef` | 25 Nov 23:48 | Lead | 9 s of dead air before the read-back; "SUV" said three times and never saved; a reply to a noise | Fixed, simulated only |
| `39280ff6` | 26 Nov 02:07 | Lead | Off-script, distressed caller: replies kept returning to the pinned question | Not analysed in detail |
| `0cf1736c` | 26 Nov 02:10 | Caller hung up | Both transcribers wrong on most lines; a click transcribed "Go away." and apologised to | Three fixes, simulated only |
| `073065aa` | 26 Nov 04:49 | Lead | Callback number asked three times; needless apology; the one prediction discarded | Fixed; number fix later seen working (below) |
| `7a0baa79` | 26 Nov 05:37 | Lead | Callback number asked four times after a yes each time; cross street asked after "No. That's it."; first predicted reply said (1.2 s) | Fixed; see next two rows |
| `57e0a497` | 27 Nov 03:42 | Caller hung up (31 s) | Reply talked over the caller; one backend read took 1.5 s; replies at 3.0–3.5 s | Not addressed |
| `d16a64b4` | 27 Nov 03:50 | Lead | **Number confirmed from one "Yeah." (fix worked).** **Cross street asked again after "I don't know." (fix did not work, section 5).** "St" against "Saint" treated as a disagreement; "Pizza Corolla" in the lead; an apology in answer to "why do you keep apologizing"; a reply cut off mid-sentence | Not addressed |

## 10. Security and operations (carried over from 25 November, not rechecked)

**Operations**
- Not deployed. Runs on one laptop through a temporary tunnel; an outage of either drops calls.
- No CI, no linting, no error tracking, no alerting. In November an expired API key and an empty balance each stopped all calls with nothing to report it.
- No graceful shutdown (`enableShutdownHooks` is not called). No job closes calls left `in_progress` after a crash, so such a call notifies nobody.
- When the voice model fails mid-call the caller hears an apology and the line closes; there is no voicemail or fallback pipeline.
- `/health` checks Postgres only.
- Notifications have never been sent to a real operator (`WHATSAPP_PROVIDER=console`).
- Four days of work are uncommitted; the remote branch stops at `ca64046`. A disk failure on the laptop would lose it.

**Security**
- CORS reflects any origin when `DASHBOARD_ORIGIN` is unset.
- `trust proxy` is not set, so behind a proxy all clients share one throttling bucket, including the login limit.
- Throttling counts in process memory, per instance. `RATE_LIMIT_TTL` and `RATE_LIMIT_MAX` are validated and ignored.
- The dashboard keeps its tokens in `localStorage`.
- A reused refresh token is rejected but does not revoke its family.
- The constant used to equalise login timing (`DUMMY_HASH` in `auth.service.ts`) does not look like a valid argon2 hash; the timing guard may not work. Not verified.
- Sign-up is open, with no email verification, password reset or user management.
- `businesses.status = 'suspended'` is never checked on an inbound call.
- Secrets (OpenAI, Deepgram, Twilio, TypeSafe keys) sit in a `.env` file inside a OneDrive-synced folder.
- The default `towai_app` database password is set in the first migration.

**Compliance, unreviewed**
- The model is instructed never to say it is an AI. Some jurisdictions require disclosure.
- Calls are recorded to disk (section 8) with no notice to the caller. Many jurisdictions require consent.
- No documented basis, notice or retention period for the personal data listed in section 8.

## 11. Known weaknesses in the live call

**Structural**
- **Whether a question is answered still depends on the model, or on the timing of a write.** The backend's readers of the caller's words (section 5) run after the reply has been chosen on fast turns. The reply should be chosen after the words are read; it is not.
- **Transcription is the largest source of faults.** On several real calls both transcribers were wrong on most lines, in different ways (OpenAI's has written Turkish and German for English speech). The system treats disagreement as doubt, but has no way to know when both are wrong.
- **Two spellings of one thing count as a disagreement** ("St" / "Saint"; "173rd" / "1 73rd" was fixed on 26 November). Each costs the caller a "Sorry, where was that?".
- **A complaint is answered with an apology by rule**, including a complaint about apologising.
- **The gateway is 5,432 lines** and most defects found on real calls have been in it or in how it wires the machines.
- **Early-release adoption imitates the reply machine** instead of being part of it (section 7).
- **Speed.** Median figures on the last full call: OpenAI's turn end 0.93 s after the last sound, the model's first sound 0.66 s after being asked. Turns where the model saves first take about 3 s. Prediction helps only on plain answers to vehicle, condition and movability questions.
- **The turn detector ends a turn at a pause, not at the end of a thought.** A sentence with a long pause is still several turns to the backend.

**Open faults with a reproduction** (`call-fuzz.test.ts`)
- Lead 19 (seed 672): a reply stopped by a guardrail, its replacement fails at OpenAI, the retry saves in silence; nothing is said for just over 5 s.
- Lead 20 (seeds 209, 226, forced settings, `harsh` scripted model): the model starts a reply nobody asked for while a predicted reply is being said; the save after it never starts and the rest of the call gets only fillers. OpenAI is configured not to start replies on its own, so this may be unreachable; that has not been shown.
- Leads 21, 22 (seeds 272, 284, same model, no prediction needed): a request after the call was torn down; a second goodbye.
- Two tests marked expected-to-fail, and the "KEPT AS THE GATEWAY HAD IT" lists in the four older machines.

**Other**
- All fixes since 22 November are proven on simulated calls only, except where section 9 says a real call showed them working.
- `gpt-realtime-mini` shuts down on 20 January 2027. Its replacement was slower and less obedient in one trial. Much behaviour depends on prompt wording tuned to this model; the tests pin the wording, not the model's response to it.
- A name kept for a call that ends without one saved is whatever a transcriber made of the caller's answer.
- Two legacy voice pipelines remain in the code and are not exercised.
- English only: the transcription language is hard-coded, and the per-tenant `language` and `voiceId` settings are saved and ignored. An Arabic greeting on call `7a0baa79` was dropped as "another script".
- No call transfer to a person, no SMS, no billing.

## 12. Where to start reading

| To understand | Read |
|---|---|
| How a call enters | `integrations/telephony/twilio/twilio-voice.controller.ts`, `stream-gate.ts` |
| The live call | `integrations/telephony/twilio/realtime-voice.gateway.ts` (the header comment first) |
| Timing, as pure machines | `integrations/realtime/kernel/floor.ts`, `reply.ts`, `playback.ts`, `transcript.ts` (each header comment first) |
| End of turn, prediction, early release | `kernel/endpoint.ts`, `kernel/prediction.ts`; in the gateway `hearEndpoint`, `predict`, `releasePrediction`, `releaseEarly`, `afterPrediction`; in the wrapper `predict` / `cancelPrediction` |
| Comparing what was heard | `integrations/realtime/caller-words.ts` (`hearingOf`, `sameWords`, `sameInformation`, `replyStillAnswers`) |
| The two transcribers | `integrations/realtime/live-words.ts`, `integrations/stt/deepgram.provider.ts` |
| What the model is told | `integrations/realtime/realtime-instructions.ts`, `action-note.ts`, `realtime-tools.ts` |
| What the backend decides | `conversation/next-action.ts`, `conversation/intake.ts`, `conversation/state-machine.ts` (`finish`), `conversation/location.ts` |
| Journal, audio, replay | `integrations/realtime/journal/call-journal.ts`, `file-sink.ts`, `call-audio.cli.ts`, `receptionist-audio.ts` |
| Simulated calls and rules | `integrations/telephony/twilio/testing/simulated-call.ts`, `invariants.ts`, `call-invariants.ts`, `call-fuzz.test.ts`, and the in-memory backend in `integrations/realtime/eval/harness.ts` |
| Persistence and effects | `call-session/call-session.service.ts`, `modules/notifications/notifications.service.ts` |
| Tenant isolation | `database/database.module.ts`, `database/migrations/0000_init.sql`, `test/tenant-isolation.e2e.test.ts` |
| Configuration | `config/configuration.ts`, `.env.example` |

To hear and read a real call: `npm run call:audio -- latest`, then open the `-turns` folder it names.

Older documents in `docs/` (`architecture.md`, `deployment.md`, `system-reference.html`) describe earlier states and are partly out of date; this file takes precedence where they differ.
