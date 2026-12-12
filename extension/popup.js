import { request, watchConfig } from './lib/client.js';
import { cloneDefaultSettings, EQ_BANDS } from './lib/settings.js';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const elements = {
  hostname: $('#hostname'), status: $('#status'), error: $('#error'), power: $('#power'), mute: $('#mute'),
  volume: $('#volume'), volumeValue: $('#volume-value'), preamp: $('#preamp'), preampValue: $('#preamp-value'),
  balance: $('#balance'), balanceValue: $('#balance-value'), mono: $('#mono'), compressor: $('#compressor'),
  threshold: $('#threshold'), thresholdValue: $('#threshold-value'), ratio: $('#ratio'), ratioValue: $('#ratio-value'),
  limiter: $('#limiter'), remember: $('#remember'), rememberHost: $('#remember-host'), bypass: $('#bypass'), reset: $('#reset'),
  options: $('#options'), compressorControls: $('#compressor-controls'), userPreset: $('#user-preset'), savePreset: $('#save-preset'),
  savePresetForm: $('#save-preset-form'), presetName: $('#preset-name'),
};

let state = null;
let rendering = false;
let pendingPatch = null;
let patchFrame = null;
let lastUpdate = null;

function renderSavedSettings({ profiles, userPresets }) {
  if (state?.rememberForSite && !Object.hasOwn(profiles, state.hostname)) {
    state.rememberForSite = false;
    elements.remember.checked = false;
  }
  const select = elements.userPreset;
  const names = Object.keys(userPresets).sort((a, b) => a.localeCompare(b));
  if (select.length === names.length + 1 && names.every((name, i) => select.options[i + 1].value === name)) return;
  const current = select.value;
  select.replaceChildren(new Option('Custom presets', ''));
  for (const name of names) select.append(new Option(name, name));
  if (Object.hasOwn(userPresets, current)) select.value = current;
}

function showError(message = '') {
  elements.error.hidden = !message;
  elements.error.textContent = message;
}

function setControlsDisabled(disabled) {
  for (const control of $$('input, button[data-preset], #mute, #bypass, #reset, [data-reset-section]')) control.disabled = disabled;
  elements.power.disabled = false;
  elements.options.disabled = false;
  elements.remember.disabled = disabled;
}

function formatDb(value) {
  const number = Number(value);
  return `${number > 0 ? '+' : ''}${number.toFixed(number % 1 ? 1 : 0)} dB`;
}

function renderToggles(s) {
  elements.mute.setAttribute('aria-pressed', String(s.muted));
  elements.mute.textContent = s.muted ? 'Muted' : 'Mute';
  elements.bypass.setAttribute('aria-pressed', String(s.bypass));
}

function render(next) {
  state = next;
  rendering = true;
  showError(next.error || '');
  elements.hostname.textContent = next.hostname || 'Current tab';
  elements.rememberHost.textContent = next.hostname || '';
  elements.status.textContent = next.active ? 'Audio processing active for this tab.' : 'Not active for this tab.';
  elements.power.textContent = next.active ? 'Disable' : 'Enable';
  elements.power.setAttribute('aria-pressed', String(next.active));

  const s = next.settings;
  elements.volume.value = Math.round(s.volume * 100);
  elements.volumeValue.value = `${Math.round(s.volume * 100)}%`;
  elements.preamp.value = s.preamp;
  elements.preampValue.value = formatDb(s.preamp);
  elements.balance.value = Math.round(s.balance * 100);
  elements.balanceValue.value = s.balance === 0 ? 'Center' : `${Math.abs(Math.round(s.balance * 100))}% ${s.balance < 0 ? 'L' : 'R'}`;
  elements.mono.checked = s.mono;
  elements.compressor.checked = s.compressor.enabled;
  elements.threshold.value = s.compressor.threshold;
  elements.thresholdValue.value = formatDb(s.compressor.threshold);
  elements.ratio.value = s.compressor.ratio;
  elements.ratioValue.value = `${s.compressor.ratio}:1`;
  elements.limiter.checked = s.limiter;
  renderToggles(s);
  elements.remember.checked = next.rememberForSite;
  elements.compressorControls.hidden = !s.compressor.enabled;
  for (const hz of EQ_BANDS) {
    const input = $(`[data-eq="${hz}"]`);
    input.value = s.eq[hz];
    input.title = formatDb(s.eq[hz]);
  }
  for (const button of $$('[data-preset]')) button.setAttribute('aria-pressed', String(button.dataset.preset === s.preset));
  setControlsDisabled(!next.active);
  rendering = false;
}

function resetSection(section) {
  const defaults = cloneDefaultSettings();
  const resetters = {
    level: () => schedulePatch({ volume: defaults.volume, preamp: defaults.preamp, muted: defaults.muted, preset: 'Custom' }),
    eq: () => schedulePatch({ eq: { ...defaults.eq }, preset: defaults.preset }),
    advanced: () => schedulePatch({ balance: defaults.balance, mono: defaults.mono, compressor: { ...defaults.compressor }, limiter: defaults.limiter, preset: 'Custom' }),
  };
  resetters[section]?.();
}

function takePatch() {
  if (patchFrame != null) cancelAnimationFrame(patchFrame);
  patchFrame = null;
  const patch = pendingPatch;
  pendingPatch = null;
  return patch;
}

function flushPatch() {
  if (pendingPatch) updateTab('PATCH_TAB_SETTINGS', { patch: takePatch() });
}

function requestTab(type, data) {
  const { tabId, hostname, captureId } = state;
  return request(type, { ...data, origin: { tabId, hostname, captureId } });
}

// The worker serializes tab edits. Only the newest reply can repaint the mixer.
async function updateTab(type, data) {
  if (!state?.active) return;
  const update = requestTab(type, data);
  lastUpdate = update;
  try {
    const response = await update;
    if (update === lastUpdate && !pendingPatch) render(response.state);
  } catch (error) {
    if (update === lastUpdate && !pendingPatch) {
      // An earlier edit may have succeeded while its reply is still in flight.
      const { state: current } = await request('GET_TAB_STATE').catch(() => ({}));
      const sameCapture = current && current.tabId === state.tabId && current.captureId === state.captureId;
      if (sameCapture && update === lastUpdate && !pendingPatch) render(current);
    }
    if (update === lastUpdate) showError(error.message);
  } finally {
    if (update === lastUpdate) {
      lastUpdate = null;
      flushPatch();
    }
  }
}

function schedulePatch(patch) {
  if (rendering || !state?.active) return;
  pendingPatch = {
    ...(pendingPatch ?? {}),
    ...patch,
    eq: { ...(pendingPatch?.eq ?? {}), ...(patch.eq ?? {}) },
    compressor: { ...(pendingPatch?.compressor ?? {}), ...(patch.compressor ?? {}) },
  };
  if (!lastUpdate && patchFrame == null) patchFrame = requestAnimationFrame(flushPatch);
}

for (const input of $$('input[type="range"]')) input.addEventListener('change', flushPatch);
window.addEventListener('pagehide', flushPatch);

chrome.storage.session.onChanged.addListener((changes) => {
  if (!state?.active) return;
  const { oldValue, newValue: next } = changes[`tab:${state.tabId}`] ?? {};
  if (!next || next.captureId !== state.captureId) return;
  if (!next.active || next.hostname !== state.hostname) {
    takePatch();
    lastUpdate = null;
    render(next);
  } else if (oldValue?.settings.muted !== next.settings.muted || oldValue?.settings.bypass !== next.settings.bypass) {
    // A newer edit may fail before the popup receives this successful edit's reply.
    renderToggles(next.settings);
  }
});

elements.power.addEventListener('click', async () => {
  showError();
  flushPatch();
  lastUpdate = null;
  setControlsDisabled(true);
  elements.power.disabled = true;
  try {
    const response = await request(state?.active ? 'STOP_TAB' : 'START_TAB');
    render(response.state);
  } catch (error) {
    showError(error.message);
  } finally {
    setControlsDisabled(!state?.active);
  }
});

elements.volume.addEventListener('input', () => {
  elements.volumeValue.value = `${elements.volume.value}%`;
  schedulePatch({ volume: Number(elements.volume.value) / 100, preset: 'Custom' });
});
elements.preamp.addEventListener('input', () => {
  elements.preampValue.value = formatDb(elements.preamp.value);
  schedulePatch({ preamp: Number(elements.preamp.value), preset: 'Custom' });
});
elements.balance.addEventListener('input', () => {
  const value = Number(elements.balance.value) / 100;
  elements.balanceValue.value = value === 0 ? 'Center' : `${Math.abs(Math.round(value * 100))}% ${value < 0 ? 'L' : 'R'}`;
  schedulePatch({ balance: value, preset: 'Custom' });
});
for (const input of $$('[data-eq]')) input.addEventListener('input', () => {
  input.title = formatDb(input.value);
  schedulePatch({ eq: { [input.dataset.eq]: Number(input.value) }, preset: 'Custom' });
});
elements.mono.addEventListener('change', () => schedulePatch({ mono: elements.mono.checked, preset: 'Custom' }));
elements.compressor.addEventListener('change', () => {
  elements.compressorControls.hidden = !elements.compressor.checked;
  schedulePatch({ compressor: { enabled: elements.compressor.checked }, preset: 'Custom' });
});
elements.threshold.addEventListener('input', () => {
  elements.thresholdValue.value = formatDb(elements.threshold.value);
  schedulePatch({ compressor: { threshold: Number(elements.threshold.value) }, preset: 'Custom' });
});
elements.ratio.addEventListener('input', () => {
  elements.ratioValue.value = `${elements.ratio.value}:1`;
  schedulePatch({ compressor: { ratio: Number(elements.ratio.value) }, preset: 'Custom' });
});
elements.limiter.addEventListener('change', () => schedulePatch({ limiter: elements.limiter.checked, preset: 'Custom' }));

function toggleSetting(toggle) {
  updateTab('PATCH_TAB_SETTINGS', { patch: takePatch(), toggle });
}

elements.mute.addEventListener('click', () => toggleSetting('muted'));
elements.bypass.addEventListener('click', () => toggleSetting('bypass'));

function applyPreset(name) {
  flushPatch();
  updateTab('APPLY_PRESET', { name });
}

for (const button of $$('[data-preset]')) button.addEventListener('click', () => {
  applyPreset(button.dataset.preset);
});

for (const button of $$('[data-reset-section]')) button.addEventListener('click', (event) => {
  event.preventDefault();
  resetSection(button.dataset.resetSection);
});

elements.remember.addEventListener('change', () => {
  flushPatch();
  updateTab('SET_SITE_MEMORY', { enabled: elements.remember.checked });
});

elements.reset.addEventListener('click', () => {
  const defaults = cloneDefaultSettings();
  defaults.enabled = true;
  schedulePatch(defaults);
});

elements.userPreset.addEventListener('change', () => {
  if (!elements.userPreset.value) return;
  applyPreset(elements.userPreset.value);
  elements.userPreset.value = '';
});

elements.savePreset.addEventListener('click', () => {
  elements.savePresetForm.hidden = false;
  elements.presetName.focus();
});
elements.savePresetForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = elements.presetName.value.trim();
  if (!name || !state?.active) return;
  try {
    flushPatch();
    await requestTab('SAVE_TAB_PRESET', { name });
    if (elements.presetName.value.trim() !== name) return;
    elements.presetName.value = '';
    elements.savePresetForm.hidden = true;
  } catch (error) { showError(error.message); }
});

elements.options.addEventListener('click', () => chrome.runtime.openOptionsPage());

const initialState = request('GET_TAB_STATE')
  .then((response) => render(response.state))
  .catch((error) => {
    const defaults = cloneDefaultSettings();
    render({ active: false, hostname: '', rememberForSite: false, settings: defaults, error: error.message });
  });

watchConfig(renderSavedSettings).catch(async (error) => {
  await initialState;
  showError(error.message);
});
