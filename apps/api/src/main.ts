import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';

import { AppModule } from './app.module';
import { listGreetings } from './integrations/realtime/greeting-bank';
import { CascadeVoiceGateway } from './integrations/telephony/twilio/cascade-voice.gateway';
import { BusinessConfigService } from './modules/businesses/business-config.service';

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

  // The WebSocket gateway attaches to the running HTTP server, and only for the
  // cascade pipeline — a gather-only deployment opens no socket.
  if (process.env.VOICE_PIPELINE === 'cascade') {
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
