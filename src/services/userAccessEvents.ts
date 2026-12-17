import { EventEmitter } from 'node:events';

export const userAccessEvents = new EventEmitter<{
  stdioRevoked: [username: string];
  sessionRevoked: [username: string];
}>();
