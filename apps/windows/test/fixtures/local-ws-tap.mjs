// Imported only by model-ui-e2e-hook.mjs inside the disposable copied Electron bundle. Since 0.10.189 the
// renderer reaches the local Host through main-process IPC (local-ws-bridge.ts) instead of a WebSocket, so
// CDP's Network.webSocketFrame* events no longer carry that RPC. This passively copies each text frame to a
// raw JSONL file in the fixture's temporary root; the harness sanitizes it and never uploads the file.
import { appendFileSync } from 'node:fs';

export const LOCAL_WS_SEND = 'linkshell:local-ws-send';
export const LOCAL_WS_EVENT = 'linkshell:local-ws-event';

export function installLocalWsTap({ app, ipcMain, path }) {
  if (typeof path !== 'string' || !path) throw new Error('The local-ws tap needs a fixture file path.');
  const write = (direction, id, data) => {
    if (typeof id !== 'string' || typeof data !== 'string') return;
    appendFileSync(path, JSON.stringify({ direction, id, data }) + '\n', { mode: 0o600 });
  };
  // An extra listener: main.ts's own handler still receives and validates every frame unchanged.
  ipcMain.on(LOCAL_WS_SEND, (_event, id, data) => write('sent', id, data));
  app.on('web-contents-created', (_event, web) => {
    const send = web.send;
    web.send = function (channel, ...args) {
      if (channel === LOCAL_WS_EVENT && args[0]?.type === 'message') write('received', args[0].id, args[0].data);
      return send.call(this, channel, ...args);
    };
  });
}
