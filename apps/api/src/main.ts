import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@nexus/database';
import { AppModule } from './app.module.js';
import { configureApp } from './bootstrap.js';
import { loadConfig } from './modules/platform/config.js';

loadEnv();
const config = loadConfig(); // fails fast: refuses NEXUS_DEV_NO_AUTH in production
// bodyParser is off: the ingest endpoint reads the raw (possibly gzip) body itself with hard limits.
const app = await NestFactory.create(AppModule, { bodyParser: false });
configureApp(app);
await app.listen(config.port);
console.log(`nexus api listening on :${config.port}`);
