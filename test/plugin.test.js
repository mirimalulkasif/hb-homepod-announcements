const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const hap = require('hap-nodejs');
const { PlatformAccessory } = require('homebridge/lib/platformAccessory');

const plugin = require('../dist/index');
const { HomePodAnnouncePlatform, createTestPlatform } = require('../dist/platform');
const { FakeAnnouncer, ShellAnnouncer } = require('../dist/announcer');
const { AnnounceHttpServer } = require('../dist/http-server');
const { resolveVoice } = require('../dist/voices');

test('the plugin registers the HomePod Announcements platform', () => {
  let registered = null;
  plugin({
    registerPlatform(pluginName, platformName, constructor) {
      registered = { pluginName, platformName, constructor };
    },
  });
  assert.deepEqual(registered, {
    pluginName: 'homebridge-homepod-announcements',
    platformName: 'HomePodAnnouncements',
    constructor: HomePodAnnouncePlatform,
  });
});

test('momentary switch speaks text then turns off', async () => {
  const { accessories, launch, fake } = createHarness();
  launch();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(accessories.length, 1);
  const switchService = accessories[0].getService(hap.Service.Switch);
  assert.ok(switchService);
  const on = switchService.getCharacteristic(hap.Characteristic.On);

  await on.setValue(true);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].text, 'Dinner is ready');
  assert.equal(on.value, false);
});

test('a switch can stay on when auto-off is disabled', async () => {
  const accessories = [];
  let launch = () => {};
  const api = {
    hap,
    platformAccessory: PlatformAccessory,
    registerPlatformAccessories(_pluginName, _platformName, list) {
      accessories.push(...list);
    },
    unregisterPlatformAccessories() {},
    on(event, callback) {
      if (event === 'didFinishLaunching') {
        launch = callback;
      }
    },
  };
  const { fake } = createTestPlatform(
    { info() {}, warn() {}, error() {}, debug() {} },
    {
      name: 'HomePod Announcements',
      autoOff: false,
      announcements: [{ name: 'Dinner ready', text: 'Dinner is ready' }],
    },
    api,
  );
  launch();
  await new Promise((resolve) => setImmediate(resolve));
  const on = accessories[0].getService(hap.Service.Switch).getCharacteristic(hap.Characteristic.On);
  await setCharacteristic(on, true);
  assert.equal(fake.calls.length, 1);
  assert.equal(on.value, true);
});

test('ShellAnnouncer retries a rate-limited voice and resumes music', async () => {
  const commands = [];
  let attempts = 0;
  const announcer = new ShellAnnouncer({
    playback: 'pyatv',
    homepodId: 'aa:bb:cc:dd:ee:ff',
    volume: 60,
    which: async () => '/usr/bin/atvremote',
    synthesizeToFile: async (_text, outPath) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('Unexpected server response: 429');
      }
      fs.writeFileSync(outPath, 'fake-audio');
    },
    exec: async (command, args) => {
      commands.push({ command, args: [...args] });
      if (args.includes('playing')) {
        return {
          stdout: [
            'Device state: Playing',
            'Title: Same Song',
            'Artist: The Band',
            'Position: 40/180s (22.0%)',
            'iTunes Store Identifier: 12345',
            'Volume: 10.0 (25%)',
          ].join('\n'),
          stderr: '',
        };
      }
      if (args.some((arg) => String(arg).startsWith('stream_file=')) && commands.filter((entry) => entry.args.some((arg) => String(arg).startsWith('stream_file='))).length === 1) {
        throw new Error('atvremote exited 1: Could not find any Apple TV on current network');
      }
      return { stdout: '', stderr: '' };
    },
  });

  await announcer.speak({ text: 'שלום' });
  assert.equal(attempts, 2);
  const streamed = commands.filter((entry) => entry.args.some((arg) => String(arg).startsWith('stream_file=')));
  assert.equal(streamed.length, 2);
  assert.ok(commands.some((entry) => entry.args.includes('launch_app=https://music.apple.com/song/12345')));
  assert.ok(commands.some((entry) => entry.args.includes('play')));
  const seek = commands.find((entry) => entry.args.some((arg) => String(arg).startsWith('set_position=')));
  assert.ok(seek);
  const position = Number(String(seek.args.find((arg) => String(arg).startsWith('set_position='))).slice('set_position='.length));
  assert.ok(position >= 40);
  assert.ok(commands.some((entry) => entry.args.includes('--id') && entry.args.includes('AA:BB:CC:DD:EE:FF')));
});

test('ShellAnnouncer uses bundled TTS then vendor/path atvremote', async () => {
  const commands = [];
  const synth = [];
  const announcer = new ShellAnnouncer({
    playback: 'pyatv',
    homepodId: 'AA:BB',
    volume: 40,
    voice: 'hila',
    style: 'whisper',
    which: async () => '/usr/bin/atvremote',
    synthesizeToFile: async (text, outPath, voice, language, rate, pitch) => {
      synth.push({ text, voice, language, rate, pitch });
      fs.writeFileSync(outPath, 'fake-audio');
    },
    exec: async (command, args) => {
      commands.push({ command, args: [...args] });
      return { stdout: '', stderr: '' };
    },
  });

  await announcer.speak({ text: 'שלום' });

  assert.equal(synth[0].voice, 'he-IL-HilaNeural');
  assert.equal(synth[0].rate, '-15%');
  assert.equal(synth[0].pitch, '-10Hz');
  assert.equal(commands[0].command, '/usr/bin/atvremote');
  const stream = commands.find(
    (entry) => entry.args.some((arg) => String(arg).startsWith('stream_file=')),
  );
  assert.ok(stream, 'expected atvremote stream_file');
});

test('resolveVoice maps ids and styles like israel-hebrew', () => {
  const hila = resolveVoice('hila', 'announcer');
  assert.equal(hila.voice, 'he-IL-HilaNeural');
  assert.equal(hila.style, 'announcer');
  assert.equal(hila.rate, '-6%');

  const legacy = resolveVoice('he-IL-AvriNeural', 'funny');
  assert.equal(legacy.voice, 'he-IL-AvriNeural');
  assert.equal(legacy.style, 'funny');
});

test('HTTP /announce speaks arbitrary text', async () => {
  const fake = new FakeAnnouncer();
  const port = 18765 + Math.floor(Math.random() * 1000);
  const server = new AnnounceHttpServer({
    port,
    announcer: fake,
    log() {},
  });
  server.start();
  await new Promise((resolve) => setTimeout(resolve, 50));

  try {
    const response = await fetch(`http://127.0.0.1:${port}/announce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Laundry finished' }),
    });
    assert.equal(response.status, 200);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].text, 'Laundry finished');
  } finally {
    server.stop();
  }
});

function setCharacteristic(characteristic, value) {
  return new Promise((resolve, reject) => {
    characteristic.setValue(value, (error) => (error ? reject(error) : resolve()));
  });
}

function createHarness() {
  const accessories = [];
  let launch = () => {};
  const api = {
    hap,
    platformAccessory: PlatformAccessory,
    registerPlatformAccessories(_pluginName, _platformName, list) {
      accessories.push(...list);
    },
    unregisterPlatformAccessories() {},
    on(event, callback) {
      if (event === 'didFinishLaunching') {
        launch = callback;
      }
    },
  };

  const { platform, fake } = createTestPlatform(
    { info() {}, warn() {}, error() {}, debug() {} },
    {
      name: 'HomePod Announcements',
      homepodId: 'AA:BB:CC:DD:EE:FF',
      announcements: [{ name: 'Dinner ready', text: 'Dinner is ready' }],
    },
    api,
  );

  return { accessories, launch, fake, platform };
}
