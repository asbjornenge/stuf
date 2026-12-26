import { WebSocketServer } from 'ws';
import { hashToken, findDevice } from './db.js';

const MAX_SOCKETS_PER_DEVICE = 20;

const clients = new Map(); // deviceId -> { spaceId, sockets: Set<ws> }

export function setupWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/api/ws' });

  wss.on('connection', async (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token');

    if (!token) {
      ws.close(4001, 'Missing token');
      return;
    }

    const tokenHash = hashToken(token);
    let device;
    try {
      device = await findDevice(tokenHash);
    } catch (err) {
      console.warn('WS auth failed:', err.message);
      ws.close(1011, 'Server error'); // clients try again
      return;
    }
    if (!device) {
      console.warn('WS auth failed: unknown device token');
      ws.close(4003, 'Unauthorized');
      return;
    }
    // One device can have several live connections: agent sessions sharing a
    // configuration, or browser tabs. Closing the others would make them
    // reconnect and close each other in turn, forever. Connections that are
    // really dead are removed by the ping below; the cap is a safety net.
    const existing = clients.get(device.id);
    if (existing && existing.sockets.size >= MAX_SOCKETS_PER_DEVICE) {
      const [oldest] = existing.sockets;
      existing.sockets.delete(oldest);
      oldest.close(4000, 'Too many connections from this device');
    }

    console.log(`WS connected: device ${device.id} space ${device.space_id}`);

    // Track this connection
    if (!clients.has(device.id)) {
      clients.set(device.id, { spaceId: device.space_id, sockets: new Set() });
    }
    clients.get(device.id).sockets.add(ws);

    ws.on('close', () => {
      console.log(`WS disconnected: device ${device.id}`);
      const entry = clients.get(device.id);
      if (entry) {
        entry.sockets.delete(ws);
        if (entry.sockets.size === 0) {
          clients.delete(device.id);
        }
      }
    });

    // Keep alive
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
  });

  // Ping interval to detect dead connections
  const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) {
        ws.terminate();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 15000);

  wss.on('close', () => clearInterval(interval));
}

// Notify the other devices in the space. The sending device is told too when it
// has several connections, since only one of them made the change; for that one
// the extra pull finds nothing new.
export function notifyClients(senderDeviceId, spaceId, lastSeq, count) {
  const message = JSON.stringify({ type: 'new_changes', lastSeq, count });

  for (const [deviceId, entry] of clients) {
    if (deviceId === senderDeviceId && entry.sockets.size < 2) continue;
    if (entry.spaceId !== spaceId) continue;
    for (const ws of entry.sockets) {
      if (ws.readyState === 1) { // OPEN
        ws.send(message);
      }
    }
  }
}
