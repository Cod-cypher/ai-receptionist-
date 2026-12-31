import { resolve } from 'node:path';

import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CallSessionService } from '../../call-session/call-session.service';
import { TwilioVoiceController } from './twilio/twilio-voice.controller';
import { TwilioSignatureGuard } from './twilio/twilio-signature.guard';
import { StreamGate } from './twilio/stream-gate';
import { createLineStore } from '../realtime/line-store';
import { REALTIME_LIVE_WORDS, createLiveWordsProvider } from '../realtime/live-words';
import { STT_PREOPENER, SttPreopener } from '../realtime/stt-preopen';
import type { SttProvider } from '../stt/stt-provider.interface';
import { REALTIME_TURN_MODELS, TurnModels } from '../realtime/turn-models';
import { CALL_JOURNAL_SINK } from '../realtime/journal/call-journal';
import { createJournalSink } from '../realtime/journal/file-sink';
import { CASCADE_LINE_BANK, CASCADE_SETTINGS, CascadeVoiceGateway, DEFAULT_CASCADE_SETTINGS } from './twilio/cascade-voice.gateway';
import { CASCADE_CHECK_MODEL, CASCADE_EXTRACT_MODEL, CASCADE_LEAD_MODEL, CASCADE_REACT_MODEL, CASCADE_TEXT_MODEL, type TextModel } from '../cascade/text-model';
import { CASCADE_VOICE, type CascadeVoice } from '../cascade/voice';
import { createCascadeModels, readTextModelProvider } from '../cascade/text-model.factory';
import type { TextModelProvider } from '../cascade/text-model';
import { AssemblyAiVoice } from '../cascade/assemblyai-voice';
import { ElevenLabsVoice } from '../cascade/elevenlabs-voice';
import { hedged } from '../cascade/hedged-text-model';
import { DEFAULT_LOCAL_VOICE_DIR, DEFAULT_LOCAL_VOICE_PORT, LocalVoice, LocalVoiceHelper, defaultLocalVoice, type LocalVoiceEngine } from '../cascade/local-voice';
import { OpenRouterVoice } from '../cascade/openrouter-voice';
import type { SoundIsolation } from '../cascade/sound-isolation';

import { LineBank, lineVoiceOf } from '../cascade/line-bank';
import { BusinessesModule } from '../../modules/businesses/businesses.module';

/** Both text models of the cascade path, built together (`createCascadeModels`). */
const CASCADE_MODELS = Symbol('CASCADE_MODELS');

/**
 * Telephony transport.
 *
 * VOICE_PIPELINE decides which TwiML the voice webhook returns: `gather`
 * needs nothing here, and for `cascade` `main.ts` attaches the cascade
 * WebSocket gateway. Neither is visible to the conversation engine. (The
 * `chatgpt` and `stream` pipelines were removed on 30 December 2026; they
 * are in git history at c7959a5.)
 */
@Module({
  imports: [BusinessesModule],
  controllers: [TwilioVoiceController],
  providers: [
    TwilioSignatureGuard,
    {
      provide: StreamGate,
      inject: [ConfigService, CallSessionService],
      useFactory: (config: ConfigService, callSession: CallSessionService) => new StreamGate(config, callSession),
    },
    {
      // The streaming transcriber that listens beside each call, or null:
      // with it the caller's words are known as their turn ends.
      provide: REALTIME_LIVE_WORDS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        if (config.get<string>('VOICE_PIPELINE') !== 'cascade') return null;
        const provider = createLiveWordsProvider({
          // The cascade pipeline hears through Deepgram, or through AssemblyAI or TinyASR (on this machine) when asked to.
          assemblyaiApiKey: config.get<string>('ASSEMBLYAI_API_KEY'),
          assemblyaiModel: config.get<string>('ASSEMBLYAI_STT_MODEL'),
          setting: config.get<string>('CASCADE_STT_PROVIDER') ?? 'deepgram',
          deepgramApiKey: config.get<string>('DEEPGRAM_API_KEY'),
          deepgramModel: config.get<string>('DEEPGRAM_MODEL'),
          tinyasr: {
            binary: config.get<string>('TINYASR_BINARY'),
            model: config.get<string>('TINYASR_MODEL'),
            vad: config.get<string>('TINYASR_VAD'),
            threads: config.get<number>('TINYASR_THREADS'),
          },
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
      // Silero VAD and Smart Turn, or null: the cascade pipeline ends the caller's turns on them.
      provide: REALTIME_TURN_MODELS,
      inject: [ConfigService],
      useFactory: async (config: ConfigService) => {
        if (config.get<string>('VOICE_PIPELINE') !== 'cascade') return null;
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
        if (config.get<string>('VOICE_PIPELINE') !== 'cascade') return null;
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
          reactModel: config.get<string>('CASCADE_REACT') === 'on' ? config.get<string>('CASCADE_REACT_MODEL') : undefined,
          openaiModel: config.get<string>('CASCADE_OPENAI_MODEL'),
          anthropicModel: config.get<string>('CASCADE_ANTHROPIC_MODEL'),
        });
        const led = config.get<string>('CASCADE_LEAD') === 'model';
        new Logger('TelephonyModule').log(
          led
            ? `Cascade is MODEL-LED: every reply is written by ${models.lead.name}, checked by the clerk; details are read by ${models.extract.name}.`
            : `Cascade is clerk-led: replies are written by ${models.reply.name}; details are read by ${models.extract.name}.${models.react ? ` Reactions are written by ${models.react.name}.` : ''}`,
        );
        return models;
      },
    },
    {
      provide: CASCADE_TEXT_MODEL,
      inject: [CASCADE_MODELS, ConfigService],
      // A reply slow to start is asked for a second time (CASCADE_REPLY_HEDGE_MS; 0 for never).
      useFactory: (models: { reply: TextModel } | null, config: ConfigService) => {
        if (!models) return null;
        const logger = new Logger('ReplyModel');
        return hedged(models.reply, config.get<number>('CASCADE_REPLY_HEDGE_MS'), (ms) => logger.warn(`No word of a reply after ${ms} ms: asked a second time.`));
      },
    },
    { provide: CASCADE_EXTRACT_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { extract: TextModel } | null) => models?.extract ?? null },
    { provide: CASCADE_CHECK_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { check: TextModel } | null) => models?.check ?? null },
    { provide: CASCADE_LEAD_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { lead: TextModel } | null) => models?.lead ?? null },
    { provide: CASCADE_REACT_MODEL, inject: [CASCADE_MODELS], useFactory: (models: { react: TextModel | null } | null) => models?.react ?? null },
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
        if (config.get<string>('CASCADE_VOICE_PROVIDER') === 'assemblyai') {
          const assembly = new AssemblyAiVoice({
            apiKey: config.get<string>('ASSEMBLYAI_API_KEY') ?? '',
            voice: config.get<string>('ASSEMBLYAI_VOICE_ID') || undefined,
            model: config.get<string>('ASSEMBLYAI_VOICE_MODEL') || undefined,
          });
          new Logger('TelephonyModule').log(`Cascade voice: ${assembly.name}.`);
          return assembly;
        }
        if (config.get<string>('CASCADE_VOICE_PROVIDER') === 'local') {
          // An open model on this computer, for testing: a helper process started here and stopped with the API.
          const logger = new Logger('TelephonyModule');
          const engine = (config.get<string>('LOCAL_VOICE_ENGINE') ?? 'kokoro') as LocalVoiceEngine;
          const name = config.get<string>('LOCAL_VOICE_NAME') || defaultLocalVoice(engine);
          const url = config.get<string>('LOCAL_VOICE_URL');
          const port = config.get<number>('LOCAL_VOICE_PORT') ?? DEFAULT_LOCAL_VOICE_PORT;
          const helper = url
            ? null
            : new LocalVoiceHelper({
                engine,
                voice: name,
                dir: config.get<string>('LOCAL_VOICE_DIR') || DEFAULT_LOCAL_VOICE_DIR,
                port,
                python: config.get<string>('LOCAL_VOICE_PYTHON') || undefined,
                threads: config.get<number>('LOCAL_VOICE_THREADS') ?? undefined,
              });
          const ready = helper?.start();
          ready?.catch((error: Error) => logger.error(`The local voice is not available: ${error.message}`));
          const local = new LocalVoice({ engine, voice: name, baseUrl: url || `http://127.0.0.1:${port}`, ready, stop: () => helper?.stop() });
          logger.log(`Cascade voice: ${local.name}.`);
          return local;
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
      useFactory: (config: ConfigService) => ({
        ...DEFAULT_CASCADE_SETTINGS,
        lead: config.get<string>('CASCADE_LEAD') === 'model' ? ('model' as const) : ('clerk' as const),
        react: config.get<string>('CASCADE_REACT') === 'on',
        smallTalk: config.get<string>('CASCADE_SMALL_TALK') === 'on',
        stayOnQuestion: config.get<string>('CASCADE_STAY_ON_QUESTION') === 'on',
        stayNoJobAsks: config.get<number>('CASCADE_STAY_NO_JOB_ASKS') ?? DEFAULT_CASCADE_SETTINGS.stayNoJobAsks,
        stayJobHearings: config.get<number>('CASCADE_STAY_JOB_HEARINGS') ?? DEFAULT_CASCADE_SETTINGS.stayJobHearings,
        replyAhead: config.get<string>('CASCADE_REPLY_AHEAD') === 'on',
        voiceAhead: config.get<string>('CASCADE_VOICE_AHEAD') === 'on',
        listeningSounds: config.get<string>('CASCADE_LISTENING_SOUNDS') === 'on',
        turnHoldMs: config.get<number>('CASCADE_TURN_HOLD_MS') ?? DEFAULT_CASCADE_SETTINGS.turnHoldMs,
        soundIsolation: config.get<SoundIsolation>('CASCADE_SOUND_ISOLATION') ?? DEFAULT_CASCADE_SETTINGS.soundIsolation,
      }),
    },
    CascadeVoiceGateway,
  ],
  exports: [CascadeVoiceGateway],
})
export class TelephonyModule {}
