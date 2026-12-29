import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { cloneDefaultSettings } from '../extension/lib/settings.js';

const tab = { id: 7, url: 'https://fixture.invalid/' };
const session = new Map();
let config;
let localReads;
let sessionReads;
let listener;
let updated;
let audioMessages;
let offscreenCreated;
let liveCapture;
let statusChanged;
let removed;
let holdLocalRead;
let holdAudio;

globalThis.chrome = {
  storage: {
    local: {
      async get(key) { localReads += 1; if (holdLocalRead) await holdLocalRead; return { [key]: config }; },
      async set(values) { config = values.config; }
    },
    session: {
      async get(key) { sessionReads += 1; return key === null ? Object.fromEntries(session) : { [key]: session.get(key) }; },
      async set(values) { for (const [key, value] of Object.entries(values)) session.set(key, value); },
      async remove(key) { session.delete(key); }
    }
  },
  runtime: {
    onMessage: { addListener(value) { listener = value; } },
    async getContexts() { return offscreenCreated ? [{}] : []; },
    getURL(path) { return `chrome-extension://test/${path}`; },
    async sendMessage(message) {
      audioMessages.push(message);
      if (holdAudio?.type === message.type) {
        holdAudio.received?.resolve();
        await holdAudio.promise;
      }
      if (!offscreenCreated) throw new Error('Receiving end does not exist.');
      if (message.type === 'AUDIO_START') liveCapture = message.captureId;
      if (message.type === 'AUDIO_STOP' && (!message.captureId || message.captureId === liveCapture)) liveCapture = null;
      if (message.type === 'AUDIO_STATUS') return { ok: true, active: liveCapture === message.captureId };
      return { ok: true };
    }
  },
  offscreen: { async createDocument() { offscreenCreated = true; } },
  tabs: {
    async query() { return [tab]; },
    async get() { return tab; },
    onRemoved: { addListener(value) { removed = value; } },
    onUpdated: { addListener(value) { updated = value; } }
  },
  tabCapture: {
    async getMediaStreamId() { return 'fixture-stream'; },
    onStatusChanged: { addListener(value) { statusChanged = value; } }
  }
};
await import('../extension/service-worker.js');

beforeEach(() => {
  tab.url = 'https://fixture.invalid/';
  session.clear();
  config = { schemaVersion: 1, profiles: {}, userPresets: {}, preferences: {} };
  localReads = 0;
  sessionReads = 0;
  audioMessages = [];
  offscreenCreated = false;
  liveCapture = undefined;
  holdLocalRead = null;
  holdAudio = null;
});

test('IPv6 pages resolve saved profiles, start capture and follow navigation', async () => {
  tab.url = 'http://[::1]:4173/audio.html';
  config.profiles['[::1]'] = { volume: 0.42 };
  const inactive = await request('GET_TAB_STATE');
  assert.equal(inactive.ok, true, inactive.error);
  assert.equal(inactive.state.hostname, '[::1]');
  assert.equal(inactive.state.settings.volume, 0.42);
  const started = await request('START_TAB');
  assert.equal(started.ok, true, started.error);
  assert.equal(started.state.active, true);
  assert.equal(started.state.settings.volume, 0.42);
  updated(tab.id, { url: 'http://[::1]:4173/next' });
  await new Promise(setImmediate);
  assert.equal(session.get('tab:7').url, 'http://[::1]:4173/next');
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START']);
  config.profiles['[2001:db8::1]'] = { volume: 0.6 };
  updated(tab.id, { url: 'https://[2001:db8::1]/' });
  await new Promise(setImmediate);
  assert.equal(session.get('tab:7').hostname, '[2001:db8::1]');
  assert.equal(session.get('tab:7').settings.volume, 0.6);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START', 'AUDIO_REPLACE']);
  assert.equal(audioMessages[1].captureId, audioMessages[0].captureId);
});

function request(type, data = {}, sender = {}) {
  return new Promise(resolve => listener({ type, ...data }, sender, resolve));
}

function seedActiveSession(state) {
  session.set('tab:7', state);
  offscreenCreated = true;
  liveCapture = state.captureId;
}

test('active session returns its existing controls without reading unrelated profiles', async () => {
  const state = { tabId: tab.id, captureId: 'live', active: true, hostname: 'fixture.invalid', settings: cloneDefaultSettings(), error: null };
  state.settings.volume = 0.63;
  seedActiveSession(state);
  config.profiles['fixture.invalid'] = { volume: 0.12 };
  const response = await request('GET_TAB_STATE');
  assert.equal(response.ok, true);
  assert.equal(response.state, state);
  assert.equal(response.state.settings.volume, 0.63);
  assert.equal(localReads, 0);
  assert.equal(sessionReads, 1);
});

test('missing session still resolves its saved site profile from current config', async () => {
  config.profiles['fixture.invalid'] = { volume: 0.42 };
  const response = await request('GET_TAB_STATE');
  assert.equal(response.ok, true);
  assert.equal(response.state.active, false);
  assert.equal(response.state.settings.enabled, false);
  assert.equal(response.state.settings.volume, 0.42);
  assert.equal(response.state.rememberForSite, true);
  assert.equal(localReads, 1);
  assert.equal(offscreenCreated, false);
  assert.deepEqual(audioMessages, []);
});

test('stored inactive failure is preserved and config validation still runs', async () => {
  const state = { active: false, settings: cloneDefaultSettings(), error: 'Capture stopped' };
  session.set('tab:7', state);
  const response = await request('GET_TAB_STATE');
  assert.equal(response.state, state);
  assert.equal(response.state.error, 'Capture stopped');
  assert.equal(localReads, 1);
  config.profiles = null;
  const invalid = await request('GET_TAB_STATE');
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /profiles must be an object/);
});

test('stop clears active session and returns the current saved-site fallback', async () => {
  config.profiles['fixture.invalid'] = { volume: 0.42 };
  session.set('tab:7', { active: true, settings: cloneDefaultSettings() });
  const response = await request('STOP_TAB');
  assert.equal(response.ok, true);
  assert.equal(response.state.active, false);
  assert.equal(response.state.settings.volume, 0.42);
  assert.equal(session.has('tab:7'), false);
  assert.equal(localReads, 1);
});

test('same-site URL changes preserve temporary volume, mute and EQ', async () => {
  const settings = { ...cloneDefaultSettings(), enabled: true, volume: 0.23, muted: true };
  settings.eq[125] = 7;
  const state = { tabId: tab.id, active: true, hostname: 'fixture.invalid', settings, rememberForSite: false };
  session.set('tab:7', state);
  const url = 'https://fixture.invalid/next?track=2#chapter';
  updated(tab.id, { url });
  await new Promise(setImmediate);
  assert.deepEqual(session.get('tab:7'), { ...state, url });
  assert.deepEqual(audioMessages, []);
  assert.equal(localReads, 0);
});

test('cross-site navigation still applies saved profiles and resets unknown sites', async () => {
  seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: { ...cloneDefaultSettings(), volume: 0.23 } });
  config.profiles['next.invalid'] = { volume: 0.42 };
  updated(tab.id, { url: 'https://next.invalid/watch' });
  await new Promise(setImmediate);
  assert.equal(session.get('tab:7').settings.volume, 0.42);
  assert.equal(session.get('tab:7').rememberForSite, true);
  updated(tab.id, { url: 'https://unknown.invalid/' });
  await new Promise(setImmediate);
  assert.equal(session.get('tab:7').settings.volume, 1);
  assert.equal(session.get('tab:7').rememberForSite, false);
  assert.deepEqual(audioMessages.map(({ type }) => type), ['AUDIO_REPLACE', 'AUDIO_REPLACE']);
});

test('a silently closed offscreen document leaves inactive controls ready for an explicit restart', async () => {
  const started = await request('START_TAB');
  const tuned = await request('PATCH_TAB_SETTINGS', { patch: { volume: 0.37, muted: true, eq: { 125: 7 } } });
  offscreenCreated = false;
  const lost = await request('GET_TAB_STATE');
  assert.equal(lost.ok, true, lost.error);
  assert.equal(lost.state.active, false);
  assert.deepEqual(lost.state.settings, { ...tuned.state.settings, enabled: false });
  assert.match(lost.state.error, /enable/i);
  assert.deepEqual(session.get('tab:7'), lost.state);
  const messages = audioMessages.length;
  assert.deepEqual(await request('GET_TAB_STATE'), lost);
  assert.equal(audioMessages.length, messages);
  assert.equal(offscreenCreated, false);
  const restarted = await request('START_TAB');
  assert.notEqual(restarted.state.captureId, started.state.captureId);
  assert.deepEqual(restarted.state.settings, tuned.state.settings);
  assert.equal(restarted.state.error, null);

  const { tabId, hostname, captureId } = started.state;
  const origin = { tabId, hostname, captureId };
  for (const { type, ...data } of [
    { type: 'PATCH_TAB_SETTINGS', toggle: 'muted' },
    { type: 'APPLY_PRESET', name: 'Night' },
    { type: 'SET_SITE_MEMORY', enabled: true },
    { type: 'SAVE_TAB_PRESET', name: 'Old capture' },
  ]) {
    const reply = await request(type, { ...data, origin });
    assert.equal(reply.ok, false, type);
    assert.match(reply.error, /reopen/i);
  }
  assert.deepEqual(session.get('tab:7'), restarted.state);
  assert.deepEqual(config.profiles, {});
  assert.deepEqual(config.userPresets, {});
});

test('direct enable replaces a missing graph but keeps a matching live capture', async () => {
  const first = await request('START_TAB');
  liveCapture = 'another-capture';
  const replacement = await request('START_TAB');
  assert.equal(replacement.ok, true, replacement.error);
  assert.notEqual(replacement.state.captureId, first.state.captureId);
  assert.equal(liveCapture, replacement.state.captureId);
  assert.deepEqual((await request('START_TAB')).state, replacement.state);
  assert.equal(audioMessages.filter(m => m.type === 'AUDIO_START').length, 2);
});

test('a failed status check alone does not discard a live capture', async (t) => {
  const started = await request('START_TAB');
  t.mock.method(chrome.runtime, 'sendMessage', async () => { throw new Error('Lost reply'); }, { times: 1 });
  const failed = await request('GET_TAB_STATE');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /reopen/i);
  assert.deepEqual(session.get('tab:7'), started.state);
  assert.deepEqual((await request('GET_TAB_STATE')).state, started.state);
});

test('a lost status reply and delayed stop cannot erase a queued restart or its site profile', async () => {
  config.profiles['fixture.invalid'] = { volume: 0.24 };
  const first = await request('START_TAB');
  const saved = structuredClone(config);
  const pending = Promise.withResolvers();
  holdAudio = { type: 'AUDIO_STATUS', received: Promise.withResolvers(), promise: pending.promise };
  const read = request('GET_TAB_STATE');
  await holdAudio.received.promise;
  offscreenCreated = false;
  const restarting = request('START_TAB');
  pending.resolve();
  const lost = await read;
  assert.equal(lost.state.active, false);
  assert.equal(lost.state.rememberForSite, true);
  const restarted = await restarting;
  assert.notEqual(restarted.state.captureId, first.state.captureId);
  statusChanged({ tabId: tab.id, status: 'stopped' });
  await request('AUDIO_FAILED', { tabId: tab.id, captureId: first.state.captureId });
  assert.deepEqual(session.get('tab:7'), restarted.state);
  assert.deepEqual(config, saved);
});

test('a capture stop reconciles the stored session even with no popup request', async (t) => {
  const started = await request('START_TAB');
  const written = Promise.withResolvers();
  const store = chrome.storage.session.set;
  t.mock.method(chrome.storage.session, 'set', async (values) => {
    await store(values);
    written.resolve();
  });
  offscreenCreated = false;
  statusChanged({ tabId: tab.id, status: 'stopped' });
  await written.promise;
  const lost = session.get('tab:7');
  assert.equal(lost.active, false);
  assert.equal(lost.captureId, started.state.captureId);
  assert.equal(lost.settings.enabled, false);
  assert.equal(offscreenCreated, false);
});

test('edits after document loss cannot recreate the engine or change saved settings', async () => {
  config.profiles['fixture.invalid'] = { volume: 0.42 };
  const saved = structuredClone(config);
  for (const type of ['PATCH_TAB_SETTINGS', 'SET_SITE_MEMORY']) {
    assert.equal((await request('START_TAB')).ok, true);
    offscreenCreated = false;
    const reply = await request(type, { enabled: false, patch: { volume: 0.9 } });
    assert.equal(reply.ok, false, type);
    assert.equal(offscreenCreated, false);
    assert.equal(session.get('tab:7').active, false);
    assert.equal(session.get('tab:7').settings.volume, 0.42);
    assert.deepEqual(config, saved);
  }
});

test('a failed navigation update leaves no hidden capture and never recreates a missing document', async (t) => {
  for (const exists of [true, false]) {
    tab.url = 'https://fixture.invalid/';
    assert.equal((await request('START_TAB')).ok, true);
    offscreenCreated = exists;
    if (exists) t.mock.method(chrome.runtime, 'sendMessage', async () => { throw new Error('Lost reply'); }, { times: 1 });
    tab.url = 'https://next.invalid/';
    updated(tab.id, { url: tab.url });
    const { state } = await request('GET_TAB_STATE');
    assert.equal(state.active, false);
    assert.equal(state.hostname, 'next.invalid');
    assert.equal(offscreenCreated, exists);
    if (exists) assert.equal(liveCapture, null);
  }
});

test('a same-site restart restores the temporary controls shown after capture ended', async () => {
  assert.equal((await request('START_TAB')).ok, true);
  const { captureId } = audioMessages[0];
  const tuned = await request('PATCH_TAB_SETTINGS', { patch: { volume: 0.23, muted: true, eq: { 125: 7 } } });
  assert.equal(tuned.ok, true, tuned.error);
  assert.equal(audioMessages[1].captureId, captureId);
  assert.equal((await request('AUDIO_FAILED', { tabId: tab.id, captureId, error: 'Tab audio capture ended.' })).ok, true);
  tab.url = 'https://fixture.invalid/reloaded';
  updated(tab.id, { url: tab.url });
  const response = await request('GET_TAB_STATE');
  assert.equal(response.state.active, false);
  assert.equal(response.state.settings.enabled, false);
  assert.equal(response.state.settings.volume, 0.23);
  assert.equal(response.state.error, 'Tab audio capture ended.');
  assert.equal(response.state.url, tab.url);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START', 'AUDIO_PATCH']);

  const restarted = await request('START_TAB');
  assert.equal(restarted.ok, true, restarted.error);
  assert.deepEqual(restarted.state.settings, tuned.state.settings);
  assert.deepEqual(audioMessages.at(-1).settings, tuned.state.settings);
  assert.equal(restarted.state.error, null);
  assert.deepEqual(config.profiles, {});
});

test('a session write failure stops the untracked capture and leaves the previous controls available', async (t) => {
  const previous = { active: false, hostname: 'fixture.invalid', settings: { ...cloneDefaultSettings(), muted: true } };
  session.set('tab:7', previous);
  t.mock.method(chrome.storage.session, 'set', async () => { throw new Error('Session write failed'); }, { times: 1 });
  const failed = await request('START_TAB');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Session write failed/);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START', 'AUDIO_STOP']);
  assert.equal(audioMessages[1].captureId, audioMessages[0].captureId);
  const retry = await request('START_TAB');
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.state.settings.muted, true);
});

test('leaving a failed capture discards its controls and error even on return', async () => {
  assert.equal((await request('START_TAB')).ok, true);
  const { captureId } = audioMessages[0];
  await request('PATCH_TAB_SETTINGS', { patch: { muted: true } });
  await request('AUDIO_FAILED', { tabId: tab.id, captureId, error: 'Capture ended' });
  config.profiles['next.invalid'] = { volume: 0.42 };
  tab.url = 'https://next.invalid/';
  updated(tab.id, { url: tab.url });
  const { state } = await request('GET_TAB_STATE');
  assert.equal(state.hostname, 'next.invalid');
  assert.equal(state.active, false);
  assert.equal(state.error, null);
  assert.equal(state.settings.volume, 0.42);
  assert.equal(state.rememberForSite, true);
  tab.url = 'https://fixture.invalid/';
  updated(tab.id, { url: tab.url });
  const returned = await request('GET_TAB_STATE');
  assert.equal(returned.state.settings.muted, false);
  assert.equal(returned.state.error, null);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START', 'AUDIO_PATCH']);
});

test('a delayed capture end after disable and re-enable cannot deactivate the replacement', async () => {
  assert.equal((await request('START_TAB')).ok, true);
  const { captureId } = audioMessages[0];
  await request('PATCH_TAB_SETTINGS', { patch: { muted: true } });
  assert.equal((await request('STOP_TAB')).ok, true);
  const restarted = await request('START_TAB');
  assert.equal(restarted.state.settings.muted, false);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START', 'AUDIO_PATCH', 'AUDIO_STOP', 'AUDIO_START']);

  await request('AUDIO_FAILED', { tabId: tab.id, captureId, error: 'Previous capture ended' });
  const reopened = await request('GET_TAB_STATE');
  assert.equal(reopened.state.active, true);
  assert.equal(reopened.state.error, null);
  const patched = await request('PATCH_TAB_SETTINGS', { patch: { volume: 0.34 } });
  assert.equal(patched.ok, true, patched.error);
  assert.equal(patched.state.settings.volume, 0.34);
});

test('overlapping navigations finish with the latest hostname and matching audio settings', async () => {
  seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: cloneDefaultSettings() });
  config.profiles['next.invalid'] = { volume: 0.42 };
  config.profiles['fixture.invalid'] = { volume: 0.65 };
  let release;
  holdLocalRead = new Promise(resolve => { release = resolve; });
  updated(tab.id, { url: 'https://next.invalid/' });
  await new Promise(setImmediate);
  updated(tab.id, { url: 'https://ignored.invalid/' });
  updated(tab.id, { url: 'https://fixture.invalid/return' });
  holdLocalRead = null;
  release();
  await new Promise(setImmediate);
  const state = session.get('tab:7');
  assert.equal(state.hostname, 'fixture.invalid');
  assert.equal(state.url, 'https://fixture.invalid/return');
  assert.equal(state.settings.volume, 0.65);
  assert.deepEqual(audioMessages.map(message => message.settings.volume), [0.42, 0.65]);
});

test('removal and unsupported navigation cannot be undone by an older navigation', async () => {
  for (const close of [() => removed(tab.id), () => updated(tab.id, { url: 'chrome://settings/' })]) {
    seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: cloneDefaultSettings() });
    let release;
    holdLocalRead = new Promise(resolve => { release = resolve; });
    updated(tab.id, { url: 'https://next.invalid/' });
    await new Promise(setImmediate);
    close();
    holdLocalRead = null;
    release();
    await new Promise(setImmediate);
    assert.equal(session.has('tab:7'), false);
  }
});

test('site writes reject stale session hostnames without changing saved profiles', async () => {
  session.set('tab:7', { active: true, hostname: 'previous.invalid', rememberForSite: true, settings: cloneDefaultSettings() });
  for (const type of ['SET_SITE_MEMORY', 'PATCH_TAB_SETTINGS']) {
    const reply = await request(type, { enabled: true, patch: { volume: 0.42 } });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /tab navigated/);
    assert.deepEqual(config.profiles, {});
  }
  assert.deepEqual(audioMessages, []);
});

test('current-site edits still persist remembered volume and can remove site memory', async () => {
  config.profiles['fixture.invalid'] = { volume: 1 };
  seedActiveSession({ active: true, hostname: 'fixture.invalid', rememberForSite: true, settings: cloneDefaultSettings() });
  const other = { active: false, hostname: 'fixture.invalid', rememberForSite: true, settings: cloneDefaultSettings() };
  session.set('tab:8', other);
  const patched = await request('PATCH_TAB_SETTINGS', { patch: { volume: 0.42 } });
  assert.equal(patched.ok, true, patched.error);
  assert.equal(config.profiles['fixture.invalid'].volume, 0.42);
  assert.equal((await request('SET_SITE_MEMORY', { enabled: false })).ok, true);
  assert.deepEqual(config.profiles, {});
  assert.equal(session.get('tab:7').rememberForSite, false);
  const reopened = await request('GET_TAB_STATE', {}, { tab: { id: 8, url: tab.url } });
  assert.deepEqual(reopened.state, { ...other, rememberForSite: false });
});

for (const enabled of [true, false]) {
  test(`a refused session write cannot ${enabled ? 'create' : 'delete'} a site profile`, async (t) => {
    if (!enabled) config.profiles['fixture.invalid'] = { volume: 0.42 };
    config.profiles['other.invalid'] = { volume: 0.63 };
    config.userPresets.Speech = { preamp: 3 };
    const saved = structuredClone(config);
    const { state } = await request('START_TAB');
    const writes = t.mock.method(chrome.storage.local, 'set');
    t.mock.method(chrome.storage.session, 'set', async () => { throw new Error('Session write failed'); }, { times: 1 });

    const reply = await request('SET_SITE_MEMORY', { enabled });
    assert.equal(reply.ok, false);
    assert.deepEqual((await request('GET_TAB_STATE')).state, state);
    assert.deepEqual(config, saved);
    assert.equal(writes.mock.callCount(), 0);
    assert.deepEqual(audioMessages.filter(m => m.type !== 'AUDIO_STATUS').map(m => m.type), ['AUDIO_START']);

    const retry = await request('SET_SITE_MEMORY', { enabled });
    assert.deepEqual(retry.state, { ...state, rememberForSite: enabled });
    assert.equal(Object.hasOwn(config.profiles, state.hostname), enabled);
  });
}

for (const [type, data] of [
  ['SET_SITE_MEMORY', { enabled: false }],
  ['DELETE_SITE_PROFILE', { hostname: 'fixture.invalid' }],
  ['IMPORT_SETTINGS', { document: { schemaVersion: 1, profiles: {}, userPresets: {}, preferences: {} } }],
]) {
  test(`a failed session scan leaves saved settings and the live mix intact for ${type}`, async (t) => {
    config.profiles['fixture.invalid'] = { volume: 0.32 };
    config.userPresets.Speech = { preamp: 3 };
    await request('START_TAB');
    const get = chrome.storage.session.get;
    const scan = t.mock.method(chrome.storage.session, 'get', async key => {
      if (key === null) throw new Error('Session read failed for private.invalid');
      return get(key);
    });
    const { state } = await request('PATCH_TAB_SETTINGS', { patch: { volume: 0.57, eq: { 125: 4 } } });
    assert.deepEqual(config.profiles[state.hostname], state.settings);
    const saved = structuredClone(config);
    const writes = t.mock.method(chrome.storage.local, 'set');
    const reply = await request(type, data);
    assert.equal(reply.ok, false);
    assert.match(reply.error, /try again/i);
    assert.doesNotMatch(reply.error, /private\.invalid/);
    assert.equal(writes.mock.callCount(), 0);
    assert.deepEqual(config, saved);
    assert.deepEqual((await request('GET_TAB_STATE')).state, state);

    scan.mock.restore();
    const retry = await request(type, data);
    assert.equal(retry.ok, true, retry.error);
    assert.equal(writes.mock.callCount(), 1);
    assert.deepEqual(config.profiles, {});
    assert.deepEqual(config.userPresets, data.document?.userPresets ?? saved.userPresets);
    assert.deepEqual((await request('GET_TAB_STATE')).state, { ...state, rememberForSite: false });
    assert.deepEqual(audioMessages.filter(m => m.type !== 'AUDIO_STATUS').map(m => m.type), ['AUDIO_START', 'AUDIO_PATCH']);
    assert.equal(liveCapture, state.captureId);
  });
}

test('a rejected opt-in leaves this tab temporary while another tab edits the same site', async (t) => {
  const { state } = await request('START_TAB');
  const other = { id: 8, url: tab.url };
  t.mock.method(chrome.tabs, 'get', async id => id === other.id ? other : tab);
  const settings = { ...state.settings, volume: 0.32 };
  config.profiles[state.hostname] = settings;
  session.set('tab:8', { ...state, tabId: other.id, captureId: 'other', settings, rememberForSite: true });
  const writing = Promise.withResolvers();
  const write = Promise.withResolvers();
  t.mock.method(chrome.storage.local, 'set', async () => {
    writing.resolve();
    await write.promise;
  }, { times: 1 });
  const toggle = request('SET_SITE_MEMORY', { enabled: true });
  await writing.promise;
  const saved = request('PATCH_TAB_SETTINGS', { patch: { volume: 0.47 } }, { tab: other });
  const temporary = request('PATCH_TAB_SETTINGS', { patch: { volume: 0.81 } });
  write.reject(new Error('Local write failed'));
  assert.equal((await toggle).ok, false);
  assert.deepEqual((await temporary).state, { ...state, settings: { ...state.settings, volume: 0.81 } });
  assert.equal((await saved).state.rememberForSite, true);
  assert.equal(config.profiles[state.hostname].volume, 0.47);
});

test('a refused profile deletion keeps an overlapping tab edit remembered on the same capture', async (t) => {
  config.profiles['fixture.invalid'] = { volume: 0.42, eq: { 125: 4 } };
  const { state } = await request('START_TAB');
  const origin = { tabId: state.tabId, hostname: state.hostname, captureId: state.captureId };
  t.mock.method(chrome.storage.local, 'set', async () => { throw new Error('Local write failed'); }, { times: 1 });
  const [toggle, edit] = await Promise.all([
    request('SET_SITE_MEMORY', { origin, enabled: false }),
    request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.65 } }),
  ]);
  assert.equal(toggle.ok, false);
  const next = { ...state, settings: { ...state.settings, volume: 0.65 } };
  assert.deepEqual(edit.state, next);
  assert.deepEqual((await request('GET_TAB_STATE')).state, next);
  assert.deepEqual(config.profiles[state.hostname], next.settings);
  assert.deepEqual(audioMessages.filter(m => m.type !== 'AUDIO_STATUS').map(m => m.settings), [state.settings, next.settings]);
  assert.ok(audioMessages.every(m => m.captureId === state.captureId));
});

test('two tabs can remember and edit distinct sites concurrently', async (t) => {
  const other = { id: 8, url: 'https://other.invalid/' };
  t.mock.method(chrome.tabs, 'get', async (id) => id === other.id ? other : tab);
  seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: { ...cloneDefaultSettings(), volume: 0.21 } });
  session.set('tab:8', { active: true, hostname: 'other.invalid', settings: { ...cloneDefaultSettings(), volume: 0.47 } });

  const saves = await Promise.all([tab, other].map(tab => request('SET_SITE_MEMORY', { enabled: true }, { tab })));
  for (const reply of saves) assert.equal(reply.ok, true, reply.error);
  assert.equal(config.profiles['fixture.invalid']?.volume, 0.21);
  assert.equal(config.profiles['other.invalid']?.volume, 0.47);

  const edits = await Promise.all([
    request('PATCH_TAB_SETTINGS', { patch: { volume: 0.32 } }, { tab }),
    request('PATCH_TAB_SETTINGS', { patch: { volume: 0.59 } }, { tab: other }),
  ]);
  for (const reply of edits) assert.equal(reply.ok, true, reply.error);
  assert.equal(config.profiles['fixture.invalid'].volume, 0.32);
  assert.equal(config.profiles['other.invalid'].volume, 0.59);
});

test('queued clicks toggle the last accepted settings of their own tab', async (t) => {
  const other = { id: 8, url: tab.url };
  t.mock.method(chrome.tabs, 'get', async id => id === other.id ? other : tab);
  const { state } = await request('START_TAB');
  const origin = { tabId: tab.id, hostname: state.hostname, captureId: state.captureId };
  session.set('tab:8', { ...state, tabId: other.id, captureId: 'other' });
  const pending = Promise.withResolvers();
  holdAudio = { type: 'AUDIO_PATCH', received: Promise.withResolvers(), promise: pending.promise };
  const first = request('PATCH_TAB_SETTINGS', { origin, toggle: 'muted' });
  await holdAudio.received.promise;
  holdAudio = null;
  const second = request('PATCH_TAB_SETTINGS', { origin, toggle: 'muted' });
  const stale = request('PATCH_TAB_SETTINGS', { origin, toggle: 'bypass' }, { tab: other });
  const independent = await request('PATCH_TAB_SETTINGS', {
    origin: { ...origin, tabId: other.id, captureId: 'other' }, toggle: 'bypass',
  }, { tab: other });
  pending.resolve();
  assert.equal((await first).state.settings.muted, true);
  assert.deepEqual((await second).state.settings, state.settings);
  assert.equal((await stale).ok, false);
  assert.deepEqual(independent.state.settings, { ...state.settings, bypass: true });
  assert.deepEqual(session.get('tab:8'), independent.state);
  assert.deepEqual(session.get('tab:7'), state);
  assert.deepEqual(audioMessages.slice(1).map(m => [m.tabId, m.settings.muted, m.settings.bypass]), [
    [7, true, false], [8, false, true], [7, false, false],
  ]);
});

test('a rejected toggle does not invert a retry or change an unrelated setting', async (t) => {
  const { state } = await request('START_TAB');
  const origin = { tabId: tab.id, hostname: state.hostname };
  t.mock.method(chrome.runtime, 'sendMessage', async () => ({ ok: false, error: 'Rejected' }), { times: 1 });
  const rejected = await request('PATCH_TAB_SETTINGS', { origin, toggle: 'bypass' });
  assert.equal(rejected.ok, false);
  assert.deepEqual(session.get('tab:7'), state);
  const retry = await request('PATCH_TAB_SETTINGS', { origin, toggle: 'bypass' });
  assert.deepEqual(retry.state.settings, { ...state.settings, bypass: true });
  const invalid = await request('PATCH_TAB_SETTINGS', { origin, toggle: 'limiter' });
  assert.equal(invalid.ok, false);
  assert.deepEqual(session.get('tab:7'), retry.state);
});

test('a refused session edit restores the live mix before queued edits and saves', t => checkRejectedEdit(t, 'session'));
test('a refused profile edit restores the live mix and session before queued edits and saves', t => checkRejectedEdit(t, 'local'));

async function checkRejectedEdit(t, area) {
  config.profiles['fixture.invalid'] = { volume: 0.41, eq: { 125: 4 } };
  const other = { ...cloneDefaultSettings(), volume: 0.72 };
  config.profiles['other.invalid'] = other;
  const { state } = await request('START_TAB');
  const origin = { tabId: tab.id, hostname: state.hostname, captureId: state.captureId };
  const writing = Promise.withResolvers();
  const write = Promise.withResolvers();
  t.mock.method(chrome.storage[area], 'set', async () => {
    writing.resolve();
    await write.promise;
  }, { times: 1 });
  const edit = request('PATCH_TAB_SETTINGS', { origin, toggle: 'muted', patch: { volume: 0.93, eq: { 125: -3 } } });
  await writing.promise;
  assert.equal(audioMessages.at(-1).settings.muted, true);
  assert.equal(session.get('tab:7').settings.volume, area === 'local' ? 0.93 : 0.41);
  const save = request('SAVE_TAB_PRESET', { origin, name: 'Pending' });
  const later = request('PATCH_TAB_SETTINGS', { origin, toggle: 'bypass' });
  write.reject(new Error(`${area} write failed`));
  assert.equal((await edit).ok, false);
  assert.equal((await save).ok, false);
  const result = await later;
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(config.profiles[state.hostname], { ...state.settings, bypass: true });
  assert.deepEqual(config.profiles['other.invalid'], other);
  assert.deepEqual(audioMessages.map(m => m.settings), [
    state.settings, { ...state.settings, muted: true, volume: 0.93, eq: { ...state.settings.eq, 125: -3 } },
    state.settings, { ...state.settings, bypass: true },
  ]);
  assert.ok(audioMessages.every(m => m.captureId === state.captureId));
  assert.equal(audioMessages.filter(m => m.type === 'AUDIO_START').length, 1);
  assert.deepEqual(result.state.settings, audioMessages.at(-1).settings);
  assert.deepEqual((await request('GET_TAB_STATE')).state, result.state);
  assert.deepEqual(config.userPresets, {});
}

test('a temporary built-in preset updates the mix without reading local config', async () => {
  const settings = { ...cloneDefaultSettings(), enabled: true, volume: 0.42 };
  seedActiveSession({ active: true, hostname: 'fixture.invalid', rememberForSite: false, settings });
  config.userPresets.Night = { volume: 0.81 };
  const reply = await request('APPLY_PRESET', { name: 'Night' });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(localReads, 0);
  assert.equal(reply.state.settings.volume, 0.42);
  assert.equal(reply.state.settings.compressor.enabled, true);
  assert.deepEqual(session.get('tab:7'), reply.state);
  assert.deepEqual(audioMessages.map(m => m.type), ['AUDIO_PATCH']);
});

test('a failed config read stops a remembered preset before changing audio', async (t) => {
  config.profiles['fixture.invalid'] = { volume: 0.42 };
  const { state } = await request('START_TAB');
  t.mock.method(chrome.storage.local, 'get', async () => { throw new Error('Local read failed'); });
  const reply = await request('APPLY_PRESET', { name: 'Night' });
  assert.deepEqual(reply, { ok: false, error: 'Local read failed' });
  assert.deepEqual(session.get('tab:7'), state);
  assert.deepEqual(audioMessages.map(m => m.type), ['AUDIO_START']);
});

test('a failed preset rollback stops only the affected capture until explicit enable', async (t) => {
  const { state } = await request('START_TAB');
  t.mock.method(chrome.storage.session, 'set', async () => { throw new Error('Session write failed'); }, { times: 1 });
  const send = chrome.runtime.sendMessage;
  t.mock.method(chrome.runtime, 'sendMessage', async message => {
    if (message.type === 'AUDIO_REPLACE') throw new Error('Lost reply');
    return send(message);
  });
  assert.equal((await request('APPLY_PRESET', { name: 'Night' })).ok, false);
  assert.equal(liveCapture, null);
  assert.equal(audioMessages.at(-1).captureId, state.captureId);
  const stopped = await request('GET_TAB_STATE');
  assert.equal(stopped.state.active, false);
  assert.deepEqual(stopped.state.settings, { ...state.settings, enabled: false });
  assert.equal(audioMessages.filter(m => m.type === 'AUDIO_START').length, 1);
  const restart = await request('START_TAB');
  assert.notEqual(restart.state.captureId, state.captureId);
  assert.deepEqual(restart.state.settings, state.settings);
});

test('a saved tab preset includes pending edits and excludes later changes', async () => {
  const { state } = await request('START_TAB');
  const origin = { tabId: state.tabId, hostname: state.hostname };
  const pending = Promise.withResolvers();
  holdAudio = { type: 'AUDIO_PATCH', received: Promise.withResolvers(), promise: pending.promise };
  const patch = request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.47, muted: true } });
  await holdAudio.received.promise;
  const apply = request('APPLY_PRESET', { origin, name: 'Night' });
  const save = request('SAVE_TAB_PRESET', { origin, name: 'Evening' });
  const later = request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.82 } });
  pending.resolve();
  for (const reply of await Promise.all([patch, apply, save, later])) assert.equal(reply.ok, true, reply.error);
  const saved = config.userPresets.Evening;
  assert.equal(saved.volume, 0.47);
  assert.equal(saved.compressor.ratio, 6);
  assert.equal(saved.muted, false);
  assert.equal(session.get('tab:7').settings.volume, 0.82);
  await request('STOP_TAB');
  assert.equal((await request('SAVE_TAB_PRESET', { origin, name: 'Evening' })).ok, false);
  assert.equal(config.userPresets.Evening.volume, 0.47);
});

test('a slower active-tab lookup cannot let Save current overtake a slider release', async (t) => {
  const { state } = await request('START_TAB');
  const origin = { tabId: state.tabId, hostname: state.hostname };
  const lookup = Promise.withResolvers();
  t.mock.method(chrome.tabs, 'query', async () => {
    await lookup.promise;
    return [tab];
  }, { times: 1 });
  const patch = request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.29 } });
  const save = request('SAVE_TAB_PRESET', { origin, name: 'Quiet' });
  lookup.resolve();
  for (const reply of await Promise.all([patch, save])) assert.equal(reply.ok, true, reply.error);
  assert.equal(config.userPresets.Quiet.volume, 0.29);

  const other = { id: 8, url: tab.url };
  t.mock.method(chrome.tabs, 'get', async () => other);
  session.set('tab:8', { ...state, tabId: other.id });
  const stale = await request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.96 } }, { tab: other });
  assert.equal(stale.ok, false);
  assert.equal(session.get('tab:8').settings.volume, 1);
  assert.equal(session.get('tab:7').settings.volume, 0.29);
});

test('a failed pending edit cannot overwrite a preset with the previous settings', async () => {
  const { state } = await request('START_TAB');
  const origin = { tabId: state.tabId, hostname: state.hostname };
  config.userPresets.Speech = { volume: 0.39 };
  const pending = Promise.withResolvers();
  holdAudio = { type: 'AUDIO_PATCH', received: Promise.withResolvers(), promise: pending.promise };
  const patch = request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.83 } });
  await holdAudio.received.promise;
  const save = request('SAVE_TAB_PRESET', { origin, name: 'Speech' });
  pending.reject(new Error('Audio update failed.'));
  assert.equal((await patch).ok, false);
  assert.equal((await save).ok, false);
  assert.equal(config.userPresets.Speech.volume, 0.39);
  holdAudio = null;
  assert.equal((await request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.83 } })).ok, true);
  const [invalid, retry] = await Promise.all([
    request('SAVE_TAB_PRESET', { origin, name: 'Flat' }),
    request('SAVE_TAB_PRESET', { origin, name: 'Speech' }),
  ]);
  assert.equal(invalid.ok, false);
  assert.equal(retry.ok, true, retry.error);
  assert.equal(config.userPresets.Speech.volume, 0.83);
});

test('concurrent preset saves and deletions keep every distinct change', async () => {
  config.profiles['old.invalid'] = {};
  config.userPresets.Old = {};
  const replies = await Promise.all([
    request('SAVE_USER_PRESET', { name: 'First', settings: { volume: 0.21 } }),
    request('DELETE_SITE_PROFILE', { hostname: 'old.invalid' }),
    request('DELETE_USER_PRESET', { name: 'Old' }),
    request('SAVE_USER_PRESET', { name: 'Second', settings: { volume: 0.47 } }),
  ]);
  for (const reply of replies) assert.equal(reply.ok, true, reply.error);
  const { document } = await request('EXPORT_SETTINGS');
  assert.deepEqual(document.profiles, {});
  assert.deepEqual(Object.keys(document.userPresets).sort(), ['First', 'Second']);
  assert.equal(document.userPresets.First.volume, 0.21);
  assert.equal(document.userPresets.Second.volume, 0.47);
});

test('replacement supersedes earlier saves and a rejected edit does not block later saves', async () => {
  config.profiles['old.invalid'] = {};
  const replacement = { schemaVersion: 1, profiles: { 'new.invalid': {} }, userPresets: {}, preferences: {} };
  const [before, imported] = await Promise.all([
    request('SAVE_USER_PRESET', { name: 'Before' }),
    request('IMPORT_SETTINGS', { document: replacement }),
  ]);
  assert.equal(before.ok, true, before.error);
  assert.equal(imported.ok, true, imported.error);
  assert.deepEqual(config, imported.config);
  const [invalid, after] = await Promise.all([
    request('IMPORT_SETTINGS', { document: { ...replacement, profiles: [] } }),
    request('SAVE_USER_PRESET', { name: 'After' }),
  ]);
  assert.equal(invalid.ok, false);
  assert.equal(after.ok, true, after.error);
  assert.deepEqual(Object.keys(config.profiles), ['new.invalid']);
  assert.deepEqual(Object.keys(config.userPresets), ['After']);
});

test('a pending edit stays temporary when another page removes the site profile', async () => {
  config.profiles['fixture.invalid'] = { volume: 0.21 };
  const started = await request('START_TAB');
  assert.equal(started.state.rememberForSite, true);
  const pending = Promise.withResolvers();
  holdAudio = { type: 'AUDIO_PATCH', received: Promise.withResolvers(), promise: pending.promise };
  const edit = request('PATCH_TAB_SETTINGS', { patch: { volume: 0.49 } });
  await holdAudio.received.promise;
  const removed = await request('DELETE_SITE_PROFILE', { hostname: 'fixture.invalid' });
  assert.equal(removed.ok, true, removed.error);
  pending.resolve();
  const patched = await edit;
  assert.equal(patched.ok, true, patched.error);
  assert.equal(patched.state.settings.volume, 0.49);
  assert.deepEqual(config.profiles, {});
  assert.equal(patched.state.rememberForSite, false);
  assert.equal(session.get('tab:7').rememberForSite, false);
});

test('clearing profiles turns off site memory on a live tab without changing its controls', async () => {
  config.profiles['fixture.invalid'] = { volume: 0.21 };
  const started = await request('START_TAB');
  const cleared = await request('IMPORT_SETTINGS', {
    document: { schemaVersion: 1, profiles: {}, userPresets: {}, preferences: {} },
  });
  assert.equal(cleared.ok, true, cleared.error);
  const { state } = await request('GET_TAB_STATE');
  assert.deepEqual(state, { ...started.state, rememberForSite: false });
  assert.deepEqual(audioMessages.map(m => m.type), ['AUDIO_START', 'AUDIO_STATUS']);
  const remembered = await request('SET_SITE_MEMORY', { enabled: true });
  assert.equal(remembered.state.rememberForSite, true);
  assert.equal(config.profiles['fixture.invalid'].volume, 0.21);
});

test('legacy configs above import limits remain readable, usable and reducible', async () => {
  config.profiles = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`site${index}.invalid`, { volume: 0.42 }]));
  config.userPresets = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`Preset ${index}`, {}]));
  const longName = 'x'.repeat(254);
  config.userPresets[longName] = { volume: 0.63 };
  const options = await request('GET_OPTIONS_DATA');
  assert.equal(options.ok, true, options.error);
  assert.equal(Object.keys(options.config.profiles).length, 501);
  assert.equal(options.config.userPresets[longName].volume, 0.63);
  assert.equal((await request('EXPORT_SETTINGS')).ok, true);
  assert.equal((await request('GET_TAB_STATE')).ok, true);
  assert.equal((await request('START_TAB')).ok, true);
  assert.equal((await request('DELETE_SITE_PROFILE', { hostname: 'site0.invalid' })).ok, true);
  assert.equal(Object.keys(config.profiles).length, 500);
  assert.equal((await request('DELETE_USER_PRESET', { name: longName })).ok, true);
  assert.equal(Object.keys(config.userPresets).length, 501);
  assert.equal((await request('IMPORT_SETTINGS', { document: config })).ok, false);
  assert.equal(Object.keys(config.userPresets).length, 501);
});

test('an awaited popup patch cannot overwrite a newer navigation', async () => {
  seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: cloneDefaultSettings() });
  config.profiles['next.invalid'] = { volume: 0.42 };
  let release;
  holdAudio = { type: 'AUDIO_PATCH', promise: new Promise(resolve => { release = resolve; }) };
  const patched = request('PATCH_TAB_SETTINGS', { patch: { volume: 0.23 } });
  await new Promise(setImmediate);
  tab.url = 'https://next.invalid/';
  updated(tab.id, { url: tab.url });
  await new Promise(setImmediate);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_PATCH']);
  release();
  assert.equal((await patched).ok, true);
  const response = await request('GET_TAB_STATE');
  assert.equal(response.state.hostname, 'next.invalid');
  assert.equal(response.state.settings.volume, 0.42);
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_PATCH', 'AUDIO_REPLACE', 'AUDIO_STATUS']);
});

test('queued popup edits keep their originating hostname after navigation', async () => {
  for (const type of ['PATCH_TAB_SETTINGS', 'SET_SITE_MEMORY', 'APPLY_PRESET', 'START_TAB']) {
    tab.url = 'https://fixture.invalid/';
    seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: cloneDefaultSettings() });
    let release;
    holdLocalRead = new Promise(resolve => { release = resolve; });
    updated(tab.id, { url: 'https://next.invalid/' });
    await new Promise(setImmediate);
    const stale = request(type, { patch: { volume: 0.23 }, enabled: true, name: 'Bass Boost' });
    await new Promise(setImmediate);
    tab.url = 'https://next.invalid/';
    holdLocalRead = null;
    release();
    const reply = await stale;
    assert.equal(reply.ok, false, type);
    assert.match(reply.error, /tab navigated/);
    assert.equal(session.get('tab:7').hostname, 'next.invalid');
    assert.equal(session.get('tab:7').settings.volume, 1);
    assert.deepEqual(config.profiles, {});
  }
});

test('edits from the old popup cannot change a newly loaded site profile', async () => {
  config.profiles['next.invalid'] = { volume: 0.62 };
  const { state } = await request('START_TAB');
  const pending = Promise.withResolvers();
  holdAudio = { type: 'AUDIO_REPLACE', received: Promise.withResolvers(), promise: pending.promise };
  tab.url = 'https://next.invalid/';
  updated(tab.id, { url: tab.url });
  await holdAudio.received.promise;
  const origin = { tabId: state.tabId, hostname: state.hostname };
  const edits = [
    request('PATCH_TAB_SETTINGS', { origin, patch: { volume: 0.93 } }),
    request('APPLY_PRESET', { origin, name: 'Night' }),
    request('SET_SITE_MEMORY', { origin, enabled: false }),
    request('SAVE_TAB_PRESET', { origin, name: 'Old site' }),
  ];
  pending.resolve();
  const replies = await Promise.all(edits);
  for (const reply of replies) {
    assert.equal(reply.ok, false);
    assert.match(reply.error, /tab navigated/);
  }
  assert.equal(session.get('tab:7').settings.volume, 0.62);
  assert.equal(config.profiles['next.invalid'].volume, 0.62);
  assert.deepEqual(config.userPresets, {});
  assert.deepEqual(audioMessages.map(message => message.type), ['AUDIO_START', 'AUDIO_REPLACE']);
});

test('removal, stop and audio failure finish after an in-flight popup patch', async () => {
  for (const close of ['remove', 'STOP_TAB', 'AUDIO_FAILED']) {
    seedActiveSession({ active: true, hostname: 'fixture.invalid', settings: cloneDefaultSettings() });
    let release;
    holdAudio = { type: 'AUDIO_PATCH', promise: new Promise(resolve => { release = resolve; }) };
    const patched = request('PATCH_TAB_SETTINGS', { patch: { volume: 0.23 } });
    await new Promise(setImmediate);
    const closed = close === 'remove' ? removed(tab.id) : request(close, { tabId: tab.id });
    await new Promise(setImmediate);
    release();
    assert.equal((await patched).ok, true);
    await closed;
    const response = await request('GET_TAB_STATE');
    assert.equal(response.state.active, false, close);
    if (close !== 'AUDIO_FAILED') assert.equal(session.has('tab:7'), false, close);
  }
});

test('an inherited name cannot opt a local host into site memory', async () => {
  tab.url = 'http://constructor/audio';
  const inactive = await request('GET_TAB_STATE');
  assert.equal(inactive.state.rememberForSite, false);
  const started = await request('START_TAB');
  assert.equal(started.state.rememberForSite, false);
  assert.deepEqual(config.profiles, {});
});

test('custom presets can use inherited names without selecting a built-in', async () => {
  const { state } = await request('START_TAB');
  const origin = { tabId: state.tabId, hostname: state.hostname };
  assert.equal((await request('SAVE_TAB_PRESET', { origin, name: 'Flat' })).ok, false);
  assert.equal((await request('APPLY_PRESET', { origin, name: 'constructor' })).ok, false);
  for (const name of ['constructor', 'toString', '__proto__']) {
    await request('PATCH_TAB_SETTINGS', { origin, patch: { preamp: -3 } });
    const saved = await request('SAVE_TAB_PRESET', { origin, name });
    assert.equal(saved.ok, true, saved.error);
    assert.ok(Object.hasOwn(config.userPresets, name));
    await request('APPLY_PRESET', { origin, name: 'Flat' });
    const restored = await request('APPLY_PRESET', { origin, name });
    assert.equal(restored.ok, true, restored.error);
    assert.equal(restored.state.settings.preamp, -3);
  }
});

test('explicit site memory round-trips a hostname that matches an object accessor', async () => {
  tab.url = 'http://__proto__/audio';
  const started = await request('START_TAB');
  assert.equal(started.state.rememberForSite, false);
  assert.equal((await request('SET_SITE_MEMORY', { enabled: true })).ok, true);
  assert.ok(Object.hasOwn(config.profiles, '__proto__'));
  assert.equal((await request('PATCH_TAB_SETTINGS', { patch: { volume: 0.41 } })).ok, true);
  const stopped = await request('STOP_TAB');
  assert.equal(stopped.state.settings.volume, 0.41);
  assert.equal(stopped.state.rememberForSite, true);
});
