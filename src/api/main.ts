import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { resolve } from 'node:path';
import { AppModule } from './app.module';
import { config } from './config';

const WEB_DIR = resolve(__dirname, '../web');

export async function createApp(opts: { logger?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: opts.logger === false ? false : ['log', 'warn', 'error'],
  });
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // The widget calls from host sites. Origins are checked when a session is
  // created; later calls carry a bearer token, so CORS is open here.
  app.enableCors({ origin: true, credentials: false });
  app.useStaticAssets(WEB_DIR, { prefix: '/static', maxAge: config.isProd ? '1h' : 0 });
  const http = app.getHttpAdapter().getInstance();
  http.get('/', (_req: unknown, res: any) => res.redirect('/inbox'));
  http.get('/inbox', (_req: unknown, res: any) => res.sendFile(resolve(WEB_DIR, 'inbox.html')));
  // The RD platform dashboard (for platform admins, not client teams).
  http.get('/admin', (_req: unknown, res: any) => res.sendFile(resolve(WEB_DIR, 'admin.html')));
  app.enableShutdownHooks();
  return app;
}

if (require.main === module) {
  createApp()
    .then(async (app) => {
      await app.listen(config.port);
      console.log(`API listening on ${config.publicUrl}  (agent inbox: ${config.publicUrl}/inbox)`);
      if (!config.isProd) console.log('Development mode: using default secrets. Set NODE_ENV=production to require real ones.');
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
