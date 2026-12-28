import { EventEmitter } from 'node:events';
import type { WsEvent } from './types.js';

export class EventBus extends EventEmitter {
  publish(event: WsEvent): void {
    this.emit('event', event);
  }

  subscribe(handler: (event: WsEvent) => void): () => void {
    this.on('event', handler);
    return () => {
      this.off('event', handler);
    };
  }
}
