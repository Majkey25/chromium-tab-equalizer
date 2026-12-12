import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const extensionPath = path.resolve('extension');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function exists(file) { try { await access(file); return true; } catch { return false; } }
async function browserPath() {
  const candidates = [process.env.BROWSER_PATH, '/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].filter(Boolean);
  for (const candidate of candidates) if (await exists(candidate)) return candidate;
  throw new Error('Set BROWSER_PATH to a Chromium/Chrome executable.');
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startXvfb() {
  const child = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const displayNumber = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Xvfb did not allocate a display: ${stderr}`)), 3000);
    child.stdout.once('data', (chunk) => {
      clearTimeout(timer);
      resolve(String(chunk).trim().split(/\s+/)[0]);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Xvfb exited early with code ${code}: ${stderr}`));
    });
  });
  return { process: child, display: `:${displayNumber}` };
}

async function waitForDevTools(port, child) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`Chromium exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {}
    await sleep(50);
  }
  throw new Error('Chromium did not expose the DevTools endpoint.');
}

async function targets(port) {
  return fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
}

async function waitForServiceWorker(port) {
  for (let i = 0; i < 120; i++) {
    const list = await targets(port);
    const target = list.find((item) => item.type === 'service_worker' && item.url.includes('/service-worker.js'));
    if (target) return target;
    await sleep(50);
  }
  throw new Error('Extension service worker did not load.');
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } else {
        for (const handler of this.events.get(message.method) ?? []) handler(message.params);
      }
    });
    return this;
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, handler) {
    const handlers = this.events.get(method) ?? [];
    handlers.push(handler);
    this.events.set(method, handlers);
  }
  close() { this.ws.close(); }
}

async function newPage(port, url) {
  const target = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' }).then((r) => r.json());
  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const errors = [];
  cdp.on('Runtime.exceptionThrown', (params) => errors.push(params.exceptionDetails.text || 'Runtime exception'));
  const loaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
  await cdp.send('Page.navigate', { url });
  await Promise.race([loaded, sleep(3000)]);
  return { target, cdp, errors };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

async function waitForUi(cdp, condition) {
  const ready = await evaluate(cdp, `new Promise(resolve => {
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => finish(false), 3000);
    function finish(value) { observer.disconnect(); clearTimeout(timer); resolve(value); }
    function check() { if (${condition}) finish(true); }
    observer.observe(document.body, { childList: true, subtree: true });
    check();
  })`);
  assert.ok(ready, `UI did not update: ${condition}`);
}

// Run the worker module against Chromium storage with a synthetic tab and audio
// endpoint. Hold replies after the worker finishes, so the popup can fall behind.
async function exerciseMixer() {
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const memory = Promise.withResolvers();
  const $ = selector => document.querySelector(selector);
  const frame = () => new Promise(requestAnimationFrame);
  const nextError = () => new Promise(resolve => {
    const observer = new MutationObserver(() => {
      if ($('#error').hidden) return;
      observer.disconnect();
      resolve();
    });
    observer.observe($('#error'), { childList: true });
  });
  const slide = (selector, value) => {
    const input = $(selector);
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const { id } = await chrome.tabs.getCurrent();
  const tab = { id, url: 'https://other.invalid/' };
  let dispatch;
  chrome.runtime.onMessage.addListener = listener => { dispatch = listener; };
  chrome.runtime.getContexts = async () => [{}];
  chrome.tabCapture.getMediaStreamId = async () => 'fixture';
  chrome.tabs.get = async () => tab;
  await import('./service-worker.js');
  let response;
  let remembered;
  let holdReply;
  let rejectPatch = false;
  let graphSettings;
  const volumes = [];
  chrome.runtime.sendMessage = async message => {
    if (rejectPatch && message.type === 'AUDIO_PATCH') return { ok: false, error: 'Edit rejected' };
    if (message.target === 'offscreen') {
      if (message.settings) graphSettings = message.settings;
      return { ok: true, active: true };
    }
    if (message.patch?.volume != null) volumes.push(message.patch.volume);
    const delay = holdReply;
    response = new Promise(resolve => dispatch(message, { tab }, resolve));
    const reply = await response;
    if (delay) await delay;
    if (message.type === 'SET_SITE_MEMORY' && reply.ok) {
      remembered = reply.state.settings.volume;
      await memory.promise;
    }
    if (message.patch?.volume === 0.41) await first.promise;
    if (message.patch?.volume === 0.73) await second.promise;
    return reply;
  };

  $('#power').click();
  await response;
  await frame();
  $('#save-preset').click();
  $('#preset-name').value = 'Latest';
  slide('#volume', 41);
  await frame();
  await response;
  slide('#volume', 50);
  await frame();
  slide('#volume', 60);
  await frame();
  slide('#volume', 73);
  slide('[data-eq="31"]', 7);
  $('#compressor').click();
  slide('#ratio', 8);
  $('#save-preset-form').requestSubmit();
  $('#preset-name').value = 'Next';
  first.resolve();
  await response;
  await frame();
  const pending = [$('#volume').value, $('#volume-value').value, $('[data-eq="31"]').value, $('#ratio').value];
  // The user can close the popup before the last slider reply arrives.
  const committed = (await chrome.storage.local.get('config')).config.userPresets.Latest?.volume;
  const draft = $('#preset-name').value;
  second.resolve();
  await frame();

  slide('[data-eq="31"]', 9);
  $('[data-preset="Flat"]').click();
  await frame();
  const { state } = await chrome.runtime.sendMessage({ type: 'GET_TAB_STATE' });
  const flat = [state.settings.eq[31], state.settings.preset];
  slide('#volume', 52);
  $('#remember').click();
  await response;
  $('#user-preset').value = 'Test';
  $('#user-preset').dispatchEvent(new Event('change'));
  await response;
  await frame();
  memory.resolve();
  await frame();
  const custom = [$('#volume').value, $('#remember').checked];

  const controls = async () => {
    await frame();
    await response;
    await frame();
    const key = 'tab:' + id;
    const { settings } = (await chrome.storage.session.get(key))[key];
    return [settings.muted, settings.bypass, $('#mute').textContent, $('#bypass').ariaPressed];
  };
  const delayed = Promise.withResolvers();
  holdReply = delayed.promise;
  $('#mute').click();
  $('#bypass').click();
  await frame();
  const { settings } = (await response).state;
  const both = [settings.muted, settings.bypass];
  holdReply = null;
  $('#mute').click();
  $('#bypass').click();
  const normal = await controls();
  delayed.resolve();
  await frame();
  $('#mute').click();
  $('#mute').click();
  $('#bypass').click();
  $('#bypass').click();
  const twice = await controls();

  // The earlier success arrives after the newer edit has been rejected.
  const accepted = Promise.withResolvers();
  holdReply = accepted.promise;
  $('#mute').click();
  await frame();
  await response;
  holdReply = null;
  rejectPatch = true;
  const rejectedEdit = nextError();
  $('#bypass').click();
  await rejectedEdit;
  const rejected = await controls();
  accepted.resolve();
  await frame();
  const error = $('#error').textContent;
  rejectPatch = false;
  $('#reset').click();
  $('#bypass').click();
  const reset = await controls();

  // The earlier volume was saved, but its reply has not repainted the popup.
  const saved = Promise.withResolvers();
  holdReply = saved.promise;
  slide('#volume', 64);
  $('#volume').dispatchEvent(new Event('change'));
  await response;
  holdReply = null;
  const write = chrome.storage.session.set;
  chrome.storage.session.set = async () => { throw new Error('Session write failed'); };
  const refusedWrite = nextError();
  slide('#volume', 92);
  $('#mute').click();
  await refusedWrite;
  saved.resolve();
  await frame();
  const { state: reopened } = await chrome.runtime.sendMessage({ type: 'GET_TAB_STATE' });
  const restored = {
    graph: [graphSettings.volume, graphSettings.muted],
    session: [reopened.settings.volume, reopened.settings.muted],
    popup: [$('#volume').value, $('#volume-value').value, $('#mute').textContent, $('#error').hidden],
  };

  const refusedToggle = nextError();
  $('#remember').click();
  await refusedToggle;
  chrome.storage.session.set = write;
  const memoryAfterFailure = [
    $('#remember').checked,
    (await chrome.storage.local.get('config')).config.profiles['other.invalid']?.volume,
  ];

  const writeProfile = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error('Profile write failed'); };
  const refusedProfile = nextError();
  $('[data-preset="Night"]').click();
  await refusedProfile;
  chrome.storage.local.set = writeProfile;
  const profileAfterFailure = [
    graphSettings.preset,
    (await chrome.storage.session.get('tab:' + id))['tab:' + id].settings.preset,
    (await chrome.storage.local.get('config')).config.profiles['other.invalid'].preset,
    $('[data-preset="Night"]').ariaPressed, $('#compressor').checked, $('#remember').checked,
  ];

  const readSession = chrome.storage.session.get;
  chrome.storage.session.get = async key => {
    if (key === null) throw new Error('Session scan failed');
    return readSession(key);
  };
  const removal = await chrome.runtime.sendMessage({ type: 'DELETE_SITE_PROFILE', hostname: 'other.invalid' });
  chrome.storage.session.get = readSession;
  const { state: afterRemoval } = await chrome.runtime.sendMessage({ type: 'GET_TAB_STATE' });
  await frame();
  const scanFailure = {
    ok: removal.ok, saved: (await chrome.storage.local.get('config')).config.profiles['other.invalid']?.volume,
    remembered: afterRemoval.rememberForSite, checked: $('#remember').checked, volume: graphSettings.volume,
  };

  const ending = Promise.withResolvers();
  holdReply = ending.promise;
  $('#bypass').click();
  const { captureId } = (await response).state;
  holdReply = null;
  await chrome.runtime.sendMessage({ type: 'AUDIO_FAILED', tabId: id, captureId });
  await frame();
  ending.resolve();
  await frame();
  const stopped = [$('#power').textContent, $('#mute').disabled, $('#bypass').disabled, $('#bypass').ariaPressed];
  chrome.runtime.sendMessage = send;
  return {
    pending, flat, remembered, volumes, committed, draft, custom,
    both, normal, twice, rejected, error, reset, restored, memoryAfterFailure, profileAfterFailure, scanFailure, stopped,
  };
}

test('real unpacked extension loads and core pages talk to the service worker', { timeout: 20000 }, async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'tab-eq-chromium-'));
  const executable = await browserPath();
  const port = await freePort();
  const xvfbSession = process.platform === 'win32' ? null : await startXvfb();
  const xvfb = xvfbSession?.process;
  const display = xvfbSession?.display;
  if (xvfb) await sleep(250);
  const child = spawn(executable, [
    ...(!xvfb ? ['--headless=new'] : []),
    '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DISPLAY: display } });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  let popup;
  let options;
  try {
    try { await waitForDevTools(port, child); } catch (error) { throw new Error(`${error.message}\nDISPLAY=${display} XVFB_EXIT=${xvfb?.exitCode}\n${stderr}`); }
    const worker = await waitForServiceWorker(port);
    const match = worker.url.match(/^chrome-extension:\/\/([^/]+)\//);
    assert.ok(match, `Could not derive extension ID from ${worker.url}`);
    const extensionId = match[1];

    popup = await newPage(port, `chrome-extension://${extensionId}/popup.html`);
    assert.equal(await evaluate(popup.cdp, 'document.querySelectorAll("[data-eq]").length'), 10);
    assert.equal(await evaluate(popup.cdp, 'document.body.scrollWidth <= 380'), true);
    const popupState = await evaluate(popup.cdp, 'chrome.runtime.sendMessage({type:"GET_TAB_STATE"})');
    assert.equal(popupState.ok, true);

    options = await newPage(port, `chrome-extension://${extensionId}/options.html`);
    const imported = await evaluate(options.cdp, `chrome.runtime.sendMessage({type:'IMPORT_SETTINGS', document:{schemaVersion:1,profiles:{'youtube.com':{volume:0.42},'other.invalid':{volume:0.63}},userPresets:{Test:{volume:0.33}},preferences:{}}})`);
    assert.equal(imported.ok, true);
    const exported = await evaluate(options.cdp, `chrome.runtime.sendMessage({type:'EXPORT_SETTINGS'})`);
    assert.equal(exported.document.profiles['youtube.com'].volume, 0.42);
    assert.equal(exported.document.userPresets.Test.volume, 0.33);

    const oversizedImport = await evaluate(options.cdp, `(() => {
      const file = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'oversized.json');
      file.text = () => { throw new Error('Oversized file was read'); };
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = document.querySelector('#import-file');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change'));
      return document.querySelector('#error').textContent;
    })()`);
    assert.match(oversizedImport, /exceeds the 2 MiB limit/);
    const unchanged = await evaluate(options.cdp, `chrome.runtime.sendMessage({type:'EXPORT_SETTINGS'})`);
    assert.deepEqual(unchanged.document, exported.document);

    const popupTabId = await evaluate(popup.cdp, 'chrome.tabs.getCurrent().then(t => t.id)');
    const optionsTabId = await evaluate(options.cdp, 'chrome.tabs.getCurrent().then(t => t.id)');
    await evaluate(options.cdp, `chrome.storage.session.set({
      'tab:${popupTabId}': {active:false, hostname:'other.invalid', rememberForSite:true, settings:{volume:0.63}},
      'tab:${optionsTabId}': {active:false, hostname:'youtube.com', rememberForSite:true, settings:{volume:0.42}},
    })`);
    await waitForUi(options.cdp, `document.querySelector('#profile-count').textContent === '2'`);
    await evaluate(options.cdp, `document.querySelector('#presets button').focus()`);
    const [saved] = await Promise.all([
      evaluate(popup.cdp, `Promise.all(['Quiet', 'Music'].map(name => chrome.runtime.sendMessage({type:'SAVE_USER_PRESET', name, settings:{volume:0.21}})))`),
      evaluate(options.cdp, `document.querySelector('#profiles .row button').click()`),
    ]);
    for (const reply of saved) assert.equal(reply.ok, true, reply.error);
    await waitForUi(options.cdp, `document.querySelector('#message').textContent === 'Removed other.invalid.'`);
    const persisted = await evaluate(options.cdp, `chrome.runtime.sendMessage({type:'EXPORT_SETTINGS'})`);
    const names = ['Music', 'Quiet', 'Test'];
    assert.deepEqual(Object.keys(persisted.document.profiles), ['youtube.com']);
    assert.deepEqual(Object.keys(persisted.document.userPresets).sort(), names);
    await waitForUi(options.cdp, `document.querySelector('#preset-count').textContent === '3'`);
    await waitForUi(popup.cdp, `document.querySelector('#user-preset').length === 4`);
    assert.deepEqual(await evaluate(options.cdp, `Array.from(document.querySelectorAll('#presets strong'), el => el.textContent)`), names);
    assert.deepEqual(await evaluate(popup.cdp, `Array.from(document.querySelectorAll('#user-preset option'), el => el.value).slice(1)`), names);
    assert.equal(await evaluate(options.cdp, `document.activeElement.closest('.row')?.querySelector('strong').textContent`), 'Test');
    const removed = await evaluate(popup.cdp, `chrome.runtime.sendMessage({type:'GET_TAB_STATE'})`);
    const retained = await evaluate(options.cdp, `chrome.runtime.sendMessage({type:'GET_TAB_STATE'})`);
    assert.equal(removed.state.rememberForSite, false);
    assert.equal(removed.state.settings.volume, 0.63);
    assert.equal(retained.state.rememberForSite, true);
    assert.equal(retained.state.settings.volume, 0.42);
    await popup.cdp.send('Page.bringToFront');
    const mixer = await evaluate(popup.cdp, `(${exerciseMixer})()`);
    await waitForUi(popup.cdp, `document.querySelector('#user-preset').length === 5`);
    const latest = await evaluate(popup.cdp, `chrome.runtime.sendMessage({type:'EXPORT_SETTINGS'}).then(r => r.document.userPresets.Latest)`);
    assert.deepEqual({ ...mixer, saved: [latest.volume, latest.eq[31], latest.compressor.enabled, latest.compressor.ratio] }, {
      pending: ['73', '73%', '7', '8'], saved: [0.73, 7, true, 8], flat: [0, 'Flat'], remembered: 0.52,
      volumes: [0.41, 0.73, 0.52, 1, 0.64, 0.92], committed: 0.73, draft: 'Next', custom: ['33', true],
      both: [true, true], normal: [false, false, 'Mute', 'false'], twice: [false, false, 'Mute', 'false'],
      rejected: [true, false, 'Muted', 'false'], error: 'Edit rejected', reset: [false, true, 'Mute', 'true'],
      restored: { graph: [0.64, false], session: [0.64, false], popup: ['64', '64%', 'Mute', false] },
      memoryAfterFailure: [true, 0.64],
      profileAfterFailure: ['Custom', 'Custom', 'Custom', 'false', false, true],
      scanFailure: { ok: false, saved: 0.64, remembered: true, checked: true, volume: 0.64 },
      stopped: ['Enable', true, true, 'false'],
    });
    assert.deepEqual(popup.errors, []);

    await evaluate(options.cdp, `chrome.tabs.remove(${popupTabId})`);
    popup.cdp.close();
    popup = null;
    for (let i = 0; i < 40; i++) {
      const left = await evaluate(options.cdp, `chrome.storage.session.get('tab:${popupTabId}').then(v => Boolean(v['tab:${popupTabId}']))`);
      if (!left) break;
      await sleep(50);
      if (i === 39) assert.fail('tabs.onRemoved did not clear the tab session key');
    }

    assert.deepEqual(options.errors, []);
    await evaluate(options.cdp, `chrome.runtime.sendMessage({type:'IMPORT_SETTINGS', document:{schemaVersion:1,profiles:{},userPresets:{},preferences:{}}})`);
  } finally {
    if (popup) popup.cdp.close();
    if (options) options.cdp.close();
    child.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(2000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    if (xvfb) xvfb.kill('SIGTERM');
    await sleep(150);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }

  assert.equal(/Failed to load extension|Manifest file is missing or unreadable/i.test(stderr), false, stderr);
});
