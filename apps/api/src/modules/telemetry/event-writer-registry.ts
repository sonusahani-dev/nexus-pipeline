import { Injectable } from '@nestjs/common';
import type { EventType } from '@nexus/shared';
import type { EventWriter } from '../platform/index.js';

/**
 * Which event types have a writer (task 3.2). Owned by telemetry because telemetry is the module that may import the owners of every
 * event type (module matrix). A type is ACCEPTED at ingestion only while it is registered here, and dispatched to its writer by the worker.
 * Registering twice is a wiring bug and throws (it would silently replace an owner's writer).
 */
@Injectable()
export class EventWriterRegistry {
  private readonly writers = new Map<EventType, EventWriter>();

  register(writer: EventWriter): void {
    const existing = this.writers.get(writer.kind);
    if (existing && existing !== writer) throw new Error(`an event writer for '${writer.kind}' is already registered`);
    this.writers.set(writer.kind, writer);
  }

  unregister(kind: EventType): void { this.writers.delete(kind); }
  get(kind: EventType): EventWriter | undefined { return this.writers.get(kind); }
  has(kind: EventType): boolean { return this.writers.has(kind); }
  enabledKinds(): EventType[] { return [...this.writers.keys()]; }
}
