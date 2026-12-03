import { Module, ValidationPipe } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { ApiKeyGuard } from './auth/api-key.guard.js';
import { CONFIG, loadConfig } from './config.js';
import { Database } from './db/database.js';
import { DeliveriesController } from './deliveries/deliveries.controller.js';
import { DeliveriesService } from './deliveries/deliveries.service.js';
import { DeliveryWorker } from './deliveries/delivery-worker.js';
import { EndpointsController } from './endpoints/endpoints.controller.js';
import { EndpointsService } from './endpoints/endpoints.service.js';
import { EventsController } from './events/events.controller.js';
import { EventsService } from './events/events.service.js';
import { HealthController } from './health.controller.js';

@Module({
  controllers: [
    EndpointsController,
    EventsController,
    DeliveriesController,
    HealthController,
  ],
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    {
      provide: APP_PIPE,
      useValue: new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    },
    Database,
    ApiKeyGuard,
    EndpointsService,
    EventsService,
    DeliveriesService,
    DeliveryWorker,
  ],
})
export class AppModule {}
