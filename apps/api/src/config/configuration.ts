/**
 * Environment configuration, validated at boot.
 *
 * The application refuses to start on invalid configuration rather than
 * discovering it mid-call. A missing Twilio auth token should be a failed
 * deploy, not a caller listening to silence.
 */

import { z } from 'zod';

const trimmedString = z.string().trim();

/**
 * Treats an empty variable as absent.
 *
 * `.env.example` ships every optional key as `KEY=`, so an unset value arrives
 * as `''` rather than undefined. Zod's `.optional()` only permits undefined, so
 * without this an untouched `OPENAI_BASE_URL=` fails `.url()` and the whole
 * application refuses to boot — a confusing failure for a key the operator
 * deliberately left blank.
 */
function optional<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(unsetIfBlank, schema.optional());
}

/** An empty variable as unset, so a default applies rather than `''` coerced to 0. */
function unsetIfBlank(value: unknown): unknown {
  return typeof value === 'string' && value.trim() === '' ? undefined : value;
}

const EnvSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    PUBLIC_BASE_URL: trimmedString.url().default('http://localhost:3000'),

    DATABASE_URL: trimmedString.min(1),
    DATABASE_MIGRATION_URL: optional(trimmedString.min(1)),
    REDIS_URL: trimmedString.min(1).default('redis://localhost:6379'),

    JWT_ACCESS_SECRET: trimmedString.min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_REFRESH_SECRET: trimmedString.min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: trimmedString.default('15m'),
    JWT_REFRESH_TTL: trimmedString.default('30d'),

    AI_PROVIDER: z.enum(['anthropic', 'openai', 'stub']).default('stub'),
    ANTHROPIC_API_KEY: optional(trimmedString),
    AI_ANTHROPIC_EXTRACTION_MODEL: trimmedString.default('claude-opus-5'),
    AI_ANTHROPIC_RESPONSE_MODEL: trimmedString.default('claude-opus-5'),
    OPENAI_API_KEY: optional(trimmedString),
    /**
     * Points the OpenAI adapter at an OpenAI-compatible gateway — OpenRouter,
     * Together, Groq, a local vLLM. Leave unset for OpenAI itself.
     */
    OPENAI_BASE_URL: optional(trimmedString.url()),
    AI_OPENAI_EXTRACTION_MODEL: trimmedString.default('gpt-4o'),
    AI_OPENAI_RESPONSE_MODEL: trimmedString.default('gpt-4o'),

    /**
     * gather  — Twilio recognises and speaks; simplest.
     * stream  — separate speech recognition and synthesis over a media stream.
     * chatgpt — one OpenAI realtime model listens, understands and speaks.
     * cascade — Deepgram hears, the clerk decides, a text model writes, ElevenLabs speaks.
     */
    VOICE_PIPELINE: z.enum(['gather', 'stream', 'chatgpt', 'cascade']).default('gather'),
    /** VOICE_PIPELINE=cascade: which provider writes the replies, and its model. */
    CASCADE_TEXT_MODEL: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['openai', 'anthropic', 'openrouter']).default('openai')),
    CASCADE_OPENAI_MODEL: optional(trimmedString),
    CASCADE_ANTHROPIC_MODEL: optional(trimmedString),
    /**
     * VOICE_PIPELINE=cascade: the model that writes the words said (fast, no tools) and the one that reads
     * the details from them (reliable, tools only). Defaults: gpt-5.4-nano and gpt-5.4-mini on OpenAI.
     */
    CASCADE_REPLY_MODEL: optional(trimmedString),
    CASCADE_EXTRACT_MODEL: optional(trimmedString),
    /** VOICE_PIPELINE=cascade: who reads the caller's lines, when not CASCADE_TEXT_MODEL's provider. anthropic: Claude Haiku 5.5, with ANTHROPIC_API_KEY. */
    CASCADE_EXTRACT_PROVIDER: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['openai', 'anthropic', 'openrouter']).optional()),
    /**
     * VOICE_PIPELINE=cascade: who leads the conversation. clerk (default): the clerk's own lines, a small model answers
     * questions in one sentence. model: one lead model (CASCADE_LEAD_MODEL) writes every reply and the clerk checks it.
     */
    CASCADE_LEAD: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['clerk', 'model']).default('clerk')),
    CASCADE_LEAD_MODEL: optional(trimmedString),
    /** VOICE_PIPELINE=cascade: the ElevenLabs model the voice speaks with (eleven_flash_v2_5 when unset). */
    ELEVENLABS_MODEL: optional(trimmedString),
    /** VOICE_PIPELINE=cascade: who carries the voice. openrouter: ElevenLabs' models through OpenRouter, with OPENROUTER_API_KEY. */
    CASCADE_VOICE_PROVIDER: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['openrouter', 'elevenlabs']).default('openrouter')),
    /** CASCADE_VOICE_PROVIDER=openrouter: the speech model (elevenlabs/eleven-flash-v2.5 when unset) and voice (sarah when unset). */
    CASCADE_VOICE_MODEL: optional(trimmedString),
    CASCADE_VOICE_ID: optional(trimmedString),
    OPENROUTER_API_KEY: optional(trimmedString),
    TWILIO_ACCOUNT_SID: optional(trimmedString),
    TWILIO_AUTH_TOKEN: optional(trimmedString),
    TWILIO_VALIDATE_SIGNATURE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    TWILIO_TTS_VOICE: trimmedString.default('Polly.Joanna'),

    // Stream pipeline speech providers. Setting an OpenAI model selects OpenAI
    // for that half; otherwise Deepgram / ElevenLabs are used.
    AI_TRANSCRIPTION_MODEL: optional(trimmedString),
    AI_TRANSCRIPTION_SILENCE_MS: z.coerce.number().int().min(200).max(3000).default(600),
    AI_TTS_MODEL: optional(trimmedString),
    AI_TTS_VOICE: trimmedString.default('marin'),
    AI_TTS_INSTRUCTIONS: optional(trimmedString),

    // VOICE_PIPELINE=chatgpt: a speech-to-speech model for the whole call.
    AI_REALTIME_MODEL: trimmedString.default('gpt-realtime-mini'),
    AI_REALTIME_VOICE: trimmedString.default('marin'),
    AI_REALTIME_SILENCE_MS: z.coerce.number().int().min(200).max(3000).default(900),
    /**
     * How the caller's turn is ended. server_vad: after AI_REALTIME_SILENCE_MS
     * of quiet. semantic_vad: OpenAI also judges from the words whether the
     * caller has finished, so a pause to think does not end their turn.
     */
    AI_REALTIME_TURN_DETECTION: z.enum(['server_vad', 'semantic_vad']).default('server_vad'),
    /** semantic_vad only: how quickly a turn is ended. */
    AI_REALTIME_VAD_EAGERNESS: z.enum(['low', 'medium', 'high', 'auto']).default('auto'),
    /** OpenAI's input noise reduction. Phones are near-field. */
    AI_REALTIME_NOISE_REDUCTION: z.enum(['near_field', 'far_field', 'off']).default('near_field'),
    /** Playback speed of the receptionist's voice, 0.25 to 1.5. Unset: OpenAI's default of 1. Recorded fillers and greetings use it too. */
    AI_REALTIME_SPEED: optional(z.coerce.number().min(0.25).max(1.5)),
    /**
     * How hard a reasoning realtime model (gpt-realtime-2 and its versions)
     * thinks before it replies. Unset: nothing is sent, and OpenAI's default
     * of low applies. Never sent to another model, which could refuse the
     * session's settings over it.
     */
    AI_REALTIME_REASONING_EFFORT: optional(z.enum(['minimal', 'low', 'medium', 'high', 'xhigh'])),
    /**
     * How long the first reply to a caller turn waits for their words to be
     * transcribed, from the end of the turn, so the model is told what they
     * said. On a real call they took 400 to 560 ms. 0 asks for the reply at
     * once, without them.
     */
    AI_REALTIME_WORDS_WAIT_MS: z.preprocess(unsetIfBlank, z.coerce.number().int().min(0).max(2000).default(300)),
    /**
     * A streaming transcriber that listens beside the realtime session, so
     * the caller's words are known as their turn ends and the first reply
     * does not wait for them. deepgram needs DEEPGRAM_API_KEY. off: the
     * reply waits for the session's own transcript, as before.
     */
    AI_REALTIME_LIVE_WORDS: z.preprocess(unsetIfBlank, z.enum(['off', 'deepgram']).default('off')),
    /**
     * On a turn that answers a question whose follow-up is already known,
     * ask the follow-up first and save the answer straight after, so the
     * caller does not wait through the save for the next question. Needs the
     * caller's words at the end of the turn (AI_REALTIME_LIVE_WORDS). Off
     * until measured on calls.
     */
    AI_REALTIME_SPEAK_FIRST: z.preprocess(unsetIfBlank, z.enum(['on', 'off']).default('on')),
    /**
     * Whose words the call keeps for each caller turn: the call's transcript,
     * what the backend and the judge read. openai: the realtime session's
     * own transcription (AI_REALTIME_TRANSCRIPTION_MODEL), as before.
     * deepgram: the live transcriber's (needs AI_REALTIME_LIVE_WORDS=deepgram),
     * with the session's where it has none. The reply is the same either way.
     */
    AI_REALTIME_TRANSCRIPT: z.preprocess(unsetIfBlank, z.enum(['openai', 'deepgram']).default('openai')),
    /**
     * How much longer, in ms, the reply waits after the turn detector has
     * ended a turn that answers a question people stop and think over (what
     * happened, where they are, the vehicle, their name, a new number), in
     * case the caller goes on. What they say in that time is answered as one
     * turn with what came before. Not after a yes or no, the year, or a
     * question of theirs. 0 waits no longer than AI_REALTIME_SILENCE_MS.
     */
    AI_REALTIME_PATIENCE_MS: z.coerce.number().int().min(0).max(2000).default(0),
    /**
     * The gateway's own end-of-turn detector. shadow: it listens to every
     * call and writes, beside each turn's timing, how much sooner than
     * OpenAI it would have known the caller had finished; nothing a caller
     * hears depends on it. off: it does not run. own: the gateway ends the
     * caller's turns itself, with Silero VAD and Smart Turn (loaded for it
     * from TURN_MODELS_DIR), and OpenAI detects none (`turn_detection: null`);
     * AI_REALTIME_PATIENCE_MS and AI_REALTIME_PREDICT are not applied.
     */
    AI_REALTIME_ENDPOINT: z.preprocess(unsetIfBlank, z.enum(['off', 'shadow', 'own']).default('shadow')),
    /**
     * Two open turn models listening to each call in shadow: Silero VAD on
     * every frame, and Smart Turn v3.2 (in a worker thread) at each quiet of
     * about 200 ms after speech. What they make of each turn goes into its
     * TURN_TIMING as `turnModels`; nothing a caller hears depends on them.
     * Needs the models in TURN_MODELS_DIR (npm run models:fetch). off (the
     * default): they are not loaded.
     */
    AI_REALTIME_TURN_MODELS: z.preprocess(unsetIfBlank, z.enum(['off', 'shadow']).default('off')),
    /** Where the turn models are. Not set: apps/api/.cache/models. */
    TURN_MODELS_DIR: z.preprocess(unsetIfBlank, z.string().optional()),
    /** onnxruntime threads for Smart Turn, in its worker. */
    AI_REALTIME_TURN_MODEL_THREADS: z.preprocess(unsetIfBlank, z.coerce.number().int().min(1).max(8).default(2)),
    /**
     * Predictive response generation. end: when the gateway's own detector
     * takes the caller to have finished an answer whose follow-up question is
     * known, that reply is asked for at once, outside the conversation, kept
     * back, and said when OpenAI ends the turn, if the caller's finished line
     * is what it was made for. A reply thrown away is paid for all the same:
     * at most 8 are made on a call, and none after 3 were thrown away. off:
     * every reply is asked for after the turn has ended. speech: as end, and
     * also while the caller is still speaking, once their words so far have
     * read as a whole answer for a moment. Needs
     * AI_REALTIME_ENDPOINT, AI_REALTIME_SPEAK_FIRST=on and AI_REALTIME_LIVE_WORDS.
     */
    AI_REALTIME_PREDICT: z.preprocess(unsetIfBlank, z.enum(['off', 'end', 'speech']).default('off')),
    /**
     * When a reply made ahead of time (AI_REALTIME_PREDICT) may be said.
     * commit: once OpenAI has ended the turn and the turn's reply has been
     * decided. guarded: as soon as the gateway's own end-of-turn detector is
     * sure the caller has finished and they have been quiet 350 ms, or OpenAI
     * has ended the turn, whichever comes first. It is still checked when the
     * turn's reply is decided, and stopped if it no longer holds, or at once
     * if the caller goes on speaking.
     */
    AI_REALTIME_RELEASE: z.preprocess(unsetIfBlank, z.enum(['commit', 'guarded']).default('commit')),
    /**
     * on: a name that does not come through as a known first name ("It's
     * travel." for "It's Trevor") is asked to be spelled, once a call. off:
     * it is saved as the model heard it, with nothing asked and nothing of it
     * said back.
     */
    AI_REALTIME_SPELL_NAME: z.preprocess(unsetIfBlank, z.enum(['on', 'off']).default('off')),
    /** Transcribes the caller for the call record; the realtime model hears the audio itself. */
    // The larger model: on real calls the mini one, though told the language
    // is English, wrote caller lines in Korean, Arabic and Turkish, and the
    // judge reads these lines to take a yes.
    AI_REALTIME_TRANSCRIPTION_MODEL: trimmedString.default('gpt-4o-transcribe'),
    /**
     * Where the recorded fillers ("Got it.", "One moment.") and greetings are
     * kept between starts, so each is asked of the realtime model once and
     * not at every start. A relative path is taken from where the API is
     * started (apps/api). `off`: recorded again at each start, as before.
     */
    AI_REALTIME_LINES_DIR: z.preprocess(unsetIfBlank, trimmedString.default('./.cache/realtime-lines')),
    /**
     * Where the journal of each call is written: everything the voice gateway
     * received and did, without audio, so the call can be replayed. It holds
     * what the caller said, their name, number and location. Unset: no
     * journal is kept.
     */
    CALL_JOURNAL_DIR: optional(trimmedString),
    /** Journals older than this many days are deleted at boot, with any audio kept beside them. 0 keeps them all. */
    CALL_JOURNAL_KEEP_DAYS: z.preprocess(unsetIfBlank, z.coerce.number().int().min(0).default(14)),
    /**
     * on: the caller's side of each call is also kept as sound, a .wav beside
     * the journal, so a line a transcriber got wrong can be listened to and
     * transcribed again (`npm run call:audio`). A recording of the caller:
     * off by default, only with CALL_JOURNAL_DIR set, and where callers must
     * be told they are recorded, they must be told before it is turned on.
     */
    CALL_JOURNAL_AUDIO: z.preprocess(unsetIfBlank, z.enum(['on', 'off']).default('off')),

    /**
     * TypeSafe Jev judges whether a location is precise enough to dispatch to
     * and whether the caller is in danger. Optional: without a key the regex
     * rules decide alone.
     */
    TYPESAFE_API_KEY: optional(trimmedString),
    /** off: the rules judge alone even with a key set. */
    TYPESAFE_ENABLED: z.preprocess(unsetIfBlank, z.enum(['on', 'off']).default('on')),
    TYPESAFE_MODEL: trimmedString.default('jev-latest'),
    /** Per request. A tool call waits for this, so it is short; on timeout the rules decide. */
    TYPESAFE_TIMEOUT_MS: z.coerce.number().int().min(200).max(10_000).default(1500),

    DEEPGRAM_API_KEY: optional(trimmedString),
    DEEPGRAM_MODEL: trimmedString.default('nova-3'),
    ELEVENLABS_API_KEY: optional(trimmedString),
    ELEVENLABS_VOICE_ID: optional(trimmedString),

    WHATSAPP_PROVIDER: z.enum(['twilio', 'console']).default('console'),
    TWILIO_WHATSAPP_FROM: trimmedString.default('whatsapp:+14155238886'),
    TWILIO_WHATSAPP_CONTENT_SID: optional(trimmedString),

    RATE_LIMIT_TTL: z.coerce.number().int().positive().default(60),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
    ENABLE_DEV_SIMULATOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  // Cross-field rules: a provider selected without its credentials is a
  // misconfiguration that would only surface on a live call.
  .superRefine((env, ctx) => {
    if (env.AI_PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ANTHROPIC_API_KEY'],
        message: 'ANTHROPIC_API_KEY is required when AI_PROVIDER=anthropic',
      });
    }
    if (env.AI_PROVIDER === 'openai' && !env.OPENAI_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OPENAI_API_KEY'],
        message: 'OPENAI_API_KEY is required when AI_PROVIDER=openai',
      });
    }
    if (env.WHATSAPP_PROVIDER === 'twilio' && (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TWILIO_ACCOUNT_SID'],
        message: 'Twilio credentials are required when WHATSAPP_PROVIDER=twilio',
      });
    }
    if (env.VOICE_PIPELINE === 'chatgpt' && !env.OPENAI_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OPENAI_API_KEY'],
        message: 'OPENAI_API_KEY is required when VOICE_PIPELINE=chatgpt',
      });
    }
    if (env.VOICE_PIPELINE === 'chatgpt' && env.AI_REALTIME_LIVE_WORDS === 'deepgram' && !env.DEEPGRAM_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DEEPGRAM_API_KEY'],
        message: 'DEEPGRAM_API_KEY is required when AI_REALTIME_LIVE_WORDS=deepgram',
      });
    }
    if (env.VOICE_PIPELINE === 'cascade') {
      const needed: Array<[keyof typeof env, string]> = [
        ['DEEPGRAM_API_KEY', 'Deepgram is the only transcriber'],
        ...(env.CASCADE_VOICE_PROVIDER === 'elevenlabs'
          ? ([
              ['ELEVENLABS_API_KEY', 'CASCADE_VOICE_PROVIDER=elevenlabs is the voice'],
              ['ELEVENLABS_VOICE_ID', 'ElevenLabs needs a voice'],
            ] as Array<[keyof typeof env, string]>)
          : ([['OPENROUTER_API_KEY', 'CASCADE_VOICE_PROVIDER=openrouter carries the voice']] as Array<[keyof typeof env, string]>)),
        [env.CASCADE_TEXT_MODEL === 'anthropic' ? 'ANTHROPIC_API_KEY' : env.CASCADE_TEXT_MODEL === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY', `CASCADE_TEXT_MODEL=${env.CASCADE_TEXT_MODEL} writes the replies`],
      ];
      const reads = env.CASCADE_EXTRACT_PROVIDER;
      if (reads) needed.push([reads === 'anthropic' ? 'ANTHROPIC_API_KEY' : reads === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY', `CASCADE_EXTRACT_PROVIDER=${reads} reads the caller's lines`]);
      for (const [key, why] of needed) {
        if (!env[key]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required when VOICE_PIPELINE=cascade: ${why}` });
      }
    }
    if (env.VOICE_PIPELINE === 'stream') {
      if (env.AI_TRANSCRIPTION_MODEL) {
        if (!env.OPENAI_API_KEY) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['OPENAI_API_KEY'],
            message: 'OPENAI_API_KEY is required when AI_TRANSCRIPTION_MODEL is set',
          });
        }
      } else if (!env.DEEPGRAM_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['AI_TRANSCRIPTION_MODEL'],
          message:
            'VOICE_PIPELINE=stream needs speech recognition: set AI_TRANSCRIPTION_MODEL (OpenAI) or DEEPGRAM_API_KEY',
        });
      }

      if (env.AI_TTS_MODEL) {
        if (!env.OPENAI_API_KEY) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['OPENAI_API_KEY'],
            message: 'OPENAI_API_KEY is required when AI_TTS_MODEL is set',
          });
        }
      } else if (!env.ELEVENLABS_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['AI_TTS_MODEL'],
          message:
            'VOICE_PIPELINE=stream needs a voice: set AI_TTS_MODEL (OpenAI) or ELEVENLABS_API_KEY',
        });
      }
    }
    if (env.NODE_ENV === 'production') {
      if (env.ENABLE_DEV_SIMULATOR) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ENABLE_DEV_SIMULATOR'],
          message:
            'ENABLE_DEV_SIMULATOR must be false in production: it exposes an unauthenticated conversation endpoint',
        });
      }
      if (!env.TWILIO_VALIDATE_SIGNATURE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TWILIO_VALIDATE_SIGNATURE'],
          message:
            'TWILIO_VALIDATE_SIGNATURE must be true in production: it is what stops forged call webhooks',
        });
      }
    }
  });

export type AppConfig = z.infer<typeof EnvSchema>;

export function validateEnv(raw: Record<string, unknown>): AppConfig {
  const result = EnvSchema.safeParse(raw);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  return result.data;
}
