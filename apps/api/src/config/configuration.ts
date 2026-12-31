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
     * cascade — Deepgram hears, the clerk decides, a text model writes, ElevenLabs speaks.
     *
     * `stream` and `chatgpt` were removed on 30 December 2026 (in git history at
     * c7959a5). Their settings (AI_REALTIME_*, AI_TRANSCRIPTION_*, AI_TTS_*) are no
     * longer read: left in a .env they are ignored, not refused.
     */
    VOICE_PIPELINE: z
      .enum(['gather', 'cascade'], {
        errorMap: () => ({ message: "VOICE_PIPELINE must be gather or cascade (stream and chatgpt were removed on 30 December 2026)" }),
      })
      .default('gather'),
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
    /**
     * VOICE_PIPELINE=cascade, clerk-led: on, a caller who chats is answered without the next question on every reply, led
     * back to the same question, and told who they are talking to by the code (`integrations/cascade/small-talk.ts`).
     * off (default): nothing is changed.
     */
    CASCADE_SMALL_TALK: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['on', 'off']).default('off')),
    /**
     * VOICE_PIPELINE=cascade, clerk-led: on, the clerk's question is paced while the caller chats or veers off: it does not
     * follow every reply, the same question is led back to (never the next one), and it is put CASCADE_STAY_NO_JOB_ASKS
     * times (2) while nothing about a job is known, then no more; once a job is known the open question gets
     * CASCADE_STAY_JOB_HEARINGS hearings (3) before the usual rules move on. off (default): a question heard twice is set
     * aside for the next, as before.
     */
    CASCADE_STAY_ON_QUESTION: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['on', 'off']).default('off')),
    CASCADE_STAY_NO_JOB_ASKS: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(0).max(10).default(2)),
    CASCADE_STAY_JOB_HEARINGS: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(0).max(10).default(3)),
    /** CASCADE_REACT=on: the model that words a reaction, when not the reply model (on OpenRouter any maker's, such as claude-haiku-5-5). */
    CASCADE_REACT_MODEL: optional(trimmedString),
    /**
     * VOICE_PIPELINE=cascade, clerk-led: on, the reply model words a short reaction to what the caller said, heard in place
     * of the recorded "Okay." before the clerk's question, and words the apology and the greeting said back
     * (`integrations/cascade/react.ts`). The clerk still chooses every question. off (default): nothing is changed.
     */
    CASCADE_REACT: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['on', 'off']).default('off')),
    /**
     * VOICE_PIPELINE=cascade, clerk-led: work begun before the caller's turn has ended, all off by default.
     * CASCADE_REPLY_AHEAD=on: the reply is begun in the quiet after their words, the turn still open, and kept if nothing
     * changes by its end (one more paid reply request whenever they go on instead).
     * CASCADE_VOICE_AHEAD=on: an early reply's first sentence is sent to the voice at once and its audio kept back until
     * the sentence is approved (its characters are paid for when it is thrown away, too).
     * CASCADE_LISTENING_SOUNDS=on: a recorded "Mm-hm." in the pause of a caller whose unfinished answer is being waited out.
     */
    CASCADE_REPLY_AHEAD: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['on', 'off']).default('off')),
    CASCADE_VOICE_AHEAD: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['on', 'off']).default('off')),
    CASCADE_LISTENING_SOUNDS: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['on', 'off']).default('off')),
    /**
     * VOICE_PIPELINE=cascade: a reply that has not started after this many milliseconds is asked for a second time, and
     * the first of the two to start is spoken (real call 05cc3f4e: one reply took 2.6 s to start, the rest about 1 s).
     * 1500 when unset; 0 never asks twice.
     */
    CASCADE_REPLY_HEDGE_MS: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(0).max(10_000).optional()),
    /**
     * VOICE_PIPELINE=cascade: when our turn detector's Smart Turn says the caller's sentence is complete, the turn ends
     * only once they have been quiet this many milliseconds since their last speech. 650 when unset; 0 for no extra wait.
     * The ceilings (0.8 / 1 / 1.5 s by the question) still end the turn when they come first. Measured on 8 recorded
     * calls: turns ended in a pause the caller went on from fell from 25 to 4 of 47, and a typical turn end came about
     * 0.4 s later.
     */
    /**
     * VOICE_PIPELINE=cascade: how strongly sound that is not the caller (a television, another voice, a cough) is ignored.
     * off (default): as before. soft: the bar is set from the caller's own voice, and a reply a wordless sound stopped is
     * always said again. medium: a sound pauses a reply but only words give it up, and a turn ends by its words. strong: a
     * sound does not even pause a reply until words arrive. See integrations/cascade/sound-isolation.ts.
     */
    CASCADE_SOUND_ISOLATION: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : typeof value === 'string' ? value.trim().toLowerCase() : value), z.enum(['off', 'soft', 'medium', 'strong']).default('off')),
    CASCADE_TURN_HOLD_MS: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(0).max(1_500).default(650)),
    /** VOICE_PIPELINE=cascade: the ElevenLabs model the voice speaks with (eleven_flash_v2_5 when unset). */
    ELEVENLABS_MODEL: optional(trimmedString),
    /**
     * VOICE_PIPELINE=cascade: who carries the voice. openrouter: ElevenLabs' models through OpenRouter, with OPENROUTER_API_KEY.
     * elevenlabs: ElevenLabs itself. assemblyai: AssemblyAI's text-to-speech, with ASSEMBLYAI_API_KEY. local: an open model on this computer, for testing, with no key (LOCAL_VOICE_* below).
     */
    CASCADE_VOICE_PROVIDER: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['openrouter', 'elevenlabs', 'local', 'assemblyai']).default('openrouter')),
    /**
     * CASCADE_VOICE_PROVIDER=assemblyai: AssemblyAI's text-to-speech, with ASSEMBLYAI_API_KEY (the transcriber's key).
     * The voice (aai-montgomery when unset) and the model (assemblyai-tts-1-1 when unset). See integrations/cascade/assemblyai-voice.ts.
     */
    ASSEMBLYAI_VOICE_ID: optional(trimmedString),
    ASSEMBLYAI_VOICE_MODEL: optional(trimmedString),
    /**
     * CASCADE_VOICE_PROVIDER=local: the engine the helper (scripts/local-voice/server.py) runs. kokoro (default): the more
     * natural voice, slow on a laptop processor. piper: plainer, fast on one.
     */
    LOCAL_VOICE_ENGINE: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['kokoro', 'piper']).default('kokoro')),
    /** The engine's voice: af_heart for kokoro, en_US-ljspeech-medium for piper when unset. */
    LOCAL_VOICE_NAME: optional(trimmedString),
    /** Where the helper's Python environment (venv) and each engine's model files (kokoro, piper) are. Outside the repository. D:/ai-models when unset. */
    LOCAL_VOICE_DIR: optional(trimmedString),
    /** The Python that runs the helper, when not the one in LOCAL_VOICE_DIR/venv. */
    LOCAL_VOICE_PYTHON: optional(trimmedString),
    /** The helper's port on 127.0.0.1 (5055 when unset). */
    LOCAL_VOICE_PORT: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(1).max(65535).optional()),
    /** Processor threads for the model (kokoro); unset leaves it to the engine. */
    LOCAL_VOICE_THREADS: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(1).max(64).optional()),
    /** A helper already running (http://127.0.0.1:<port>): the API then starts none. Only this computer's own address is accepted. */
    LOCAL_VOICE_URL: optional(trimmedString),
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

    /**
     * VOICE_PIPELINE=cascade ends the caller's turns on two open turn models, Silero VAD
     * and Smart Turn v3.2 (npm run models:fetch). Where they are. Not set: apps/api/.cache/models.
     */
    TURN_MODELS_DIR: z.preprocess(unsetIfBlank, z.string().optional()),
    /** onnxruntime threads for Smart Turn, in its worker. */
    AI_REALTIME_TURN_MODEL_THREADS: z.preprocess(unsetIfBlank, z.coerce.number().int().min(1).max(8).default(2)),
    /**
     * The model `npm run call:audio` transcribes a kept call's sound with, when it is asked to.
     */
    AI_REALTIME_TRANSCRIPTION_MODEL: trimmedString.default('gpt-4o-transcribe'),
    /**
     * Where the recorded fillers ("Got it.", "One moment.") and greetings are
     * kept between starts, so each is made by the voice once and not at
     * every start. A relative path is taken from where the API is started
     * (apps/api). `off`: recorded again at each start. (The name is from the
     * removed realtime pipeline; the cascade line bank reads it.)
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
    /**
     * Who transcribes the caller on the cascade pipeline: deepgram (default, needs DEEPGRAM_API_KEY) or tinyasr, an
     * open source model run on this machine (free, no key, less accurate: 40 of 50 important words against Deepgram's
     * 44 of 50 on real caller turns, 31 December 2026). tinyasr needs the three TINYASR_ paths below. Or assemblyai,
     * AssemblyAI's streaming service (needs ASSEMBLYAI_API_KEY): 65 of 74 important words against Deepgram's 61 of 74 on
     * 40 real caller turns that day. A free AssemblyAI account opens 5 sessions a minute, a paid one 200.
     */
    CASCADE_STT_PROVIDER: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['deepgram', 'tinyasr', 'assemblyai']).default('deepgram')),
    ASSEMBLYAI_API_KEY: optional(trimmedString),
    /**
     * AssemblyAI's `speech_model`. The default heard the same words on 40 caller turns as its Agent model
     * (assemblyai-stt-3-7-realtime-agent, dearer), which shows running words about 0.4 s sooner (31 December 2026).
     */
    ASSEMBLYAI_STT_MODEL: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), trimmedString.default('assemblyai-stt-3-7-realtime')),
    /** The helper program (tinyasr-stt.exe), the unpacked English model (en-ru-uk.tzf) and Silero VAD (silero_vad.onnx). */
    TINYASR_BINARY: optional(trimmedString),
    TINYASR_MODEL: optional(trimmedString),
    TINYASR_VAD: optional(trimmedString),
    TINYASR_THREADS: z.coerce.number().int().min(1).max(8).default(1),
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
    if (env.VOICE_PIPELINE === 'cascade') {
      const needed: Array<[keyof typeof env, string]> = [
        ...(env.CASCADE_STT_PROVIDER === 'tinyasr'
          ? ([
              ['TINYASR_BINARY', 'CASCADE_STT_PROVIDER=tinyasr runs this helper program'],
              ['TINYASR_MODEL', 'TinyASR needs its model file'],
              ['TINYASR_VAD', 'TinyASR needs silero_vad.onnx'],
            ] as Array<[keyof typeof env, string]>)
          : env.CASCADE_STT_PROVIDER === 'assemblyai'
            ? ([['ASSEMBLYAI_API_KEY', 'CASCADE_STT_PROVIDER=assemblyai is the transcriber']] as Array<[keyof typeof env, string]>)
            : ([['DEEPGRAM_API_KEY', 'CASCADE_STT_PROVIDER=deepgram is the transcriber']] as Array<[keyof typeof env, string]>)),
        ...(env.CASCADE_VOICE_PROVIDER === 'elevenlabs'
          ? ([
              ['ELEVENLABS_API_KEY', 'CASCADE_VOICE_PROVIDER=elevenlabs is the voice'],
              ['ELEVENLABS_VOICE_ID', 'ElevenLabs needs a voice'],
            ] as Array<[keyof typeof env, string]>)
          : env.CASCADE_VOICE_PROVIDER === 'local'
            ? []
            : env.CASCADE_VOICE_PROVIDER === 'assemblyai'
              ? ([['ASSEMBLYAI_API_KEY', 'CASCADE_VOICE_PROVIDER=assemblyai is the voice']] as Array<[keyof typeof env, string]>)
            : ([['OPENROUTER_API_KEY', 'CASCADE_VOICE_PROVIDER=openrouter carries the voice']] as Array<[keyof typeof env, string]>)),
        [env.CASCADE_TEXT_MODEL === 'anthropic' ? 'ANTHROPIC_API_KEY' : env.CASCADE_TEXT_MODEL === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY', `CASCADE_TEXT_MODEL=${env.CASCADE_TEXT_MODEL} writes the replies`],
      ];
      const reads = env.CASCADE_EXTRACT_PROVIDER;
      if (reads) needed.push([reads === 'anthropic' ? 'ANTHROPIC_API_KEY' : reads === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY', `CASCADE_EXTRACT_PROVIDER=${reads} reads the caller's lines`]);
      for (const [key, why] of needed) {
        if (!env[key]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required when VOICE_PIPELINE=cascade: ${why}` });
      }
      // The local voice has no key, and a call's words go to it: only this computer's own address.
      if (env.CASCADE_VOICE_PROVIDER === 'local' && env.LOCAL_VOICE_URL && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(env.LOCAL_VOICE_URL)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['LOCAL_VOICE_URL'], message: 'LOCAL_VOICE_URL must be this computer (http://127.0.0.1:<port>)' });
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
