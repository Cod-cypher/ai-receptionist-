/**
 * What a live speech-to-speech session looked like to the code that used it:
 * the interfaces of the removed `chatgpt` pipeline (openai-realtime-conversation.ts,
 * removed on 30 December 2026, in git history at c7959a5), kept word for word
 * because the recorded-line banks (filler-bank.ts, greeting-bank.ts) and their
 * tests are still written against them. Nothing here opens a session.
 */

export interface RealtimeToolCall {
  callId: string;
  name: string;
  arguments: string;
}

export interface RealtimeResponseSummary {
  id: string;
  status: 'completed' | 'cancelled' | 'failed' | 'incomplete' | string;
  toolCalls: RealtimeToolCall[];
  /** Why a failed response failed, as OpenAI reported it: "rate_limit_exceeded: ...". */
  failure?: string;
}

/**
 * Where OpenAI's turn detector says a stretch of the caller's speech lies, as
 * OpenAI reports it. For the record only: nothing in a call is decided by it.
 *
 * The times count the audio this session has been sent, in milliseconds from
 * its first byte. That is OpenAI's own clock. It is not the gateway's, nor
 * the live transcriber's: audio that reached the gateway before the session
 * was ready is sent late, and each service starts counting from what it was
 * sent first. Each field is there only when OpenAI gave it.
 */
export interface CallerSpeechTiming {
  /** `audio_start_ms` of the speech's onset (it includes the padding before the speech). */
  audioStartMs?: number;
  /** `audio_end_ms` of its end (it includes the silence that ended it). Only once the speech has stopped. */
  audioEndMs?: number;
  /** The audio item the speech will be committed as. */
  itemId?: string;
  /**
   * Caller audio given to the conversation and never sent to the session, in
   * milliseconds: audio from before the session was ready, beyond what is
   * kept for that. The session counts its positions from the first audio it
   * was sent, so they begin this much after the first audio given. Only when
   * some was lost.
   */
  lostMs?: number;
}

/**
 * What OpenAI said of one caller transcription beside its words, as it said
 * it. For the record only.
 */
export interface CallerTranscriptMeta {
  /** `completed`: the transcriber's last word on the item. `failed`: it gave none. */
  status: 'completed' | 'failed';
  /** The transcript exactly as OpenAI sent it, when trimming it changed it or left nothing. */
  raw?: string;
  /** Which part of the item's content was transcribed. */
  contentIndex?: number;
  /** Why it failed, as OpenAI put it: "code: message". */
  error?: string;
}

export interface RealtimeConversationCallbacks {
  /** Caller voice activity began: possibly a barge-in. `heard`: where OpenAI places it, for the record. */
  onSpeechStarted: (heard?: CallerSpeechTiming) => void;
  /** Caller voice activity ended; `durationMs` is how long it lasted. `heard`: where OpenAI places it, for the record. */
  onSpeechStopped?: (durationMs: number, heard?: CallerSpeechTiming) => void;
  /** A caller turn ended and was added to the conversation; its text follows later. */
  onCallerTurn: (itemId: string) => void;
  /**
   * OpenAI refused a commit of ours (`manualTurns`): the caller's turn is not
   * in its conversation, and no `onCallerTurn` will come for it. Left out,
   * the refusal is reported as any other error is.
   */
  onCommitFailed?: (reason: string) => void;
  /** The transcription of a caller turn, or null if it failed. `meta`: what else OpenAI said of it, for the record. */
  onCallerTranscript: (itemId: string, text: string | null, meta?: CallerTranscriptMeta) => void;
  /**
   * A response started. `requested` is false when the model started it on its
   * own. `reason` is the reason given with the request it answers: a reply
   * can start long after it was asked for, and the caller of this needs to
   * know which request has finally been answered.
   */
  onResponseStarted: (responseId: string, requested: boolean, reason?: string, tag?: string) => void;
  /** μ-law audio of one assistant message. */
  onAudio: (itemId: string, chunk: Buffer) => void;
  /** The running transcript of one assistant message. */
  onSpokenText: (itemId: string, textSoFar: string) => void;
  onResponseDone: (response: RealtimeResponseSummary) => void;
  /**
   * A response has begun a tool call: nothing more will be said in it, and
   * what the caller waits for is the reply to the call's results. `name`
   * is the tool, when OpenAI gives it this early.
   */
  onToolCallStarted?: (responseId: string, name: string | null) => void;
  /** Token usage reported for one response or one caller transcription. */
  onUsage?: (usage: { kind: 'response' | 'transcription'; usage: unknown }) => void;
  /**
   * A predicted reply (`predict`): its μ-law audio as it is made, the
   * running text of what it says, and its end. None of it is part of the
   * conversation, and none of it reaches the callbacks above.
   */
  onPredictionAudio?: (tag: string, chunk: Buffer) => void;
  onPredictionText?: (tag: string, textSoFar: string) => void;
  onPredictionDone?: (tag: string, status: 'completed' | 'cancelled' | 'failed') => void;
  onError: (error: Error) => void;
  onClose?: () => void;
}

/**
 * A reply asked for ahead of time, outside the conversation: made from what
 * it is given here and the session's settings, never from the conversation's
 * items, and added to nothing. Checked against OpenAI's realtime service on
 * 26 Nov 2026 (realtime-predict-probe.ts): such a response is made beside
 * one of the conversation's own, takes text of ours as its input, is
 * cancelled by its id, and is billed for whatever of it had been made.
 */
export interface PredictionRequest {
  /** The instructions for this one reply, whole: they replace the session's. */
  instructions: string;
  /** What it is to reply to, in order: the state of the call as a system message, the caller's words as theirs. */
  input: ReadonlyArray<{ role: 'system' | 'user'; text: string }>;
}

export type TurnDetectionMode = 'server_vad' | 'semantic_vad';
export type TurnEagerness = 'low' | 'medium' | 'high' | 'auto';
export type NoiseReduction = 'near_field' | 'far_field' | 'off';
/** How hard a reasoning model thinks before it replies, least first. */
export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface RealtimeConversationOptions {
  apiKey: string;
  model: string;
  voice: string;
  /** Caller silence that ends their turn (server VAD only). */
  silenceMs: number;
  /**
   * `server_vad` ends the turn after `silenceMs` of quiet. `semantic_vad`
   * also judges from the words whether the caller has finished, so a pause
   * to think ("it's near... um") does not end their turn.
   */
  turnDetection?: TurnDetectionMode;
  /** How quickly semantic VAD ends a turn. */
  eagerness?: TurnEagerness;
  /** OpenAI's input noise reduction. Phones are near-field; `off` disables it. */
  noiseReduction?: NoiseReduction;
  /**
   * Playback speed of the receptionist's audio (`session.audio.output.speed`),
   * 0.25 to 1.5. Unset sends nothing and leaves OpenAI's default of 1. Set
   * from `AI_REALTIME_SPEED`, which is unset by default: a knob for later
   * tuning, not a fix. A value outside the range is clamped to it, because
   * OpenAI would refuse the whole session.update and the call would never start.
   */
  speed?: number;
  /**
   * How hard a reasoning model thinks before it replies (`session.reasoning.effort`).
   * Unset sends nothing and leaves OpenAI's default of low. Set from
   * `AI_REALTIME_REASONING_EFFORT`, which is unset by default. Sent only to a
   * reasoning model (gpt-realtime-2 and its versions): OpenAI refuses the
   * whole session.update over a field a model does not take, and the call
   * would never start.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * The gateway ends the caller's turns itself (AI_REALTIME_ENDPOINT=own):
   * `turn_detection` is null, OpenAI sends no speech events, and a turn is
   * the audio appended since the last commit, committed by `commit()`.
   */
  manualTurns?: boolean;
  /** Model used to transcribe the caller for the call record. */
  transcriptionModel: string;
  /** Vocabulary for the transcriber: the business, its areas, common vehicles. */
  transcriptionPrompt?: string;
  /** Key terms for a transcriber that takes them (`transcriptionSettings`). Default: `TRANSCRIPTION_KEYWORDS`. */
  transcriptionKeywords?: readonly string[];
  instructions: string;
  callbacks: RealtimeConversationCallbacks;
  /** Names the call in the logs, so each session can be traced to the call that opened it. */
  label?: string;
}

export interface ResponseRequest {
  /** Replaces the session instructions for this one response. */
  instructions?: string;
  /** `none` for lines that must be spoken without tool use. */
  /** `required`: the reply must be a tool call, as for a save asked for on its own. */
  toolChoice?: 'auto' | 'none' | 'required';
  /** Why the response is wanted. Never sent to OpenAI; counted in the session's log line. */
  reason?: string;
  /**
   * The caller's own label for this request, handed back when its response
   * starts, so a reply asked for under a plan that has since changed can be
   * recognised and dropped. Never sent to OpenAI.
   */
  tag?: string;
  /**
   * Not added to the conversation, and not seen by the next response: for
   * lines recorded one by one, where a bad take must not become the context
   * the next one is made in.
   */
  outOfBand?: boolean;
}

/** One live session. An interface so the call gateway can be tested with a fake. */
export interface RealtimeConversation {
  appendAudio(chunk: Buffer): void;
  /**
   * The caller's turn is over (AI_REALTIME_ENDPOINT=own): the audio appended
   * since the last commit becomes their turn, as OpenAI's own detector would
   * have made it; `onCallerTurn` follows. Only on a session opened with
   * `manualTurns`.
   */
  commit?(): void;
  /** Asks for a response now, or as soon as the one in progress finishes. */
  requestResponse(request?: ResponseRequest): void;
  /**
   * Returns tool results to the model and lets it continue, after an optional
   * note, with optional one-off instructions. `null`: the results only, with
   * no reply asked for, because the reply that answers them has been asked
   * for already (the goodbye, when the call has ended).
   */
  submitToolResults(results: Array<{ callId: string; output: unknown }>, note?: string, request?: ResponseRequest | null): void;
  /**
   * Adds a system note to the conversation. A `pinned` note is the backend's
   * state and required action: there is one at a time, and adding the next
   * removes the last, so a long call does not carry every state it has been in.
   */
  addNote(text: string, options?: { pinned?: boolean }): void;
  /**
   * Adds a message the assistant is to be taken as having said already (a
   * greeting played from a recording), so the model carries on from it.
   * Optional: a conversation without it is told the same in a note.
   */
  addAssistantMessage?(text: string): void;
  /**
   * Stops the response in progress, if any, and drops the request waiting
   * behind it. `keepQueued` keeps that request: for stopping a reply that is
   * out of date without losing the one that replaces it.
   */
  cancelResponse(options?: { keepQueued?: boolean }): void;
  /**
   * Asks for a reply outside the conversation (`PredictionRequest`), and
   * gives the tag its audio, text and end come back under. Left out by a
   * conversation that cannot: nothing is predicted on it.
   */
  predict?(request: PredictionRequest): string;
  /** Gives a predicted reply up: stopped if it is still being made. Nothing more of it is reported. */
  cancelPrediction?(tag: string): void;
  /** Tells the model how much of an assistant message the caller actually heard. */
  truncate(itemId: string, audioEndMs: number): void;
  /**
   * Takes an assistant message the caller heard none of out of the
   * conversation (`conversation.item.delete`). A reply dropped unheard stays
   * in the model's history otherwise, as said: on a real call (f2024525) it
   * then told a caller who asked why they had not been answered "I did answer
   * earlier". Left out by a conversation that cannot.
   */
  forget?(itemId: string): void;
  close(): void;
}

export type RealtimeConversationFactory = (
  options: Pick<RealtimeConversationOptions, 'instructions' | 'callbacks' | 'label' | 'transcriptionPrompt' | 'manualTurns'>,
) => RealtimeConversation;
