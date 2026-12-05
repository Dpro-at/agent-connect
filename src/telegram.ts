import { Bot, InputFile } from 'grammy';
import type { ChannelTransport, ChannelState, IncomingMessage, Delivery, OutgoingVoice } from './index.js';
import { MAX_VOICE_BYTES } from './index.js';

export interface TelegramOptions {
  /** Downloads a Telegram file; tests replace it. Never logs the URL (it contains the bot token). */
  download?: (url: string, limit: number) => Promise<Buffer>;
}
async function download(url: string, limit: number): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body) throw new Error('Telegram file download failed');
  if (Number(response.headers.get('content-length') || 0) > limit) throw new Error('Voice note is too large');
  const parts: Buffer[] = []; let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error('Voice note is too large');
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}
const VOICE_NAME: Record<string, string> = { 'audio/ogg': 'reply.ogg', 'audio/mpeg': 'reply.mp3', 'audio/mp4': 'reply.m4a' };

export class TelegramTransport implements ChannelTransport {
  private bot?: Bot;
  private running?: Promise<void>;
  constructor(private token: string, private createBot: (token: string) => Bot = token => new Bot(token, { client: { timeoutSeconds: 15 } }), private options: TelegramOptions = {}) {}
  async start(receive: (message: IncomingMessage) => Promise<void>, state: (value: ChannelState) => void): Promise<void> {
    const bot = this.createBot(this.token);
    this.bot = bot;
    bot.on('message:text', async ctx => {
      if (ctx.from.is_bot) return;
      await receive({ channel: 'telegram', id: String(ctx.message.message_id),
        conversationId: String(ctx.chat.id), senderId: String(ctx.from.id),
        senderName: ctx.from.username || ctx.from.first_name, text: ctx.message.text,
        timestamp: new Date(ctx.message.date * 1000).toISOString() });
    });
    // A voice note (or an audio file) arrives as its audio; the host writes it out.
    bot.on(['message:voice', 'message:audio'], async ctx => {
      if (ctx.from.is_bot) return;
      const file = ctx.message.voice ?? ctx.message.audio;
      if (!file || (file.file_size ?? 0) > MAX_VOICE_BYTES) return;
      const info = await ctx.api.getFile(file.file_id);
      if (!info.file_path) return;
      const data = await (this.options.download ?? download)(`https://api.telegram.org/file/bot${this.token}/${info.file_path}`, MAX_VOICE_BYTES);
      await receive({ channel: 'telegram', id: String(ctx.message.message_id),
        conversationId: String(ctx.chat.id), senderId: String(ctx.from.id),
        senderName: ctx.from.username || ctx.from.first_name, text: ctx.message.caption || '',
        timestamp: new Date(ctx.message.date * 1000).toISOString(),
        audio: { data, type: file.mime_type || 'audio/ogg', seconds: file.duration } });
    });
    bot.catch(() => { state('error'); });
    await bot.init();
    if (this.bot !== bot) return;
    const webhook = await bot.api.getWebhookInfo();
    if (this.bot !== bot) return;
    if (webhook.url) throw new Error('Remove the existing Telegram webhook before enabling polling');
    // Keep the polling promise so shutdown waits for its completion.
    let ready!: () => void;
    let fail!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
    this.running = bot.start({ onStart: () => { state('connected'); ready(); } });
    void this.running.catch(error => { state('error'); fail(error); });
    await started;
  }
  async stop(): Promise<void> {
    const bot = this.bot;
    this.bot = undefined;
    if (bot?.isRunning()) await bot.stop();
    await this.running?.catch(() => {});
    this.running = undefined;
  }
  async send(conversationId: string, text: string): Promise<Delivery> {
    if (!this.bot) throw new Error('Telegram is not started');
    const result = await this.bot.api.sendMessage(conversationId, text);
    return { id: String(result.message_id), conversationId: String(result.chat.id) };
  }
  canSendVoice(): boolean { return Boolean(this.bot); }
  async sendVoice(conversationId: string, voice: OutgoingVoice): Promise<Delivery> {
    if (!this.bot) throw new Error('Telegram is not started');
    const name = VOICE_NAME[voice.type];
    if (!name) throw new Error('Telegram voice notes must be OGG/Opus, MP3 or M4A');
    const result = await this.bot.api.sendVoice(conversationId, new InputFile(voice.data, name),
      voice.seconds ? { duration: Math.max(1, Math.round(voice.seconds)) } : {});
    return { id: String(result.message_id), conversationId: String(result.chat.id) };
  }
}
