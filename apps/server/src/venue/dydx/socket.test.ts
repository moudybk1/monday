// The indexer socket against a local server: what it sends may cost the frame or the connection, never the process.

import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { openLink } from './socket';

it('drops frames that are not objects and goes on with the next', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  server.on('connection', (ws) => ['null', '5', '"x"', 'not json', '{"message_id":0,"type":"connected"}'].forEach((f) => ws.send(f)));
  const thrown: unknown[] = [];
  const caught = (e: unknown) => void thrown.push(e);
  // What escapes a socket listener is an uncaught exception, which index.ts answers by stopping the server.
  const before = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException').on('uncaughtException', caught);
  const frames: unknown[] = [];
  const link = openLink(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, { open() {}, frame: (m) => frames.push(m), closed: () => false });
  await vi.waitFor(() => expect(frames).toEqual([{ message_id: 0, type: 'connected' }]));
  expect(thrown).toEqual([]);
  link.stop();
  server.close();
  process.off('uncaughtException', caught);
  for (const l of before) process.on('uncaughtException', l);
});
