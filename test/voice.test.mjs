import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelConnector, MAX_VOICE_BYTES, PythonTransport, TelegramTransport } from '../dist/index.js';

const ogg = Buffer.from('OggS fake opus');

test('Telegram passes a voice note as audio and sends a reply as a voice note', async () => {
  const handlers = {}; let end; const sent = []; const urls = [];
  const bot = {
    on: (event, handler) => { handlers[[].concat(event).join(',')] = handler; }, catch: () => {}, init: async () => {},
    api: {
      getWebhookInfo: async () => ({ url: '' }),
      sendVoice: async (chat, file, options) => { sent.push({ chat, file, options }); return { message_id: 9, chat: { id: chat } }; },
    },
    start: ({ onStart }) => { onStart(); return new Promise(resolve => { end = resolve; }); },
    isRunning: () => true, stop: async () => { end(); },
  };
  const transport = new TelegramTransport('secret-token', () => bot, { download: async (url, limit) => { urls.push(url); assert.equal(limit, MAX_VOICE_BYTES); return ogg; } });
  const events = [];
  await transport.start(async message => events.push(message), () => {});
  const voice = handlers['message:voice,message:audio'];
  const ctx = file => ({ from: { id: 7, first_name: 'User' }, chat: { id: 10 }, message: { message_id: 3, date: 1000, voice: file },
    api: { getFile: async id => ({ file_id: id, file_path: 'voice/file_1.oga' }) } });
  await voice(ctx({ file_id: 'abc', duration: 4, mime_type: 'audio/ogg', file_size: 2000 }));
  assert.equal(events.length, 1);
  assert.equal(events[0].text, ''); assert.equal(events[0].audio.type, 'audio/ogg'); assert.equal(events[0].audio.seconds, 4);
  assert.ok(events[0].audio.data.equals(ogg));
  assert.equal(urls[0], 'https://api.telegram.org/file/botsecret-token/voice/file_1.oga');
  // Too large: never downloaded.
  await voice(ctx({ file_id: 'big', duration: 400, file_size: MAX_VOICE_BYTES + 1 }));
  assert.equal(events.length, 1); assert.equal(urls.length, 1);
  assert.equal(transport.canSendVoice(), true);
  const delivery = await transport.sendVoice('10', { data: ogg, type: 'audio/ogg', seconds: 3.6 });
  assert.equal(delivery.id, '9'); assert.equal(sent[0].options.duration, 4); assert.equal(sent[0].file.filename, 'reply.ogg');
  await assert.rejects(transport.sendVoice('10', { data: ogg, type: 'audio/wav' }), /OGG\/Opus, MP3 or M4A/);
  await transport.stop();
});

test('the connector sends voice only when connected, in a voice format and within the size limit', async () => {
  const sent = [];
  const transport = {
    async start(_receive, state) { state('connected'); }, async stop() {}, async send() { return { id: 'x', conversationId: 'c' }; },
    canSendVoice: () => true, async sendVoice(conversationId, voice) { sent.push(voice); return { id: 'v', conversationId }; },
  };
  const connector = new ChannelConnector('telegram', transport, { receive: async () => {} });
  assert.equal(connector.canSendVoice(), false);
  await connector.connect();
  assert.equal(connector.canSendVoice(), true);
  assert.equal((await connector.sendVoice('c', { data: ogg, type: 'audio/ogg' })).id, 'v');
  await assert.rejects(connector.sendVoice('c', { data: ogg, type: 'audio/wav' }), /OGG\/Opus, MP3 or M4A/);
  await assert.rejects(connector.sendVoice('c', { data: Buffer.alloc(MAX_VOICE_BYTES + 1), type: 'audio/ogg' }), /at most 6 MB/);
  const textOnly = new ChannelConnector('discord', { async start(_r, state) { state('connected'); }, async stop() {}, async send() { return { id: 'x', conversationId: 'c' }; } }, { receive: async () => {} });
  await textOnly.connect();
  assert.equal(textOnly.canSendVoice(), false);
  await assert.rejects(textOnly.sendVoice('c', { data: ogg, type: 'audio/ogg' }), /cannot send voice/);
  assert.equal(sent.length, 1);
});

test('the Python worker hands over a cached voice note and sends a voice file that is removed after', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-connect-voice-'));
  try {
    await mkdir(join(dir, 'state', 'cache', 'audio'), { recursive: true });
    const note = join(dir, 'state', 'cache', 'audio', 'note.ogg'); await writeFile(note, ogg);
    const secret = join(dir, 'secret.ogg'); await writeFile(secret, ogg);
    // A stand-in worker: answers start with voice support, emits one voice message, acknowledges send_voice.
    const fake = join(dir, 'fake-python');
    await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs'); const rl = require('node:readline').createInterface({ input: process.stdin });
const out = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.on('line', line => { const r = JSON.parse(line);
  if (r.method === 'start') { out({ id: r.id, result: { connected: true, voice: true } }); out({ event: 'state', state: 'connected' });
    out({ event: 'message', callbackId: '0', message: { channel: 'whatsapp', id: 'm0', conversationId: 'c1', senderId: 's1', senderName: 'S', text: 'outside', timestamp: 't', audioPath: ${JSON.stringify(secret)}, audioType: 'audio/ogg' } });
    out({ event: 'message', callbackId: '1', message: { channel: 'whatsapp', id: 'm1', conversationId: 'c1', senderId: 's1', senderName: 'S', text: '', timestamp: 't', audioPath: ${JSON.stringify(note)}, audioType: 'audio/ogg' } }); }
  else if (r.method === 'send_voice') { const ok = fs.readFileSync(r.path).toString() === 'OggS fake opus'; out(ok ? { id: r.id, result: { id: 'v1', conversationId: r.conversationId, acknowledgement: 'adapter' } } : { id: r.id, error: { code: 'bad' } }); }
  else if (r.method === 'stop') { out({ id: r.id, result: { stopped: true } }); process.exit(0); }
});
`);
    await chmod(fake, 0o700);
    let got; const arrived = new Promise(resolve => { got = resolve; }); const all = [];
    const transport = new PythonTransport('whatsapp', { pythonExecutable: fake, stateDirectory: join(dir, 'state'), timeoutMs: 5000 });
    await transport.start(async message => { all.push(message); if (message.id === 'm1') got(message); }, () => {});
    const message = await arrived;
    assert.equal(all.find(m => m.id === 'm0').audio, undefined, 'a file outside the channel state folder is never read');
    assert.ok(message.audio.data.equals(ogg)); assert.equal(message.audio.type, 'audio/ogg');
    assert.equal('audioPath' in message, false);
    assert.equal(transport.canSendVoice(), true);
    assert.equal((await transport.sendVoice('c1', { data: ogg, type: 'audio/ogg' })).id, 'v1');
    assert.deepEqual(await readdir(join(dir, 'state', 'outgoing-voice')), []);
    await transport.stop();
    assert.equal(transport.canSendVoice(), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the Python worker finds the voice file of a voice message and only trusts a native voice send', { skip: spawnSync('python3', ['--version']).status !== 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-connect-voice-py-'));
  try {
    const note = join(dir, 'n.ogg'); await writeFile(note, ogg);
    const link = join(dir, 'link.ogg'); await symlink(note, link);
    const worker = fileURLToPath(new URL('../runtime/python/worker.py', import.meta.url));
    const script = `
import importlib.util, sys, types
spec = importlib.util.spec_from_file_location('worker', ${JSON.stringify(worker)}); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
class K: value = 'voice'
class T: value = 'text'
ev = types.SimpleNamespace(message_type=K(), media_urls=['relative.ogg', ${JSON.stringify(note)}], media_types=['audio/ogg', 'audio/mpeg'])
import os
real = os.path.realpath(${JSON.stringify(note)})
assert w.voice_attachment(ev, [${JSON.stringify(dir)}]) == (real, 'audio/mpeg'), w.voice_attachment(ev, [${JSON.stringify(dir)}])
assert w.voice_attachment(ev, ['/nonexistent-cache']) == (None, None), 'outside the audio cache'
assert w.voice_attachment(types.SimpleNamespace(message_type=K(), media_urls=[${JSON.stringify(link)}]), [${JSON.stringify(dir)}]) == (None, None), 'a link is never followed'
assert w.voice_attachment(types.SimpleNamespace(message_type=T(), media_urls=[${JSON.stringify(note)}]), [${JSON.stringify(dir)}]) == (None, None)
sys.stderr.write('ok')
`;
    const run = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr); assert.match(run.stderr, /ok$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
