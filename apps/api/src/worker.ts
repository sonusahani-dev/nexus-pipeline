import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@nexus/database';
import { WorkerModule } from './worker.module.js';
import { WorkerService } from './worker.service.js';

loadEnv();
// Standalone application context: no HTTP listener. SIGTERM/SIGINT stop fetching and drain in-flight jobs (shutdown hooks).
const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['log', 'warn', 'error'] });
app.enableShutdownHooks();
await app.get(WorkerService).start();
console.log('nexus worker started');
