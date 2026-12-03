import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { type AppConfig, CONFIG } from './config.js';

const app = await NestFactory.create(AppModule);
app.enableShutdownHooks();
await app.listen(app.get<AppConfig>(CONFIG).port);
