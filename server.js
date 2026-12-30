'use strict';

require('dotenv').config();

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const VOICE_API_KEY = process.env.VOICE_API_KEY || '';
const DEFAULT_VOICE_ID = process.env.DEFAULT_VOICE_ID || '';
const SESSION_TOKEN = process.env.SESSION_TOKEN || '';
const VOICE_MODEL_ID = process.env.VOICE_MODEL_ID || 'eleven_multilingual_v2';
const VOICE_API_URL = process.env.VOICE_API_URL || 'https://api.elevenlabs.io/v1/text-to-speech';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const CHUNK_SIZE = 12 * 1024;
const MAX_TEXT = 2000;

const rooms = new Map();

function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = { controller: null, output: null, abort: null };
    rooms.set(roomId, room);
  }
  return room;
}

function cleanupRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (!room.controller && !room.output) {
    if (room.abort) room.abort.abort();
    rooms.delete(roomId);
  }
}

function send(ws, payload) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(payload));
    } catch (_) {}
  }
}

function peerStatus(room) {
  return { type: 'peer_status', controller: Boolean(room.controller), output: Boolean(room.output) };
}

function broadcastStatus(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  const status = peerStatus(room);
  send(room.controller, status);
  send(room.output, status);
}

function originAllowed(origin) {
  if (ALLOWED_ORIGINS.length === 0) return true;
  if (!origin) return false;
  return ALLOWED_ORIGINS.some((allowed) => {
    if (allowed === '*') return true;
    if (allowed === origin) return true;
    try {
      return new URL(origin).hostname === new URL(allowed).hostname;
    } catch (_) {
      return false;
    }
  });
}

/* Moteur vocal : streaming vers l'API de clonage vocal */

function makeBeepWav(seconds) {
  const rate = 16000;
  const samples = rate * seconds;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const v = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.25 * 32767;
    buf.writeInt16LE(Math.round(v), 44 + i * 2);
  }
  return buf;
}

async function* streamVoice(text, voiceId, signal) {
  if (!VOICE_API_KEY) {
    yield { mime: 'audio/wav', data: makeBeepWav(Math.min(3, Math.max(1, Math.round(text.length / 40)))) };
    return;
  }

  const url = `${VOICE_API_URL}/${encodeURIComponent(voiceId)}/stream?output_format=mp3_44100_128`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'xi-api-key': VOICE_API_KEY,
      'content-type': 'application/json',
      accept: 'audio/mpeg',
    },
    body: JSON.stringify({ text, model_id: VOICE_MODEL_ID }),
  });

  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    throw new Error(`voice_api_${res.status}: ${detail.slice(0, 200)}`);
  }

  const mime = (res.headers.get('content-type') || 'audio/mpeg').split(';')[0];
  const reader = res.body.getReader();
  let buffer = Buffer.alloc(0);

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = Buffer.concat([buffer, Buffer.from(value)]);
    while (buffer.length >= CHUNK_SIZE) {
      yield { mime, data: buffer.subarray(0, CHUNK_SIZE) };
      buffer = buffer.subarray(CHUNK_SIZE);
    }
  }
  if (buffer.length > 0) yield { mime, data: buffer };
}

/* Gestion des messages */

async function handleSpeak(ws, roomId, msg) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.controller !== ws) {
    send(ws, { type: 'error', message: 'not_controller' });
    return;
  }
  const text = String(msg.text || '').trim().slice(0, MAX_TEXT);
  if (!text) {
    send(ws, { type: 'error', message: 'empty_text' });
    return;
  }
  const voiceId = String(msg.voiceId || DEFAULT_VOICE_ID || '').trim();
  if (!voiceId) {
    send(ws, { type: 'error', message: 'missing_voice_id' });
    return;
  }
  const requestId = String(msg.requestId || `req_${Date.now()}`);

  if (room.abort) room.abort.abort();
  const abort = new AbortController();
  room.abort = abort;

  send(room.controller, { type: 'stream_start', requestId, voiceId });
  send(room.output, { type: 'stream_start', requestId, voiceId });

  let chunks = 0;
  try {
    for await (const chunk of streamVoice(text, voiceId, abort.signal)) {
      if (abort.signal.aborted) break;
      chunks += 1;
      send(room.output, {
        type: 'audio_chunk',
        requestId,
        mime: chunk.mime,
        data: chunk.data.toString('base64'),
      });
    }
    if (!abort.signal.aborted) {
      send(room.output, { type: 'stream_end', requestId, chunks });
      send(room.controller, { type: 'stream_end', requestId, chunks });
    }
  } catch (err) {
    if (abort.signal.aborted) return;
    const message = err && err.message ? err.message : 'voice_error';
    send(room.controller, { type: 'error', requestId, message });
    send(room.output, { type: 'error', requestId, message });
  } finally {
    if (room.abort === abort) room.abort = null;
  }
}

function handleStop(ws, roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.abort) {
    room.abort.abort();
    room.abort = null;
  }
  send(room.output, { type: 'stop' });
  send(room.controller, { type: 'stop' });
}

/* Serveur HTTP + WebSocket */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        rooms: rooms.size,
        voice: VOICE_API_KEY ? 'configured' : 'fallback_beep',
        uptime: Math.round(process.uptime()),
      })
    );
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const origin = req.headers.origin;

  if (!originAllowed(origin)) {
    send(ws, { type: 'error', message: 'origin_not_allowed' });
    ws.close(1008, 'origin_not_allowed');
    return;
  }

  ws.isAlive = true;
  ws.roomId = null;
  ws.role = null;
  ws.token = url.searchParams.get('token') || '';
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      send(ws, { type: 'error', message: 'bad_json' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') {
      send(ws, { type: 'error', message: 'bad_message' });
      return;
    }

    if (msg.type === 'join') {
      const roomId = String(msg.roomId || '').trim().slice(0, 64);
      const role = msg.role === 'output' ? 'output' : 'controller';
      const token = String(msg.token || ws.token || '');

      if (SESSION_TOKEN && token !== SESSION_TOKEN) {
        send(ws, { type: 'error', message: 'bad_token' });
        ws.close(1008, 'bad_token');
        return;
      }
      if (!roomId) {
        send(ws, { type: 'error', message: 'missing_room_id' });
        return;
      }

      if (ws.roomId && ws.roomId !== roomId) {
        const old = rooms.get(ws.roomId);
        if (old) {
          if (old.controller === ws) old.controller = null;
          if (old.output === ws) old.output = null;
          broadcastStatus(ws.roomId);
          cleanupRoom(ws.roomId);
        }
      }

      const room = getRoom(roomId);
      if (role === 'controller') {
        if (room.controller && room.controller !== ws) {
          send(room.controller, { type: 'error', message: 'replaced_by_new_controller' });
          room.controller.close(1000, 'replaced');
        }
        room.controller = ws;
      } else {
        if (room.output && room.output !== ws) {
          send(room.output, { type: 'error', message: 'replaced_by_new_output' });
          room.output.close(1000, 'replaced');
        }
        room.output = ws;
      }

      ws.roomId = roomId;
      ws.role = role;
      send(ws, { type: 'joined', roomId, role, peer: peerStatus(room) });
      broadcastStatus(roomId);
      return;
    }

    if (!ws.roomId) {
      send(ws, { type: 'error', message: 'not_joined' });
      return;
    }

    if (msg.type === 'speak') {
      handleSpeak(ws, ws.roomId, msg);
      return;
    }
    if (msg.type === 'stop') {
      handleStop(ws, ws.roomId);
      return;
    }
    if (msg.type === 'ping') {
      send(ws, { type: 'pong' });
      return;
    }
    send(ws, { type: 'error', message: 'unknown_type' });
  });

  ws.on('close', () => {
    const roomId = ws.roomId;
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    if (room.controller === ws) room.controller = null;
    if (room.output === ws) room.output = null;
    if (room.abort && !room.controller) {
      room.abort.abort();
      room.abort = null;
    }
    broadcastStatus(roomId);
    cleanupRoom(roomId);
  });

  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {}
  });
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`[audio-relay] ecoute sur :${PORT} (voice=${VOICE_API_KEY ? 'api' : 'fallback'})`);
});

process.on('SIGTERM', () => {
  wss.clients.forEach((ws) => ws.close(1001, 'shutdown'));
  server.close(() => process.exit(0));
});
