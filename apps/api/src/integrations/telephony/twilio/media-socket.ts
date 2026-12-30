import type { WebSocket } from 'ws';

/** The subset of `ws` the call gateway uses, so tests can drive it with a fake socket. */
export type MediaSocket = Pick<WebSocket, 'send' | 'close' | 'on' | 'readyState' | 'OPEN'>;
