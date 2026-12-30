import { resolve } from 'node:path';

import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CallSessionService } from '../../call-session/call-session.service';
import { TwilioVoiceController } from './twilio/twilio-voice.controller';
import { TwilioSignatureGuard } from './twilio/twilio-signature.guard';
import { MediaStreamGateway } from './twilio/media-stream.gateway';
import { StreamGate } from './twilio/stream-gate';
import { RealtimeFillerBank } from '../realtime/filler-bank';
import { GreetingBank } from '../realtime/greeting-bank';
import { createLineStore } from '../realtime/line-store';
import { REALTIME_LIVE_WORDS, createLiveWordsProvider } from '../realtime/live-words';
import { STT_PREOPENER, SttPreopener } from '../realtime/stt-preopen';
import type { SttProvider } from '../stt/stt-provider.interface';
import { REALTIME_TURN_MODELS, TurnModels } from '../realtime/turn-models';
import { CALL_JOURNAL_SINK } from '../realtime/journal/call-journal';
import { createJournalSink } from '../realtime/journal/file-sink';
import { RealtimeVoiceGateway } from './twilio/realtime-voice.gateway';
import { CASCADE_LINE_BANK, CASCADE_SETTINGS, CascadeVoiceGateway, DEFAULT_CASCADE_SETTINGS } from './twilio/cascade-voice.gateway';
import { CASCADE_CHECK_MODEL, CASCADE_EXTRACT_MODEL, CASCADE_LEAD_MODEL, CASCADE_TEXT_MODEL, type TextModel } from '../cascade/text-model';
import { CASCADE_VOICE, type CascadeVoice } from '../cascade/voice';
import { createCascadeModels, readTextModelProvider } from '../cascade/text-model.factory';
import type { TextModelProvider } from '../cascade/text-model';
import { ElevenLabsVoice } from '../cascade/elevenlabs-voice';
import { OpenRouterVoice } from '../cascade/openrouter-voice';

import { LineBank, lineVoiceOf } from '../cascade/line-bank';
import {
  OpenAiRealtimeConversation,
  REALTIME_CONVERSATION_FACTORY,
  readReasoningEffort,
  shutdownWarning,
  type NoiseReduction,
  type RealtimeConversationFactory,
  type TurnDetectionMode,
  type TurnEagerness,
} from '../realtime/openai-realtime-conversation';
import { BusinessesModule } from '../../modules/businesses/businesses.module';
import { SttModule } from '../stt/stt.module';
import { TtsModule } from '../tts/tts.module';

/** Both text models of the cascade path, built together (`createCascadeModels`). */
const CASCADE_MODELS = Symbol('CASCADE_MODELS');

/**
 * AI_REALTIME_SPEED as OpenAI accepts it, 0.25 to 1.5, or undefined for its
 * default of 1. Anything else is left out rather than sent: OpenAI would
 * refuse the session settings, and every call with them.
 */
/**
 * Where the recorded fillers and greetings are kept between starts
 * (AI_REALTIME_LINES_DIR), for the voice, model and speed the calls run in:
 * a take is only right for calls that sound like it. Null when set to `off`.
 */
function recordedLines(config: ConfigService) {
  return createLineStore(config.get<string>('AI_REALTIME_LINES_DIR', './.cache/realtime-lines'), {
    voice: config.get<string>('AI_REALTIME_VOICE', 'marin'),
    model: config.get<string>('AI_REALTIME_MODEL', 'gpt-realtime-mini'),
    speed: realtimeSpeed(config.get<unknown>('AI_REALTIME_SPEED')),
  });
}

function realtimeSpeed(value: unknown): number | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  const speed = Number(value);
  if (Number.isFinite(speed) && speed >= 0.25 && speed <= 1.5) return speed;
  new Logger('TelephonyModule').warn(`AI_REALTIME_SPEED=${String(value)} is not a speed from 0.25 to 1.5; using the default.`);
  return undefined;
}

/**
 * Telephony transport.
 *
 * Every pipeline is registered; VOICE_PIPELINE decides which TwiML the voice
 * webhook returns, and `main.ts` attaches only the WebSocket gateway that
 * pipeline uses. None is visible to the conversation engine.
 */
@Module({
  imports: [BusinessesModule, SttModule, TtsModule],
  controllers: [TwilioVoiceController],
  providers: [
    TwilioSignatureGuard,
    {
      provide: StreamGate,
      inject: [ConfigService, CallSessionService],
      useFactory: (config: ConfigService, callSession: CallSessionService) => new StreamGate(config, callSession),
    },
    MediaStreamGateway,
    RealtimeVoiceGateway,
    // Both banks are built by explicit factories: a constructor parameter typed
    // as a function or a `Pick<>` is not a class, and Nest silently injects
    // nothing for it (live calls once ran without fillers that way).
    {
      provide: RealtimeFillerBank,
      inject: [REALTIME_CONVERSATION_FACTORY, ConfigService],
      useFactory: (factory: RealtimeConversationFactory, config: ConfigService) => new RealtimeFillerBank(factory, recordedLines(config)),
    },
    {
      provide: GreetingBank,
      inject: [REALTIME_CONVERSATION_FACTORY, ConfigService],
      useFactory: (factory: RealtimeConversationFactory, config: ConfigService) =>
        new GreetingBank(factory, config.get<string>('AI_REALTIME_VOICE', 'marin'), recordedLines(config)),
    },
    {
      // The streaming transcriber that listens beside each call, or null:
      // with it the caller's words are known as their turn ends.
      provide: REALTIME_LIVE_WORDS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const pipeline = config.get<string>('VOICE_PIPELINE');
        if (pipeline !== 'chatgpt' && pipeline !== 'cascade') return null;
        const provider = createLiveWordsProvider({
          // The cascade pipeline hears through Deepgram alone, whatever AI_REALTIME_LIVE_WORDS says.
          setting: pipeline === 'cascade' ? 'deepgram' : config.get<string>('AI_REALTIME_LIVE_WORDS'),
          deepgramApiKey: config.get<string>('DEEPGRAM_API_KEY'),
          deepgramModel: config.get<string>('DEEPGRAM_MODEL'),
        });
        if (provider) new Logger('TelephonyModule').log(`The caller's words are read live by ${provider.name}; the first reply does not wait for the transcript.`);
        return provider;
      },
    },
    {
      // The live transcriber's connection for each call, opened at its voice webhook, or null with no live transcriber.
      provide: STT_PREOPENER,
      inject: [REALTIME_LIVE_WORDS],
      useFactory: (provider: SttProvider | null) => (provider ? new SttPreopener(provider) : null),
    },
    {
      // Silero VAD and Smart Turn, listening to each call in shadow, or null
      // (AI_REALTIME_TURN_MODELS). Nothing a caller hears depends on them.
      provide: REALTIME_TURN_MODELS,
      inject: [ConfigService],
      useFactory: async (config: ConfigService) => {
        // Also when the gateway ends the caller's turns itself (AI_REALTIME_ENDPOINT=own), which runs on them.
        const pipeline = config.get<string>('VOICE_PIPELINE');
        // The cascade pipeline always ends turns on them.
        const wanted =
          pipeline === 'cascade' || config.get<string>('AI_REALTIME_TURN_MODELS') === 'shadow' || config.get<string>('AI_REALTIME_ENDPOINT') === 'own';
        if ((pipeline !== 'chatgpt' && pipeline !== 'cascade') || !wanted) return null;
        const dir = config.get<string>('TURN_MODELS_DIR');
        return TurnModels.load(dir ? resolve(dir) : undefined, config.get<number>('AI_REALTIME_TURN_MODEL_THREADS', 2));
      },
    },
    {
      // Where the journal of each finished call is written, or null: with
      // no directory set the gateway keeps no journal.
      provide: CALL_JOURNAL_SINK,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const pipeline = config.get<string>('VOICE_PIPELINE');
        if (pipeline !== 'chatgpt' && pipeline !== 'cascade') return null;
        const keepDays = config.get<number>('CALL_JOURNAL_KEEP_DAYS', 14);
        const audio = config.get<string>('CALL_JOURNAL_AUDIO') === 'on';
        const sink = createJournalSink(config.get<string>('CALL_JOURNAL_DIR'), keepDays, audio);
        const logger = new Logger('TelephonyModule');
        if (sink) {
          const kept = keepDays > 0 ? `for ${keepDays} day${keepDays === 1 ? '' : 's'}` : 'until deleted by hand';
          const what = sink.keepsAudio ? 'what was said and done, and both sides of the call as sound: CALL_JOURNAL_AUDIO=on' : 'what was said and done, no audio';
          logger.log(`A journal of each call (${what}) is written to ${sink.dir} and kept ${kept}.`);
        } else if (audio) {
          logger.warn('CALL_JOURNAL_AUDIO=on does nothing without CALL_JOURNAL_DIR: no audio is kept.');
        }
        return sink;
      },
    },
    // The cascade pipeline's text model, voice and recorded lines: null on every
    // other pipeline, so nothing is built or checked for calls that never use them.
    {
      // Both models of the cascade path, built once: the reply model and the extract model are read from it.
      provide: CASCADE_MODELS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        if (config.get<string>('VOICE_PIPELINE') !== 'cascade') return null;
        const models = createCascadeModels({
          provider: readTextModelProvider(config.get<string>('CASCADE_TEXT_MODEL')),
          openaiApiKey: config.get<string>('OPENAI_API_KEY'),
          anthropicApiKey: config.get<string>('ANTHROPIC_API_KEY'),
          openrouterApiKey: config.get<string>('OPENROUTER_API_KEY'),
          replyModel: config.get<string>('CASCADE_REPLY_MODEL'),
          extractModel: config.get<string>('CASCADE_EXTRACT_MODEL'),
          extractProvider: config.get<TextModelProvider>('CASCADE_EXTRACT_PROVIDER'),
          leadModel: config.get<string>('CASCADE_LEAD_MODEL'),
          openaiModel: config.get<string>('CASCADE_OPENAI_MODEL'),
          anthropicModel: config.get<string>('CASCADE_ANTHROPIC_MODEL'),
        });
        const led = config.get<string>('CASCADE_LEAD') === 'model';
        new Logger('TelephonyModule').log(
          led
            ? `Cascade is MODEL-LED: every reply is written by ${models.lead.name}, checked by the clerk; details are read by ${models.extract.name}.`
            : `Cascade is clerk-led: replies are written by ${models.reply.name}; details are read by ${models.extract.name}.`,
        );
        return models;
      },
    },
    { provide: CASCADE_TEXT_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { reply: TextModel } | null) => models?.reply ?? null },
    { provide: CASCADE_EXTRACT_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { extract: TextModel } | null) => models?.extract ?? null },
    { provide: CASCADE_CHECK_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { check: TextModel } | null) => models?.check ?? null },
    { provide: CASCADE_LEAD_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { lead: TextModel } | null) => models?.lead ?? null },
    {
      provide: CASCADE_VOICE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        if (config.get<string>('VOICE_PIPELINE') !== 'cascade') return null;
        if (config.get<string>('CASCADE_VOICE_PROVIDER') === 'elevenlabs') {
          return new ElevenLabsVoice({
            apiKey: config.get<string>('ELEVENLABS_API_KEY') ?? '',
            voiceId: config.get<string>('ELEVENLABS_VOICE_ID') ?? '',
            model: config.get<string>('ELEVENLABS_MODEL') || undefined,
          });
        }
        const voice = new OpenRouterVoice({
          apiKey: config.get<string>('OPENROUTER_API_KEY') ?? '',
          model: config.get<string>('CASCADE_VOICE_MODEL') || undefined,
          voice: config.get<string>('CASCADE_VOICE_ID') || undefined,
          // The call's first live sentence does not pay for a cold speech route (real call df64611e, item 18).
          primeSpeech: true,
        });
        new Logger('TelephonyModule').log(`Cascade voice: ${voice.name}.`);
        return voice;
      },
    },
    {
      provide: CASCADE_LINE_BANK,
      inject: [CASCADE_VOICE, ConfigService],
      useFactory: (voice: CascadeVoice | null, config: ConfigService) =>
        voice ? new LineBank(voice, createLineStore(config.get<string>('AI_REALTIME_LINES_DIR', './.cache/realtime-lines'), lineVoiceOf(voice.name))) : null,
    },
    {
      provide: CASCADE_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({ ...DEFAULT_CASCADE_SETTINGS, lead: config.get<string>('CASCADE_LEAD') === 'model' ? ('model' as const) : ('clerk' as const) }),
    },
    CascadeVoiceGateway,
    {
      provide: REALTIME_CONVERSATION_FACTORY,
      inject: [ConfigService],
      useFactory: (config: ConfigService): RealtimeConversationFactory => {
        // Read once: the recorded fillers and greetings are made through this
        // factory too, so they play at the speed of the calls they are played on.
        const speed = realtimeSpeed(config.get<unknown>('AI_REALTIME_SPEED'));
        const model = config.get<string>('AI_REALTIME_MODEL', 'gpt-realtime-mini');
        const transcriptionModel = config.get<string>('AI_REALTIME_TRANSCRIPTION_MODEL', 'gpt-4o-transcribe');
        const reasoningEffort = readReasoningEffort(config.get<unknown>('AI_REALTIME_REASONING_EFFORT'));
        // Once, at start-up, while there is still time to change the setting:
        // from its shutdown day a model takes no calls at all. Only where
        // these models take the calls; the other pipelines never open a session.
        if (config.get<string>('VOICE_PIPELINE') === 'chatgpt') {
          const warnings = [
            shutdownWarning('AI_REALTIME_MODEL', model),
            shutdownWarning('AI_REALTIME_TRANSCRIPTION_MODEL', transcriptionModel),
          ];
          for (const warning of warnings) if (warning) new Logger('TelephonyModule').warn(warning);
        }
        return ({ instructions, callbacks, label, transcriptionPrompt, manualTurns }) =>
          new OpenAiRealtimeConversation({
            apiKey: config.get<string>('OPENAI_API_KEY') ?? '',
            model,
            voice: config.get<string>('AI_REALTIME_VOICE', 'marin'),
            silenceMs: config.get<number>('AI_REALTIME_SILENCE_MS', 900),
            turnDetection: config.get<TurnDetectionMode>('AI_REALTIME_TURN_DETECTION', 'server_vad'),
            eagerness: config.get<TurnEagerness>('AI_REALTIME_VAD_EAGERNESS', 'auto'),
            noiseReduction: config.get<NoiseReduction>('AI_REALTIME_NOISE_REDUCTION', 'near_field'),
            speed,
            reasoningEffort,
            transcriptionModel,
            transcriptionPrompt,
            instructions,
            callbacks,
            label,
            ...(manualTurns ? { manualTurns } : {}),
          });
      },
    },
  ],
  exports: [MediaStreamGateway, RealtimeVoiceGateway, CascadeVoiceGateway, RealtimeFillerBank, GreetingBank],
})
export class TelephonyModule {}
