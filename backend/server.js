'use strict';
// Murshid Remote — backend v1.1 (Stage 1 + v1.3 control commands)
// Node.js, zero dependencies (built-in http only).
// In-memory queue + results + last-5-screenshots store.
// Auth: header X-Murshid-Token must match env REMOTE_TOKEN on all /api/*.
// GET /health needs no auth.
const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const TOKEN = process.env.REMOTE_TOKEN || '';

const COMMAND_TYPES = new Set([
  'STATUS',
  'DOWNLOAD_APK',
  'INSTALL_APK',
  'LAUNCH_APP',
  'SCREENSHOT',
  // v1.3 remote control (agent ControlService, Accessibility)
  'TAP',
  'TYPE',
  'BACK',
  'HOME',
  'SWIPE',
]);

// In-memory stores
const commands = []; // {id, type, args, status, created_at, result, device_id?}
const screenshots = new Map(); // device_id -> [shot, ...] newest last, max 5
const devices = new Map(); // device_id -> last_seen ISO timestamp (updated on every poll)

function newId(prefix) {
  return prefix + crypto.randomBytes(8).toString('hex');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) {
        // 20 MB cap (screenshots are base64 PNGs)
        req.destroy();
        reject(new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    sendJson(res, 413, { error: 'body too large' });
    return null;
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    sendJson(res, 400, { error: 'invalid JSON' });
    return null;
  }
}

function authorized(req) {
  if (!TOKEN) return false;
  const h = req.headers['x-murshid-token'];
  return typeof h === 'string' && h.length > 0 && h === TOKEN;
}

function publicCommand(c) {
  const out = {
    id: c.id,
    type: c.type,
    args: c.args,
    status: c.status,
    created_at: c.created_at,
  };
  if (c.result !== undefined) out.result = c.result;
  if (c.device_id !== undefined) out.device_id = c.device_id;
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;

    // Health — no auth
    if (req.method === 'GET' && path === '/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // Everything under /api/* requires the token
    if (path.startsWith('/api/')) {
      if (!authorized(req)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
    } else {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    // POST /api/commands — queue a command (operator)
    if (req.method === 'POST' && path === '/api/commands') {
      const body = await readJson(req, res);
      if (body === null) return;
      if (!body || typeof body.type !== 'string' || !COMMAND_TYPES.has(body.type)) {
        sendJson(res, 400, { error: 'invalid or missing command type' });
        return;
      }
      const args = body.args && typeof body.args === 'object' ? body.args : {};
      // Optional targeting: a command with device_id is only dispatched to
      // that device. Untargeted commands (the v1 default) go to any device,
      // so existing behaviour is unchanged.
      const target = typeof body.device_id === 'string' && body.device_id
        ? body.device_id : undefined;
      const cmd = {
        id: newId('cmd_'),
        type: body.type,
        args,
        status: 'queued',
        created_at: new Date().toISOString(),
        result: undefined,
        device_id: target,
      };
      commands.push(cmd);
      sendJson(res, 200, { id: cmd.id, type: cmd.type, status: 'queued' });
      return;
    }

    // GET /api/commands/next?device_id=<id> — agent poll (FIFO, marks dispatched)
    if (req.method === 'GET' && path === '/api/commands/next') {
      // Record last_seen for the polling device on every poll.
      const pollDevice = url.searchParams.get('device_id') || '';
      if (pollDevice) devices.set(pollDevice, new Date().toISOString());
      // Only dispatch commands this device can take: untargeted ones, or
      // ones targeted at this device. (Untargeted = all v1 commands.)
      const cmd = commands.find((c) => c.status === 'queued' &&
        (c.device_id === undefined || c.device_id === pollDevice));
      if (!cmd) {
        sendJson(res, 200, { command: null });
        return;
      }
      cmd.status = 'dispatched';
      sendJson(res, 200, {
        command: {
          id: cmd.id,
          type: cmd.type,
          args: cmd.args,
          created_at: cmd.created_at,
        },
      });
      return;
    }

    // GET /api/devices — operator health view: last_seen per device plus
    // how many queued commands that device could pick up.
    if (req.method === 'GET' && path === '/api/devices') {
      const list = [];
      for (const [deviceId, lastSeen] of devices) {
        const queued = commands.filter((c) => c.status === 'queued' &&
          (c.device_id === undefined || c.device_id === deviceId)).length;
        list.push({ device_id: deviceId, last_seen: lastSeen, queued });
      }
      sendJson(res, 200, { devices: list });
      return;
    }

    // GET /api/commands — operator view of recent commands
    if (req.method === 'GET' && path === '/api/commands') {
      const recent = commands.slice(-100).reverse().map(publicCommand);
      sendJson(res, 200, { commands: recent });
      return;
    }

    // POST /api/commands/:id/result — agent reports completion
    const resultMatch = path.match(/^\/api\/commands\/([^/]+)\/result$/);
    if (req.method === 'POST' && resultMatch) {
      const body = await readJson(req, res);
      if (body === null) return;
      const cmd = commands.find((c) => c.id === resultMatch[1]);
      if (!cmd) {
        sendJson(res, 404, { error: 'command not found' });
        return;
      }
      if (!body || (body.status !== 'ok' && body.status !== 'error')) {
        sendJson(res, 400, { error: 'result status must be ok or error' });
        return;
      }
      cmd.status = 'done';
      cmd.result = {
        status: body.status,
        detail: typeof body.detail === 'string' ? body.detail : '',
        data: body.data && typeof body.data === 'object' ? body.data : {},
      };
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /api/screenshots — agent uploads a screenshot (keep last 5/device)
    if (req.method === 'POST' && path === '/api/screenshots') {
      const body = await readJson(req, res);
      if (body === null) return;
      if (!body || typeof body.device_id !== 'string' || !body.device_id ||
          typeof body.png_base64 !== 'string' || !body.png_base64) {
        sendJson(res, 400, { error: 'device_id and png_base64 required' });
        return;
      }
      const shot = {
        id: newId('shot_'),
        device_id: body.device_id,
        created_at: new Date().toISOString(),
        png_base64: body.png_base64,
        width: typeof body.width === 'number' ? body.width : null,
        height: typeof body.height === 'number' ? body.height : null,
      };
      const list = screenshots.get(body.device_id) || [];
      list.push(shot);
      while (list.length > 5) list.shift();
      screenshots.set(body.device_id, list);
      sendJson(res, 200, { ok: true, id: shot.id });
      return;
    }

    // GET /api/screenshots/latest?device_id=<id>
    if (req.method === 'GET' && path === '/api/screenshots/latest') {
      const deviceId = url.searchParams.get('device_id') || '';
      const list = screenshots.get(deviceId) || [];
      const shot = list.length ? list[list.length - 1] : null;
      sendJson(res, 200, { shot });
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }
});

server.listen(PORT, () => {
  console.log(`murshid-remote backend listening on port ${PORT}`);
});
