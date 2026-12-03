import 'reflect-metadata';
import { Logger, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';

import { AppModule } from './app.module';
import { MediaStreamGateway } from './integrations/telephony/twilio/media-stream.gateway';
import { RealtimeFillerBank } from './integrations/realtime/filler-bank';
import { GreetingBank, listGreetings } from './integrations/realtime/greeting-bank';
import { RealtimeVoiceGateway } from './integrations/telephony/twilio/realtime-voice.gateway';
import { CascadeVoiceGateway } from './integrations/telephony/twilio/cascade-voice.gateway';
import { BusinessConfigService } from './modules/businesses/business-config.service';

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The filler lines, then every business's greeting, recorded in the call
 * voice so they are ready before the first call if possible. One after the
 * other, so the two recording sessions never compete for the realtime API.
 * Never in the way of start-up: if either fails, calls run as they did
 * without it (no fillers; the model speaks the greeting).
 */
/** How long to leave it before recording the filler lines again, and how many times. */
const FILLER_RETRY_MS = 5 * 60_000;
const FILLER_RETRIES = 6;

async function warmUpRealtimeLines(app: INestApplication, logger: Logger, attempt = 0): Promise<void> {
  const fillers = app.get(RealtimeFillerBank);
  try {
    await fillers.warmUp();
  } catch (error) {
    logger.warn(`Filler warm-up failed: ${reasonOf(error)}`);
  }
  // None recorded: OpenAI was unreachable or the account out of credits at
  // start-up. That once left a whole session of calls without a sound of
  // listening, so it is tried again later. Lines already recorded are skipped.
  if (fillers.size === 0 && attempt < FILLER_RETRIES) {
    logger.warn(`No filler lines recorded; trying again in ${FILLER_RETRY_MS / 60_000} minutes`);
    setTimeout(() => void warmUpRealtimeLines(app, logger, attempt + 1), FILLER_RETRY_MS).unref();
    if (attempt > 0) return;
  }
  try {
    const greetings = await listGreetings(app.get(BusinessConfigService));
    await app.get(GreetingBank).warmUp(greetings);
  } catch (error) {
    logger.warn(`Greeting warm-up failed: ${reasonOf(error)}. The model will speak the greetings.`);
  }
}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    // Twilio signs the raw body; Express must not have consumed it first.
    rawBody: true,
  });

  const logger = new Logger('Bootstrap');

  app.use(helmet());
  app.enableCors({
    origin: process.env.DASHBOARD_ORIGIN?.split(',') ?? true,
    credentials: true,
  });
  app.setGlobalPrefix('api', { exclude: ['health'] });

  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('AI Towing Receptionist')
      .setDescription(
        'Answers missed towing calls, collects a structured lead, and notifies ' +
          'the towing company on WhatsApp. Every endpoint is scoped to the ' +
          'business in the access token.',
      )
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();

    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, config));
    logger.log('API documentation available at /api/docs');
  }

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');

  // WebSocket gateways attach to the running HTTP server, and only for the
  // selected pipeline — a gather-only deployment opens no socket.
  if (process.env.VOICE_PIPELINE === 'stream') {
    app.get(MediaStreamGateway).attach(app.getHttpServer());
  } else if (process.env.VOICE_PIPELINE === 'chatgpt') {
    app.get(RealtimeVoiceGateway).attach(app.getHttpServer());
    void warmUpRealtimeLines(app, logger);
  } else if (process.env.VOICE_PIPELINE === 'cascade') {
    // Records its fixed lines in the new voice itself, once, as it attaches; then every business's greeting.
    const cascade = app.get(CascadeVoiceGateway);
    cascade.attach(app.getHttpServer());
    void listGreetings(app.get(BusinessConfigService))
      .then((greetings) => cascade.makeLines(greetings))
      .catch((error: unknown) => logger.warn(`Greeting recording failed: ${reasonOf(error)}. The voice will say the greetings live.`));
  }
  logger.log(`Listening on port ${port}`);

  // Once calls are being taken, a promise nobody caught must not end the
  // process: every live call would go with it. Logged, so the gap gets fixed.
  // Registered only now, so a failure during start-up still fails the start.
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
  });
}

bootstrap().catch((error: unknown) => {
  new Logger('Bootstrap').error(`Failed to start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
