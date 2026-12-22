import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './app.ts';
import { createRemote } from './remote.ts';
import { createStore } from './store.ts';

const env = (name: string) => {
  const v = process.env[name];
  if (!v) { console.error('Missing environment variable: ' + name); process.exit(1); }
  return v;
};
const root = path.join(import.meta.dirname, '..');
const data = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const masterKey = env('MASTER_KEY');
const store = createStore(path.join(data, 'agent-config.db'), masterKey);
const app = createApp({
  store, remote: createRemote(path.join(data, 'known_hosts')), password: env('ADMIN_PASSWORD'),
  secret: masterKey, secureCookie: process.env.COOKIE_SECURE === 'true',
});
const dist = path.join(root, 'dist');
app.use(express.static(dist));
app.get('/{*any}', (_req, res) => { res.sendFile(path.join(dist, 'index.html')); });

const socket = process.env.SOCKET_PATH;
if (socket) {
  // Production: no TCP port at all. The host directory holding the socket is root-only.
  fs.rmSync(socket, { force: true });
  app.listen(socket, () => {
    // The group bits are the ACL mask: without them the tunnel account's ACL entry has no effect.
    fs.chmodSync(socket, 0o660);
    console.log('agent-config listening on ' + socket);
  });
} else {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3121);
  app.listen(port, host, () => console.log('agent-config listening on http://' + host + ':' + port));
}
