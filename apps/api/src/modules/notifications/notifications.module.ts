import { Module } from '@nestjs/common';
import { KEYRING } from '../platform/index.js';
import { keyringProvider, NOTIFY_OPTIONS, notifyOptionsProvider } from './config.js';
import { DeliverNotificationHandler } from './deliver.handler.js';
import { PurgeDeliveriesTask, RecoverDeliveriesTask, RotateChannelKeysHandler } from './maintenance.js';
import { IncidentDomainEventHandler, RuleNotifyHandler } from './routing.js';

/**
 * notifications module (ADR-001 section 5): channels, deliveries, signing, SSRF protection. Matrix: platform, tenancy, catalog, incidents.
 * This module is loaded by BOTH the worker (queue consumers, periodic tasks) and the API (it provides the keyring and options the API services use);
 * HTTP controllers live in NotificationsApiModule because the worker composition has no database provider for the API role and no guards.
 * Production refuses to start without a valid NEXUS_ENCRYPTION_KEYS keyring (the keyring factory throws during bootstrap).
 */
@Module({
  providers: [
    keyringProvider, notifyOptionsProvider,
    RuleNotifyHandler, IncidentDomainEventHandler, DeliverNotificationHandler, RecoverDeliveriesTask, PurgeDeliveriesTask, RotateChannelKeysHandler,
  ],
  exports: [KEYRING, NOTIFY_OPTIONS],
})
export class NotificationsModule {}
