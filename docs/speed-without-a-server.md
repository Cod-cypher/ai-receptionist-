# Faster replies without a new server

Written 30 December 2026, from the code at commit `c7959a5` and the call journals already on this laptop.
Nothing was changed and nothing paid was run. This is a list of findings, not a build.

Each finding is marked **MEASURED** (the numbers come from journals) or **ESTIMATED** (the reasoning is given).
File references are under `apps/api/src/`.

## The short answer

On the four latest calls a reply starts about **2.7 s** after the caller stops (middle turn).
About **0.6 to 0.9 s** of that can come off on this laptop, with no new server. No single change does it. Seven do, in this order of size:

| # | Change | Saves on a typical turn | How sure | Risk |
|---|---|---|---|---|
| 1 | Voice on a streaming connection instead of one web request a sentence | about 200 ms (150 to 300 ms on 4 turns in 5) | Part measured, part estimated | Low. May need a voice account, or a different voice |
| 2 | Ask Deepgram to settle the words earlier, in the first quiet | about 200 to 250 ms | Estimated | Medium: a paused sentence may be written in two parts |
| 3 | Stop Haiku explaining itself before it saves | about 150 ms (580 ms on 1 read in 3) | Measured | Medium: saving quality must be re-checked |
| 4 | Start the answer to a question while its meaning is still being read | about 150 ms (0.7 to 1.0 s on 1 turn in 6) | Measured wait, estimated saving | Low to medium: wording only |
| 5 | Stop waiting the full 1.2 s for words that are already complete | about 60 ms (500 to 750 ms on 1 turn in 10) | Measured wait, estimated saving | Medium: half a line taken as whole |
| 6 | Keep a "finished" answer from the turn detector when it comes a little late | about 40 ms (up to 400 ms on 1 turn in 7) | Measured | Very low |
| 7 | Fewer database round trips per turn | about 40 ms (130 ms on the slow turns) | Measured | Low |

The savings overlap a little (2 and 5 both act on the same wait), so they do not add up exactly.

Three things I was asked to check turn out **not** to be problems: the Anthropic prompt cache does hit, the journal is not written during the call, and connections to the model are not being reopened at a cost I can see.

## What was measured

- **21 cascade journals** in `C:/Users/mones/call-journals`: 237 caller turns, 165 answered.
- Only the **four calls of the evening of 17 December** carry the full stage times and run today's setup (Haiku 5.5 reading, read-ahead on): `326e39ac`, `1cb61224`, `bcdd5768`, `7bfff3c7`. **72 caller turns, 50 answered.** Unless a line says otherwise, the numbers below are from these four.
- `npm run call:layers` was run on all 21 (it only reads files). The rest comes from small scripts that read the same journals.
- These four were test calls, not customers. At least three had Claude as the caller. Real callers pause and mumble more.

### Where the 2.7 s goes (four calls, 50 answered turns)

| Step | Middle | Slow quarter starts at | Note |
|---|---|---|---|
| Deciding the caller has finished | 492 ms | 1,024 ms | 34 % of answered turns ended on the 0.8 to 1.5 s ceiling |
| Deepgram's settled words, after that | 476 ms | 1,014 ms | 24 % of turns waited 1.1 s or more |
| Reading the line (Haiku), after the words | 712 ms | 1,346 ms | The clerk waited for the read on 84 % of turns: 986 ms middle |
| Reply model (questions only, 10 turns) | 1,060 ms to first words | | Asked only after the meaning is in |
| Voice, first audio (live lines, 41 turns) | 502 ms | 635 ms | A stored line takes about 15 ms |
| **First sound of the reply** | **2,743 ms** | 3,180 ms | Slowest tenth: over 4.1 s |

By kind of turn: a fixed line 2,043 ms (11 turns), a clerk line after a read 2,809 ms (27), a model answer 3,882 ms (10).

One more number matters. On 35 of the 50 turns a short recorded "Got it." or "Okay." played first, at **1,526 ms** (middle). So the caller's silence is usually about 1.5 s, not 2.7 s. The acknowledgement plays the moment the words are in, so anything that brings the words in sooner (findings 2 and 5) also brings it forward.

`USUAL_MS` in `integrations/cascade/stages.ts:58` still says reading takes 450 ms. Since Haiku it takes 700 to 1,000 ms, so `call:layers` blames reading on most slow turns. That is correct, but the "usual" figure is out of date.

---

## Findings, largest first

### 1. The voice: one web request per sentence, about 0.5 s before any sound

**MEASURED (current), ESTIMATED (saving).**

- 41 of the 50 answered turns (82 %) had their first sound voiced live. Only 9 came from the recorded lines.
- Live voice: first audio **502 ms** after it was asked for (middle of 41; slow tenth 727 ms; worst 1,037 ms). Over all 21 journals: 598 ms (124 lines).
- The voice goes through OpenRouter: `POST /audio/speech`, one request per sentence (`integrations/cascade/openrouter-voice.ts:9-22`). OpenRouter sends each sentence nearly whole, so nothing is heard until the whole sentence is made (build log, 4 December). The connection is already kept open and woken at call start, so there is nothing left to tune there.
- Measured on this laptop on 4 December (build log, Part 5 item 20): Deepgram's streaming voice Aura-2 gave first audio in **335 ms**, against **699 ms** for the current route on the same lines.
- `integrations/cascade/elevenlabs-voice.ts` is already built: one WebSocket per call, phone-format audio asked for directly (`:289`), sound streamed as it is made. It has **never been measured**: `ELEVENLABS_API_KEY` is empty in `.env`. It uses the same ElevenLabs model, so the same voice is available.

Saving: 150 to 300 ms on every live-voiced turn. Averaged over all turns, about 200 ms. The low end is the Aura-2 measurement. The high end assumes ElevenLabs' own socket is as quick as they publish, which I could not check.

Risk: low for the conversation. It costs an ElevenLabs account (same voice, recorded lines stay valid), or it means Aura-2 on the Deepgram key you already have (a different voice, so every recorded line is made again and you must like the voice).

Sketch: set `CASCADE_VOICE_PROVIDER=elevenlabs` with a key and voice id, run `measure-voices.ts` once (cents) to get the real first-audio figure from here, and switch only if it beats 500 ms clearly. No new code is needed for the ElevenLabs route.

### 2. Deepgram is asked to settle the words only when the turn has ended

**ESTIMATED**, from measured stage times.

- The request to settle (`Finalize`) is sent at the moment our detector ends the turn (`integrations/telephony/twilio/cascade-voice.gateway.ts:1510`).
- Its answer comes **420 ms** later (middle of 48 turns; slow quarter 555 ms). That is one trip to Deepgram and back from this laptop.
- The read of the line can only be trusted once the words are settled. The read that was actually used began **737 ms** after the caller's last sound (middle of 41). Read-ahead does start earlier on the running text, but Deepgram runs about 440 ms behind the caller (middle of 653 health readings), so the early text is usually missing the last words and the read starts again.
- The detector already knows about the quiet earlier: it asks Smart Turn after **128 ms** of quiet (`integrations/realtime/kernel/own-turns.ts:60`).

Sketch: send `Finalize` when Smart Turn is asked (128 ms of quiet), not when the turn ends. The words settle about 200 ms sooner on a normal turn and up to 900 ms sooner on a turn that waits for the ceiling. The read starts that much sooner, and so does "Got it.". The turn itself still ends by the same rules, so nothing is said to the caller any earlier than the detector allows.

Saving: about 200 to 250 ms a turn.

Risk: medium. If the caller was only pausing, Deepgram will have closed its sentence at the pause. The code already joins such parts and already repairs the known damage (a street number split in two, a full stop after half a line: `integrations/cascade/fragments.ts:33`). But this would make splits more common, and addresses and phone numbers are where they hurt. It must be tried on the audio rehearsal (real Deepgram, a few cents) before a real call. A gentler variant with the same idea: lower Deepgram's own quiet setting from 400 ms (`integrations/stt/deepgram.provider.ts:36`).

### 3. Haiku still writes its reasons before saving, on one read in three

**MEASURED.**

- The save request tells Claude "Never explain" (`integrations/cascade/cascade-prompt.ts:101`). It still does: **17 of 54 reads (31 %)** came back with a sentence of explanation in front of the save.
- Reads with an explanation took **1,737 ms** (middle of 17). Reads without took **1,157 ms** (middle of 37). That is **580 ms** more.
- The clerk waits for this read before choosing its line on 84 % of turns (`cascade-voice.gateway.ts:2558-2571`), so those 580 ms are silence on the call.
- One caution: lines that get an explanation may also be the harder lines. Part of the 580 ms may be the line, not the explanation.

Sketch: make it impossible instead of asking. Give the save request a small "nothing to save" tool and force a tool call (`tool_choice: any`, which the understanding request already uses: `integrations/cascade/anthropic-text-model.ts:88`, `cascade-prompt.ts:113-114`). With a forced tool call Claude cannot write text first.

Saving: 580 ms on about a third of reads, about 150 ms averaged over all turns.

Risk: medium. Twice already a change to the shape of this request changed what it saves (4 December: understanding merged in, saving broke; 17 December: danger asked for first, 6 saves of 12 lost). So this needs the scoreboard run before and after (`npm run cascade:scoreboard -- --live`, under a dollar). If saving drops, do not ship it.

### 4. A caller's question is answered by three requests in a row

**MEASURED** (the wait), **ESTIMATED** (the saving).

- Model-answered turns are the slowest: first sound **3,882 ms** (middle of 10), against 2,809 ms for a clerk line.
- The order is: read the meaning (Haiku, about 1 s), then ask the reply model (first words **1,060 ms** later, 9 turns), then the voice (0.5 s).
- An early reply request already exists (`cascade-voice.gateway.ts:1775-1791`). It only starts when the word rules already think the line is a question or a complaint. In these calls it was kept on 1 or 2 of the 10 turns. On the others the reply model was asked a middle of about **1,060 ms after the words were in**, because the rules had guessed "a detail" and the model's reading said otherwise.

Sketch: start the early reply on every line the word rules are not sure of, not only on lines they take for a question. Keep it only if the reading then says a reply is wanted, exactly as today. Throw it away otherwise, unheard.

Saving: 0.7 to 1.0 s on those turns, about one turn in six. About 150 ms averaged.

Risk: low to medium. No talk-over risk, since nothing is said sooner than it is approved. The cost is one extra small request on many turns (gpt-5.4-nano, mostly cached: a fraction of a cent a call). The early request is written with the rules' guess at the kind of line, so the wording could be slightly off on a complaint. Check on the rehearsal personas that complain.

### 5. One turn in four waits the full 1.2 s for words

**MEASURED** (the wait), **ESTIMATED** (the saving).

- After the turn ends the gateway waits for Deepgram's settled words, at most `wordsWaitMs` = 1,200 ms (`cascade-voice.gateway.ts:211`, `:1660-1679`, `:1945`).
- 33 of 50 turns had their words within 0.6 s (middle 343 ms). **12 of 50 (24 %) waited 1.1 s or longer.**
- Of those 12, seven were Deepgram being slow or reconnecting (its words did change late). Nothing local fixes those. `7bfff3c7` alone had 29 seconds of stalled transcriber.
- The other **five** are different. Deepgram never sent a settled result at all. The running text had stopped changing within about 0.3 s of the turn's end and was complete. The gateway waited out the whole 1.2 s and then used that same text. The code comment says Deepgram does not always answer a `Finalize` when little audio is pending (`integrations/stt/deepgram.provider.ts:261-265`).

Sketch: a second way out of the wait. If the running text has not changed for about 400 ms after the turn ended, and Deepgram has worked through the audio to the end of the turn (the gateway already tracks this: `pastTurn`, `:1686`), take the text as settled.

Saving: 500 to 750 ms on about one turn in ten. About 60 ms averaged, but these are among the worst turns.

Risk: medium. This is the same place where real call df64611e took half a line for the whole line. The "worked through the audio" check is what guards it. Keep it strict.

### 6. A "finished" answer from the turn detector is thrown away if it is 15 ms late

**MEASURED.**

- A turn ends early when Smart Turn says the caller has finished. If its answer comes more than 400 ms after it was asked, the answer is dropped and the turn waits for the ceiling: 0.8, 1.0 or 1.5 s (`integrations/realtime/kernel/own-turns.ts:66`, `:93`, `:375`).
- Smart Turn runs on this laptop's processor. It usually takes 209 ms (middle of 158). One time in ten it takes over 450 ms.
- 20 of the 72 caller turns ended on the ceiling. In **10 of those 20**, Smart Turn had said "finished". Its answer had taken 415 to 540 ms, so it was dropped. The caller then waited for the ceiling.
- The other 10 ceilings are the detector doing its job: Smart Turn said the caller was not finished.

Sketch: raise `SMART_TURN_WAIT_MS` from 400 to about 650. A late "finished" then ends the turn about 0.65 s after the last sound instead of 1.0 or 1.5 s. The answer is still ignored if the caller has spoken again since it was asked (that check is already there, `own-turns.ts:373`).

Saving: the turn ends 400 to 870 ms sooner on about one turn in seven. The reply gains less, 0 to 400 ms, because the read has usually started in the quiet already. About 40 ms averaged. With finding 2 in place it gains nothing extra on the read, but still frees the turn sooner.

Risk: very low. It does not make the detector any more eager. It only stops discarding an answer it already trusts. The yes/no ceiling (800 ms) leaves the least room, so 650 is the most that still helps there.

### 7. About a hundred database round trips per turn

**MEASURED.**

Counted from the code, one `applyIntakeOperation` is:
- load: begin, set the tenant, read the call, read the whole transcript, commit, then read the live record from Redis (`call-session/call-session.service.ts:181`, `:764-793`; `database/database.module.ts:44-52`);
- save: begin, set the tenant, lock the call row, insert the transcript line if there is one, read the highest event number, insert each event, update the call, commit, then write Redis (`:526-612`).

That is 12 to 14 trips to Postgres and 2 to Redis for every operation. A logged event is 5 more (`:889-906`).

A normal detail turn makes these before its first sound: caller's words, state, judge, judgment, the save. Then the acknowledgement's log line and transcript line. After the reply: question heard, two log lines, one transcript line. In the journals:

- **7 operations** before the first sound (middle of 50 turns), **218 ms** of database time in all (slow tenth 634 ms).
- Each operation: 27 to 60 ms (middle). The save itself: 50 ms, slow tenth 164 ms, worst 1,123 ms.

Most of it does not delay the reply today, because it runs while Haiku is reading. What is on the path:
- the save after the read, about **50 ms** on most turns;
- the four operations in front of the read on turns where read-ahead was not used: the read started **181 ms** after the words (middle of 41).

Sketch: the gateway already holds the call's state in memory for the whole call. Pass it in instead of loading it again for every operation, and write each operation in one transaction with one event insert. That is 3 or 4 trips instead of 14. Keep the row lock: it is what stops two leads being made at the end of a call (`:543-551`). The say-back sentence could also be sent to the voice from the model's values while the save commits.

Saving: about 40 ms on a typical turn, about 130 ms on the slow tenth.

Risk: low, if the lock at the end of the call stays.

Worth knowing for later: on this laptop a trip to Postgres takes about 2 ms. On a hosted database a few milliseconds away, a hundred trips a turn becomes 0.3 to 0.5 s. Do this before the move, not after.

---

## The fixed waits, one by one

All in `integrations/telephony/twilio/cascade-voice.gateway.ts` unless said. "Paid" means the wait actually held up a reply in the four calls.

| Wait | Value | What it is for | How often paid | Cost when paid | If shortened |
|---|---|---|---|---|---|
| `wordsWaitMs` (`:211`) | 1,200 ms | The longest a turn waits for Deepgram's settled words | In full on 12 of 50 turns (24 %) | about 850 ms more than a normal turn | See finding 5. Shortening the number itself would cut off slow but real words: do not |
| `CLERK_READ_WAIT_MS` (`:421`) | 2,500 ms | The longest the clerk waits for Haiku's read | The clerk waited on 42 of 50 turns, 986 ms middle. The cap itself was hit on 2 | The read's own time, not the cap | Shortening it means asking for what was just said. Leave it. Make the read faster instead (findings 2, 3) |
| `VERDICT_WAIT_MS` (`:342`) | 1,300 ms | The longest a turn waits to learn what an unclear line means | 10 times in 72 turns, 652 ms middle, 1,224 ms worst | 0.5 to 1.2 s, on question turns | Do not shorten: a wrong guess is a wrong reply. Finding 4 uses the wait instead |
| `PATIENCE_MS` (`:370`) | 600 ms | A moment more when an address or vehicle answer is not whole | 5 of 48 turns (10 %) | up to 330 ms (it is counted from the last sound, so most is already spent) | Risk of cutting in mid-address, which you have complained about. The gain is about 20 ms a turn. Leave it |
| `COMMA_WAIT_MS` (`:374`) | 2,000 ms | Words that end on a comma: the caller is mid-sentence | 0 of 68 lines | nothing | Leave it |
| `ACK_HOLD_MS` (`:258`) | 700 ms (+400) | Holds "Got it." back so it lands close to its line | 6 of 35 acknowledgements. 23 of 35 played within 0.1 s of the words | It delays only the acknowledgement, never the reply | Leave it |
| `FILLER_AFTER_MS` (`:274`) | 1,100 ms | A thinking sound when a reply is late | 9 fillers in 72 turns | It delays nothing | Sooner means more fillers over callers who are still talking. Leave it |
| `QUESTION_WAIT_MS` (`:282`) | 300 ms | Nothing now | Never: the constant is not used anywhere | nothing | Can be deleted in the clean-up |
| Smart Turn wait (`own-turns.ts:66`) | 400 ms | How long a turn-detector answer is waited for | Missed by 15 to 140 ms on 10 of 72 turns | 0.4 to 0.9 s at the turn end | Raise it: finding 6 |
| Ceilings (`own-turns.ts:93`) | 800 / 1,000 / 1,500 ms | The longest quiet before a turn ends anyway | 20 of 72 turns; 10 were real "not finished" | First sound 2,955 ms against 2,599 ms | Lowering them is the direct cause of cut-offs. Leave them. Finding 6 removes half the cases safely |
| Quiet before Smart Turn may end a turn (`own-turns.ts:64`) | 250 ms | The least quiet before any turn ends | Every turn | It is the floor of the 300 to 500 ms turn end | Lower means talking over people. Leave it |

In short: none of the plain numbers should simply be turned down. The two worth touching are the Smart Turn wait (raise it) and the words wait (add a second way out).

## Checked, and not a problem

**The Anthropic prompt cache hits. MEASURED.**
- `cache_control` is set on the system prompt, which also covers the tool list (`integrations/cascade/anthropic-text-model.ts:83-85`).
- The fixed part is about 2,100 tokens for the save request and about 1,500 for the understanding request (system text plus tools, counted as characters divided by four). Both are constants, the same on every turn and every call.
- Claude Haiku 5.5 caches from **512 tokens** (Anthropic's model page, read today), not 1,024. Both requests are well over.
- In the four calls, **86 % of all input tokens were read from cache** (for example 121,728 of 140,902 on `7bfff3c7`). A call with no cache hits on Haiku could not reach that.
- Not determined: the journal keeps one total per call, for both models together. So I cannot show the split between the save and the understanding request. One line in the journal per request would settle it.
- There is no speed left to win here.

**Merging the two reads. Do not.** The save and the understanding already run side by side, so merging saves no time, only money. On 4 December merging them made the save stop saving names and places (scoreboard 79.6 % against 86.7 %; build log, "Understanding in context"). Starting them earlier is finding 2. They already start in the quiet (`readAhead`, `:1823`); what holds them back is how late the words settle.

**The journal.** It is kept in memory and written when the call ends (`integrations/realtime/journal/file-sink.ts:94`). It is not on the path of a reply.

**Reopened connections to the models.** I compared the understanding request's time after a short idle and a long one. Under 1 s idle: 1,197 ms (37). 4 to 10 s: 1,075 ms (11). Over 10 s: 1,322 ms (8). No clear penalty. The fastest ever was 843 ms, so about 0.85 s is the floor for one small Haiku request from this laptop. Part of that is distance, which the server move addresses.

**Lines voiced live (your question 6).** 41 of 50 first sounds were live. 24 of those were live because the line opens by saying the caller's detail back, which cannot be recorded ahead. The other 17 were read-backs, goodbyes with a name, and model answers. Each costs the 0.5 s of finding 1. I see no safe way to record more of them: the say-back was asked for, and it has to come first. The gain is in making live voice quicker, not rarer.

## Could not determine

- **ElevenLabs' own streaming speed from here.** No key is set, so the route has never run. The 150 to 300 ms in finding 1 rests on the Aura-2 measurement and ElevenLabs' published figures.
- **Why Deepgram sometimes sends no settled result** after `Finalize` (finding 5). The journal shows that it happens (5 of 50 turns), not why.
- **Why the reply model's first words now take 1,060 ms** through OpenRouter, when the same model measured 687 ms on 4 December. The prompt has grown since (business facts were added on 17 December). Only 9 turns, so it may also be chance.
- **How much of the 580 ms in finding 3 is the explanation itself.** The journal has no time of first token.
- **Real customers.** All four detailed calls were tests. The shares (how many turns hit a ceiling, how many lines are questions) will differ on real calls.

## Suggested order

1. Finding 6 (Smart Turn wait). One number, very low risk, free to test in the simulator.
2. Finding 7 (database), while splitting the big file anyway. No change in behaviour.
3. Finding 4 (early reply on unsure lines). Small change, cheap to check.
4. Finding 1 (voice). Needs your decision on an ElevenLabs account, then one measurement.
5. Findings 3, 2 and 5. Each needs a paid check first (scoreboard or audio rehearsal, under a dollar each), because each can change what is saved or heard.

After each one, take one real call and run `npm run call:layers -- latest`. The table at the top of this page is what to compare against.
