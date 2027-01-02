import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installLocalWsTap, LOCAL_WS_EVENT, LOCAL_WS_SEND } from './fixtures/local-ws-tap.mjs';

// The tap the model UI E2E copies into its disposable bundle (model-ui-e2e-hook.mjs): since 0.10.189 the
// renderer's local Host RPC goes over IPC, so the harness reads these frames instead of CDP WebSocket events.
function fakeElectron() {
  const app = new EventEmitter(), ipcMain = new EventEmitter(), delivered = [];
  const web = { send(channel, ...args) { delivered.push({ self: this, channel, args }); } };
  return { app, ipcMain, web, delivered };
}

test('importing the tap records nothing until the hook installs it', () => {
  const { app, ipcMain, web, delivered } = fakeElectron();
  app.emit('web-contents-created', {}, web);
  ipcMain.emit(LOCAL_WS_SEND, {}, 'local-ws-1-a', '{"id":1,"method":"agents.models"}');
  web.send(LOCAL_WS_EVENT, { id: 'local-ws-1-a', type: 'message', data: '{"id":1,"result":{}}' });
  assert.equal(ipcMain.listenerCount(LOCAL_WS_SEND), 0);
  assert.equal(app.listenerCount('web-contents-created'), 0);
  assert.equal(delivered.length, 1);
  assert.throws(() => installLocalWsTap({ app, ipcMain }), /fixture file path/);
});

test('an installed tap appends sent and received text frames, passes every send through, and keeps the file private', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'local-ws-tap-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'local-ws-tap.jsonl');
  const { app, ipcMain, web, delivered } = fakeElectron();
  installLocalWsTap({ app, ipcMain, path });
  app.emit('web-contents-created', {}, web);

  ipcMain.emit(LOCAL_WS_SEND, {}, 'local-ws-1-a', '{"id":1,"method":"agents.models"}');
  ipcMain.emit(LOCAL_WS_SEND, {}, 'local-ws-1-a', { not: 'text' });
  const open = { id: 'local-ws-1-a', type: 'open' };
  const message = { id: 'local-ws-1-a', type: 'message', data: '{"id":1,"result":{"models":[]}}' };
  web.send(LOCAL_WS_EVENT, open);
  web.send(LOCAL_WS_EVENT, message);
  web.send('linkshell:event', 'other', { data: 'ignored' });

  assert.deepEqual(delivered.map(({ self, channel, args }) => ({ self: self === web, channel, args })), [
    { self: true, channel: LOCAL_WS_EVENT, args: [open] },
    { self: true, channel: LOCAL_WS_EVENT, args: [message] },
    { self: true, channel: 'linkshell:event', args: ['other', { data: 'ignored' }] },
  ]);
  const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines, [
    { direction: 'sent', id: 'local-ws-1-a', data: '{"id":1,"method":"agents.models"}' },
    { direction: 'received', id: 'local-ws-1-a', data: '{"id":1,"result":{"models":[]}}' },
  ]);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});
