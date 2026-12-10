import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_STYLE_ID, DEFAULT_VOICE_ID, resolveVoice } from './voices';

// Bundled with the plugin — no system edge-tts / espeak install required.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { EdgeTTS } = require('node-edge-tts') as {
  EdgeTTS: new (options?: {
    voice?: string;
    lang?: string;
    outputFormat?: string;
    rate?: string;
    pitch?: string;
    timeout?: number;
  }) => { ttsPromise: (text: string, filepath: string) => Promise<void> };
};

export interface AnnounceOptions {
  text: string;
  /** pyatv device id / MAC / name (from `atvremote scan`). */
  homepodId?: string;
  volume?: number;
  /** Voice id (hila, avri, …) or full Edge name (he-IL-HilaNeural). */
  voice?: string;
  /** Style id: normal, whisper, announcer, funny, … */
  style?: string;
  language?: string;
}

export interface Announcer {
  speak(options: AnnounceOptions): Promise<void>;
}

export type ExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

export type FetchFn = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface ShellAnnouncerOptions {
  /** Preferred playback: auto | pyatv | homepod-radio */
  playback?: 'auto' | 'pyatv' | 'homepod-radio';
  /** Default HomePod id for pyatv. */
  homepodId?: string;
  /** Default volume 0–100. */
  volume?: number;
  /** Default voice id or Edge voice name. */
  voice?: string;
  /** Default speaking style id. */
  style?: string;
  language?: string;
  /** Plugin install root (for vendor/pyatv). Defaults to package root. */
  pluginRoot?: string;
  /** homepod-radio HTTP play base, e.g. http://127.0.0.1:7654/play */
  homepodRadioPlayBase?: string;
  /** Writable media folder for homepod-radio. */
  mediaPath?: string;
  log?: (message: string) => void;
  exec?: ExecFn;
  fetch?: FetchFn;
  which?: (binary: string) => Promise<string | undefined>;
  /** Test hook — skip real Edge TTS. */
  synthesizeToFile?: (
    text: string,
    outPath: string,
    voice?: string,
    language?: string,
    rate?: string,
    pitch?: string,
  ) => Promise<void>;
}

/**
 * Speaks text on a HomePod using bundled Edge TTS, then streams via
 * vendor pyatv (`atvremote`) or homebridge-homepod-radio `/play`.
 */
export class ShellAnnouncer implements Announcer {
  private readonly log: (message: string) => void;
  private readonly exec: ExecFn;
  private readonly fetch: FetchFn;
  private readonly which: (binary: string) => Promise<string | undefined>;
  private readonly playback: 'auto' | 'pyatv' | 'homepod-radio';
  private readonly defaultHomepodId?: string;
  private readonly defaultVolume: number;
  private readonly defaultVoice: string;
  private readonly defaultStyle: string;
  private readonly defaultLanguage?: string;
  private readonly radioPlayBase: string;
  private readonly mediaPath: string;
  private readonly pluginRoot: string;
  private readonly synthesizeToFile?: ShellAnnouncerOptions['synthesizeToFile'];
  private readonly cacheDir: string;
  private ttsChain: Promise<void> = Promise.resolve();
  private readonly playbackQueues = new Map<string, Promise<void>>();

  constructor(options: ShellAnnouncerOptions = {}) {
    this.log = options.log || (() => undefined);
    this.exec = options.exec || defaultExec;
    this.fetch = options.fetch || defaultFetch;
    this.which = options.which || defaultWhich;
    this.playback = options.playback || 'auto';
    this.defaultHomepodId = options.homepodId;
    this.defaultVolume = clampVolume(options.volume ?? 50);
    this.defaultVoice = options.voice?.trim() || DEFAULT_VOICE_ID;
    this.defaultStyle = options.style?.trim() || DEFAULT_STYLE_ID;
    this.defaultLanguage = options.language;
    this.radioPlayBase = options.homepodRadioPlayBase || 'http://127.0.0.1:7654/play';
    this.mediaPath = options.mediaPath || '/var/www/tones';
    this.pluginRoot = options.pluginRoot || join(__dirname, '..');
    this.synthesizeToFile = options.synthesizeToFile;
    this.cacheDir = join(tmpdir(), 'hb-announce-cache');
  }

  async speak(options: AnnounceOptions): Promise<void> {
    const text = options.text.trim();
    if (!text) {
      throw new Error('Announcement text is empty');
    }

    const audioPath = await this.enqueueTts(() => this.synthesize(text, options));
    const homepodId = normalizeDeviceId(options.homepodId || this.defaultHomepodId || '');
    try {
      await this.enqueuePlayback(homepodId || 'default', () => this.play(audioPath, options));
    } finally {
      await fs.unlink(audioPath).catch(() => undefined);
    }
  }

  private async synthesize(text: string, options: AnnounceOptions): Promise<string> {
    const mp3 = join(tmpdir(), `hb-announce-${process.pid}-${Date.now()}.mp3`);
    const resolved = resolveVoice(
      options.voice || this.defaultVoice,
      options.style || this.defaultStyle,
    );
    const language = options.language || this.defaultLanguage || resolved.language;

    const cacheFile = this.synthesizeToFile
      ? undefined
      : this.cacheFile(text, resolved.voice, language, resolved.rate, resolved.pitch);
    if (cacheFile) {
      try {
        await fs.access(cacheFile);
        await fs.copyFile(cacheFile, mp3);
        this.log('TTS cache hit');
        return mp3;
      } catch {
        // First time this phrase is spoken.
      }
    }

    await retry(() => this.writeSpeech(text, mp3, resolved.voice, language, resolved.rate, resolved.pitch), {
      attempts: 4,
      isRetryable: isEdgeRateLimit,
      onRetry: (attempt, error) => {
        this.log(`TTS rate limited, retrying (${attempt}): ${errorMessage(error)}`);
      },
    });
    if (cacheFile) {
      await fs.mkdir(this.cacheDir, { recursive: true }).catch(() => undefined);
      await fs.copyFile(mp3, cacheFile).catch(() => undefined);
    }
    return mp3;
  }

  private async writeSpeech(
    text: string,
    mp3: string,
    voice: string,
    language: string,
    rate: string,
    pitch: string,
  ): Promise<void> {
    if (this.synthesizeToFile) {
      await this.synthesizeToFile(text, mp3, voice, language, rate, pitch);
      return;
    }

    this.log(
      `TTS (bundled Edge) voice=${voice} rate=${rate} pitch=${pitch} lang=${language}`,
    );
    const tts = new EdgeTTS({
      voice,
      lang: language,
      outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
      rate,
      pitch,
      timeout: 20_000,
    });
    await tts.ttsPromise(text, mp3);
  }

  private async play(audioPath: string, options: AnnounceOptions): Promise<void> {
    const mode = await this.resolvePlayback();
    const homepodId = normalizeDeviceId(options.homepodId || this.defaultHomepodId || '');
    const volume = clampVolume(options.volume ?? this.defaultVolume);

    if (mode === 'homepod-radio') {
      await this.playViaRadio(audioPath, volume);
      return;
    }

    const atvremote = await this.resolveAtvremote();
    if (!atvremote) {
      throw new Error(
        'atvremote not found. Reinstall the plugin (postinstall sets up vendor/pyatv), or install homebridge-homepod-radio and set playback to homepod-radio.',
      );
    }
    if (!homepodId) {
      throw new Error(
        'homepodId is required for pyatv playback (from `atvremote scan`).',
      );
    }

    const prior = await this.readPlayback(atvremote, homepodId);
    this.log(`Play pyatv (${atvremote}) id=${homepodId} volume=${volume}`);
    await this.execRetry(atvremote, [
      '--scan-timeout',
      '8',
      '--id',
      homepodId,
      'set_volume=' + String(volume),
    ]).catch(() => undefined);
    await this.execRetry(atvremote, [
      '--scan-timeout',
      '8',
      '--id',
      homepodId,
      `stream_file=${audioPath}`,
    ]);
    await this.restorePlayback(atvremote, homepodId, prior);
  }

  private async readPlayback(atvremote: string, homepodId: string): Promise<PriorPlayback> {
    try {
      const result = await this.exec(atvremote, ['--scan-timeout', '5', '--id', homepodId, 'playing']);
      return parsePlayback(`${result.stdout}\n${result.stderr}`);
    } catch {
      return { playing: false, volume: null, positionSeconds: null, capturedAt: Date.now() };
    }
  }

  private async restorePlayback(
    atvremote: string,
    homepodId: string,
    prior: PriorPlayback,
  ): Promise<void> {
    if (prior.volume != null) {
      await this.execRetry(atvremote, [
        '--scan-timeout',
        '5',
        '--id',
        homepodId,
        'set_volume=' + String(prior.volume),
      ]).catch(() => undefined);
    }
    if (!prior.playing) {
      return;
    }
    const elapsedSeconds = Math.max(0, Math.round((Date.now() - prior.capturedAt) / 1000));
    const resumeAt = prior.positionSeconds == null ? null : prior.positionSeconds + elapsedSeconds;
    const label = [prior.title, prior.artist].filter(Boolean).join(' — ') || 'the same song';
    this.log(`Resuming ${label}${resumeAt == null ? '' : ` at ${resumeAt}s`}`);

    if (prior.storeId) {
      await this.execRetry(atvremote, [
        '--scan-timeout',
        '5',
        '--id',
        homepodId,
        `launch_app=https://music.apple.com/song/${prior.storeId}`,
      ]).catch((error: unknown) => {
        this.log(`Could not open the same song: ${errorMessage(error)}`);
      });
      await delay(1200);
    }

    await this.execRetry(atvremote, [
      '--scan-timeout',
      '5',
      '--id',
      homepodId,
      'play',
    ]).catch((error: unknown) => {
      this.log(`Could not resume playback: ${errorMessage(error)}`);
    });
    await delay(800);

    if (prior.title) {
      const now = await this.readPlayback(atvremote, homepodId);
      if (now.title && !sameText(now.title, prior.title)) {
        this.log(`HomePod started "${now.title}" instead of "${prior.title}", going back one track`);
        await this.execRetry(atvremote, [
          '--scan-timeout',
          '5',
          '--id',
          homepodId,
          'previous',
        ]).catch(() => undefined);
        await delay(800);
      }
    }

    if (resumeAt != null) {
      await this.execRetry(atvremote, [
        '--scan-timeout',
        '5',
        '--id',
        homepodId,
        `set_position=${resumeAt}`,
      ]).catch((error: unknown) => {
        this.log(`Could not seek to ${resumeAt}s: ${errorMessage(error)}`);
      });
    }
  }

  private async execRetry(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    return retry(() => this.exec(command, args), {
      attempts: 3,
      delayMs: 1500,
      isRetryable: (error) => /could not find any apple tv/i.test(errorMessage(error)),
      onRetry: (attempt) => {
        this.log(`HomePod not found on the network, retrying (${attempt})`);
      },
    });
  }

  private cacheFile(text: string, voice: string, language: string, rate: string, pitch: string): string {
    const hash = createHash('sha256')
      .update(JSON.stringify({ text, voice, language, rate, pitch }))
      .digest('hex');
    return join(this.cacheDir, `${hash}.mp3`);
  }

  private enqueueTts<T>(job: () => Promise<T>): Promise<T> {
    const run = this.ttsChain.then(job, job);
    this.ttsChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private enqueuePlayback(id: string, job: () => Promise<void>): Promise<void> {
    const previous = this.playbackQueues.get(id) ?? Promise.resolve();
    const next = previous.then(job, job);
    this.playbackQueues.set(id, next.then(() => undefined, () => undefined));
    return next;
  }

  private async playViaRadio(audioPath: string, volume: number): Promise<void> {
    await fs.mkdir(this.mediaPath, { recursive: true });
    const fileName = `announce-${process.pid}-${Date.now()}${extOf(audioPath)}`;
    const dest = join(this.mediaPath, fileName);
    await fs.copyFile(audioPath, dest);
    const url = `${this.radioPlayBase.replace(/\/$/, '')}?file=${encodeURIComponent(fileName)}&volume=${volume}`;
    this.log(`Play homepod-radio ${url}`);
    const response = await this.fetch(url, { method: 'GET' });
    if (!response.ok) {
      throw new Error(`homepod-radio play failed HTTP ${response.status}: ${await response.text()}`);
    }
  }

  private async resolvePlayback(): Promise<'pyatv' | 'homepod-radio'> {
    if (this.playback === 'pyatv') {
      return 'pyatv';
    }
    if (this.playback === 'homepod-radio') {
      return 'homepod-radio';
    }
    if (await this.resolveAtvremote()) {
      return 'pyatv';
    }
    try {
      await fs.access(this.mediaPath);
      return 'homepod-radio';
    } catch {
      return 'pyatv';
    }
  }

  private async resolveAtvremote(): Promise<string | undefined> {
    const vendor = join(
      this.pluginRoot,
      'vendor',
      'pyatv',
      process.platform === 'win32' ? 'Scripts' : 'bin',
      process.platform === 'win32' ? 'atvremote.exe' : 'atvremote',
    );
    try {
      await fs.access(vendor);
      return vendor;
    } catch {
      // fall through
    }
    return this.which('atvremote');
  }
}

interface PriorPlayback {
  playing: boolean;
  volume: number | null;
  title?: string;
  artist?: string;
  positionSeconds: number | null;
  storeId?: string;
  capturedAt: number;
}

function parsePlayback(text: string): PriorPlayback {
  const playing = /device state:\s*(playing|loading|seeking)/i.test(text);
  const percent = /volume:[^\n]*\((\d+(?:\.\d+)?)\s*%\)/i.exec(text);
  const plain = /volume:\s*(\d+(?:\.\d+)?)/i.exec(text);
  const raw = percent ? Number(percent[1]) : plain ? Number(plain[1]) : null;
  const position = playbackField(text, 'Position');
  const positionMatch = position ? /^(\d+)/.exec(position) : null;
  const storeId = playbackField(text, 'iTunes Store Identifier');
  return {
    playing,
    volume: raw == null || !Number.isFinite(raw) ? null : clampVolume(raw),
    title: playbackField(text, 'Title'),
    artist: playbackField(text, 'Artist'),
    positionSeconds: positionMatch ? Number(positionMatch[1]) : null,
    storeId: storeId && /^\d+$/.test(storeId) ? storeId : undefined,
    capturedAt: Date.now(),
  };
}

function playbackField(text: string, name: string): string | undefined {
  const match = new RegExp(`^\\s*${name}:\\s*(.+)$`, 'im').exec(text);
  const value = match?.[1].trim();
  return value || undefined;
}

function sameText(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

function normalizeDeviceId(id: string): string {
  const trimmed = id.trim();
  if (/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return trimmed;
}

function isEdgeRateLimit(error: unknown): boolean {
  return /\b429\b|too many requests|rate limit/i.test(errorMessage(error));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function retry<T>(
  job: () => Promise<T>,
  options: {
    attempts: number;
    delayMs?: number;
    isRetryable: (error: unknown) => boolean;
    onRetry?: (attempt: number, error: unknown) => void;
  },
): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return await job();
    } catch (error) {
      last = error;
      if (attempt === options.attempts || !options.isRetryable(error)) {
        throw error;
      }
      options.onRetry?.(attempt, error);
      await delay((options.delayMs ?? 700) * attempt);
    }
  }
  throw last;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Test double that records speak() calls. */
export class FakeAnnouncer implements Announcer {
  readonly calls: AnnounceOptions[] = [];
  failWith?: Error;

  async speak(options: AnnounceOptions): Promise<void> {
    this.calls.push({ ...options });
    if (this.failWith) {
      throw this.failWith;
    }
  }
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) {
    return 50;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function extOf(path: string): string {
  const match = /\.[a-z0-9]+$/i.exec(path);
  return match ? match[0] : '.wav';
}

async function defaultExec(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${command} exited ${code}: ${stderr || stdout}`));
      }
    });
  });
}

async function defaultWhich(binary: string): Promise<string | undefined> {
  try {
    const { stdout } = await defaultExec('which', [binary]);
    const path = stdout.trim().split('\n')[0];
    return path || undefined;
  } catch {
    return undefined;
  }
}

async function defaultFetch(
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ ok: boolean; status: number; text(): Promise<string> }> {
  const response = await fetch(url, init);
  return {
    ok: response.ok,
    status: response.status,
    text: () => response.text(),
  };
}
