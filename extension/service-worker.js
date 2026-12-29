import {
  BUILT_IN_PRESETS,
  applyPreset,
  applyUserPreset,
  cloneDefaultSettings,
  sanitizeConfig,
  sanitizeSettings,
  validateImportDocument,
} from './lib/settings.js';
import { normalizeHostname, resolveNavigationSettings } from './lib/profile-resolution.js';

const LOCAL_KEY = 'config';
const SESSION_PREFIX = 'tab:';
let offscreenPromise = null;
const navigationUpdates = new Map();
const tasks = new Map();

function queueTask(key, update, type) {
  const previous = tasks.get(key);
  const ready = previous?.task ?? Promise.resolve();
  // Saving depends on the preceding mixer edit, but not on an earlier save.
  const savingEdit = type === 'SAVE_TAB_PRESET' && ['PATCH_TAB_SETTINGS', 'APPLY_PRESET'].includes(previous?.type);
  const task = (savingEdit ? ready : ready.catch(() => {})).then(update);
  tasks.set(key, { task, type });
  const cleanup = () => { if (tasks.get(key)?.task === task) tasks.delete(key); };
  task.then(cleanup, cleanup);
  return task;
}

function sessionKey(tabId) {
  return `${SESSION_PREFIX}${tabId}`;
}

function isSupportedUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function readConfig() {
  const stored = await chrome.storage.local.get(LOCAL_KEY);
  const config = stored[LOCAL_KEY];
  if (!config || config.schemaVersion !== 1) {
    return { schemaVersion: 1, profiles: {}, userPresets: {}, preferences: {} };
  }
  return sanitizeConfig(config);
}

// All tabs share one storage key. Queue the read as well as the write.
function writeConfig(build, { mayRemoveProfiles = false } = {}) {
  return queueTask(LOCAL_KEY, async () => {
    // Scan before the final hostname check and commit so a failed scan cannot reject a saved change.
    const sessions = mayRemoveProfiles ? await readSessions() : null;
    const config = await build();
    if (!config) return config;
    await chrome.storage.local.set({ [LOCAL_KEY]: config });
    if (sessions) forgetMissingProfiles(config, sessions);
    return config;
  });
}

function updateConfig(edit, options) {
  return writeConfig(async () => {
    const config = await readConfig();
    await edit(config);
    return config;
  }, options);
}

async function readTabState(tabId) {
  return (await chrome.storage.session.get(sessionKey(tabId)))[sessionKey(tabId)] ?? null;
}

async function writeTabState(tabId, state) {
  await chrome.storage.session.set({ [sessionKey(tabId)]: state });
  return state;
}

async function clearTabState(tabId) {
  await chrome.storage.session.remove(sessionKey(tabId));
}

async function readSessions() {
  try {
    return await chrome.storage.session.get(null);
  } catch {
    throw new Error('Could not check tab settings. Try again.');
  }
}

function forgetMissingProfiles(config, sessions) {
  for (const [key, state] of Object.entries(sessions)) {
    if (!key.startsWith(SESSION_PREFIX) || !state?.rememberForSite || Object.hasOwn(config.profiles, state.hostname)) continue;
    const tabId = Number(key.slice(SESSION_PREFIX.length));
    // Queue behind in-flight tab work without waiting for a tab that may itself be saving.
    queueTask(tabId, async () => {
      const current = await readTabState(tabId);
      if (!current?.rememberForSite || current.hostname !== state.hostname) return;
      const latest = await readConfig();
      if (!Object.hasOwn(latest.profiles, current.hostname)) {
        await writeTabState(tabId, { ...current, rememberForSite: false });
      }
    }).catch(() => {});
  }
}

async function getActiveTab(sender) {
  if (sender?.tab?.id != null) return sender.tab;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab is available.');
  return tab;
}

async function hasOffscreen() {
  const url = chrome.runtime.getURL('offscreen.html');
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [url],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!offscreenPromise) {
    offscreenPromise = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Process explicitly captured tab audio with the Web Audio API.',
    }).finally(() => { offscreenPromise = null; });
  }
  await offscreenPromise;
}

async function sendOffscreen(message) {
  if (message.type === 'AUDIO_START') await ensureOffscreen();
  const response = await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
  if (!response?.ok) throw new Error(response?.error || 'Audio engine did not accept the request.');
  return response;
}

function mergeSettings(current, patch) {
  return sanitizeSettings({
    ...current,
    ...patch,
    eq: { ...current.eq, ...(patch?.eq ?? {}) },
    compressor: { ...current.compressor, ...(patch?.compressor ?? {}) },
  });
}

function inactiveState(tab, config, error = null) {
  let hostname = '';
  let settings = cloneDefaultSettings();
  let rememberForSite = false;
  if (isSupportedUrl(tab?.url)) {
    hostname = normalizeHostname(tab.url);
    if (Object.hasOwn(config.profiles, hostname)) {
      settings = sanitizeSettings(config.profiles[hostname]);
      rememberForSite = true;
    }
  }
  settings.enabled = false;
  return { tabId: tab?.id ?? null, active: false, url: tab?.url ?? '', hostname, settings, rememberForSite, error };
}

function markStopped(tabId, state, error = 'Tab audio capture ended. Enable processing again to restart.') {
  const settings = sanitizeSettings({ ...state.settings, enabled: false });
  return writeTabState(tabId, { ...state, active: false, settings, error });
}

async function reconcileCapture(tabId, state) {
  try {
    const status = await sendOffscreen({ type: 'AUDIO_STATUS', tabId, captureId: state.captureId });
    if (status.active) return state;
  } catch {
    // A lost reply alone does not prove a running capture has ended.
    if (await hasOffscreen()) throw new Error('Could not verify tab audio. Reopen the popup.');
  }
  return markStopped(tabId, state);
}

async function getTabState(tab) {
  const state = await readTabState(tab.id);
  if (state?.active) return reconcileCapture(tab.id, state);
  const config = await readConfig();
  return state ?? inactiveState(tab, config);
}

async function startTab(tab) {
  if (!isSupportedUrl(tab.url)) throw new Error('This page cannot be captured. Open a normal http(s) tab.');

  let existing = await readTabState(tab.id);
  if (existing?.active) {
    existing = await reconcileCapture(tab.id, existing);
    if (existing.active) return existing;
  }

  // Keep the capture grant as close as possible to the explicit popup click.
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  const config = await readConfig();
  const resolved = resolveNavigationSettings({ url: tab.url, profiles: config.profiles, temporaryAfterNavigation: existing });
  const settings = sanitizeSettings({ ...resolved.settings, enabled: true });
  const captureId = crypto.randomUUID();
  const state = {
    tabId: tab.id,
    captureId,
    active: true,
    url: tab.url,
    hostname: resolved.hostname,
    settings,
    rememberForSite: resolved.source === 'site',
    error: null,
  };

  try {
    await sendOffscreen({ type: 'AUDIO_START', tabId: tab.id, captureId, streamId, settings });
    return await writeTabState(tab.id, state);
  } catch (error) {
    await stopAudio(tab.id, captureId);
    throw new Error(`Could not start tab audio processing: ${error.message}`);
  }
}

async function stopAudio(tabId, captureId) {
  try {
    if (await hasOffscreen()) await chrome.runtime.sendMessage({ target: 'offscreen', type: 'AUDIO_STOP', tabId, captureId });
  } catch {
    // Cleanup still continues even when the offscreen document is already gone.
  }
}

async function stopTab(tabId) {
  await stopAudio(tabId);
  await clearTabState(tabId);
}

async function readMixerState(tabId, origin) {
  const state = await readTabState(tabId);
  if (!state?.active) throw new Error('Enable processing for this tab first.');
  if (origin?.captureId !== undefined && origin.captureId !== state.captureId) {
    throw new Error('Tab audio was restarted. Reopen the popup before making changes.');
  }
  return state;
}

async function patchTab(tab, state, patch, toggle) {
  await requireCurrentHostname(tab.id, state.hostname);
  const settings = mergeSettings(state.settings, patch);
  // Resolve each click in the tab queue, after any pending slider or reset edits.
  if (toggle !== undefined) {
    if (toggle !== 'muted' && toggle !== 'bypass') throw new Error('Invalid audio toggle.');
    settings[toggle] = !settings[toggle];
  }
  settings.enabled = true;
  const next = { ...state, settings, error: null };
  try {
    await sendOffscreen({ type: 'AUDIO_PATCH', tabId: tab.id, captureId: state.captureId, settings });
  } catch (error) {
    const current = await reconcileCapture(tab.id, state);
    throw new Error(current.error || error.message);
  }
  let sessionWritten = false;
  try {
    await writeTabState(tab.id, next);
    sessionWritten = true;
    if (next.rememberForSite && next.hostname) {
      const saved = await writeConfig(async () => {
        const config = await readConfig();
        await requireCurrentHostname(tab.id, next.hostname);
        // Only an explicit opt-in can recreate a profile removed while the patch was in flight.
        if (!Object.hasOwn(config.profiles, next.hostname)) return null;
        config.profiles[next.hostname] = settings;
        return config;
      });
      if (!saved) return await writeTabState(tab.id, { ...next, rememberForSite: false });
    }
    return next;
  } catch (error) {
    // The next queued edit must start from the last committed mix.
    try {
      await sendOffscreen({ type: 'AUDIO_REPLACE', tabId: tab.id, captureId: state.captureId, settings: state.settings });
      if (sessionWritten) await writeTabState(tab.id, state);
    } catch {
      await stopAudio(tab.id, state.captureId);
      const stopped = await markStopped(tab.id, state);
      throw new Error(stopped.error);
    }
    if (sessionWritten) throw error;
    throw new Error('Could not save the change for this tab. Try again.');
  }
}

async function setSiteMemory(tab, state, enabled) {
  if (!state.hostname) throw new Error('Enable processing on a normal website first.');
  await requireCurrentHostname(tab.id, state.hostname);
  const current = await reconcileCapture(tab.id, state);
  if (!current.active) throw new Error(current.error);
  // Stage the choice in this tab's queue before publishing a profile change to other tabs.
  const next = { ...state, rememberForSite: enabled };
  await writeTabState(tab.id, next);
  try {
    await updateConfig(async (config) => {
      await requireCurrentHostname(tab.id, state.hostname);
      if (enabled) config.profiles = { ...config.profiles, [state.hostname]: sanitizeSettings(state.settings) };
      else delete config.profiles[state.hostname];
    }, { mayRemoveProfiles: !enabled });
  } catch (error) {
    await writeTabState(tab.id, state);
    throw error;
  }
  return next;
}

async function requireCurrentHostname(tabId, hostname, origin) {
  const current = await chrome.tabs.get(tabId);
  const stalePopup = origin && (origin.tabId !== tabId || origin.hostname !== hostname);
  if (stalePopup || !isSupportedUrl(current.url) || normalizeHostname(current.url) !== hostname) {
    throw new Error('The tab navigated. Reopen the popup before changing site settings.');
  }
}

async function applyNamedPreset(tab, state, name) {
  if (Object.hasOwn(BUILT_IN_PRESETS, name)) {
    // Fail before changing audio if the saved site config cannot be read.
    if (state.rememberForSite) await readConfig();
    return patchTab(tab, state, applyPreset(name, state.settings));
  }
  const { userPresets } = await readConfig();
  if (!Object.hasOwn(userPresets, name)) throw new Error(`Preset not found: ${name}`);
  return patchTab(tab, state, applyUserPreset(name, userPresets[name], state.settings));
}

async function saveUserPreset(name, settings) {
  const cleanName = String(name ?? '').trim().slice(0, 80);
  if (!cleanName) throw new Error('Preset name is required.');
  if (Object.hasOwn(BUILT_IN_PRESETS, cleanName)) throw new Error('Choose a name different from a built-in preset.');
  const snapshot = sanitizeSettings(settings);
  snapshot.enabled = false;
  snapshot.muted = false;
  snapshot.bypass = false;
  snapshot.preset = cleanName;
  return updateConfig((config) => { config.userPresets = { ...config.userPresets, [cleanName]: snapshot }; });
}

async function handleMessage(message, sender) {
  if (!message || message.target === 'offscreen') return undefined;
  if (message.type === 'AUDIO_FAILED') {
    const tabId = Number(message.tabId);
    return queueTask(tabId, async () => {
      const previous = await readTabState(tabId);
      if (previous?.active && previous.captureId === message.captureId) {
        await markStopped(tabId, previous, String(message.error || 'Audio processing stopped.'));
      }
      return { ok: true };
    });
  }

  const mixerAction = ['PATCH_TAB_SETTINGS', 'SET_SITE_MEMORY', 'APPLY_PRESET', 'SAVE_TAB_PRESET'].includes(message.type);
  const needsTab = mixerAction || ['GET_TAB_STATE', 'START_TAB', 'STOP_TAB'].includes(message.type);
  // Queue popup edits before asynchronous tab lookups can reorder them. The
  // browser still supplies the target, and it must match the popup's origin.
  const originId = mixerAction && Number.isInteger(message.origin?.tabId) ? message.origin.tabId : null;
  const initialTab = needsTab && originId === null ? { ...await getActiveTab(sender) } : null;
  if (needsTab) return queueTask(originId ?? initialTab.id, async () => {
    const tab = initialTab ?? { ...await getActiveTab(sender) };
    if (!['GET_TAB_STATE', 'STOP_TAB'].includes(message.type)) {
      if (!isSupportedUrl(tab.url)) throw new Error('This page cannot be captured. Open a normal http(s) tab.');
      await requireCurrentHostname(tab.id, normalizeHostname(tab.url), message.origin);
    }
    const state = mixerAction ? await readMixerState(tab.id, message.origin) : null;
    switch (message.type) {
      case 'GET_TAB_STATE':
        return { ok: true, state: await getTabState(tab) };
      case 'START_TAB':
        return { ok: true, state: await startTab(tab) };
      case 'STOP_TAB':
        await stopTab(tab.id);
        return { ok: true, state: await getTabState(tab) };
      case 'PATCH_TAB_SETTINGS':
        return { ok: true, state: await patchTab(tab, state, message.patch ?? {}, message.toggle) };
      case 'SET_SITE_MEMORY':
        return { ok: true, state: await setSiteMemory(tab, state, Boolean(message.enabled)) };
      case 'APPLY_PRESET':
        return { ok: true, state: await applyNamedPreset(tab, state, String(message.name ?? '')) };
      case 'SAVE_TAB_PRESET': {
        // Snapshot behind earlier edits, even if the popup closes before their replies.
        await requireCurrentHostname(tab.id, state.hostname);
        return { ok: true, config: await saveUserPreset(message.name, state.settings) };
      }
    }
  }, message.type);

  switch (message.type) {
    case 'GET_OPTIONS_DATA':
      return { ok: true, config: await readConfig() };
    case 'SAVE_USER_PRESET':
      return { ok: true, config: await saveUserPreset(message.name, message.settings) };
    case 'DELETE_USER_PRESET':
      return { ok: true, config: await updateConfig(({ userPresets }) => { delete userPresets[String(message.name ?? '')]; }) };
    case 'DELETE_SITE_PROFILE': {
      const config = await updateConfig(({ profiles }) => {
        delete profiles[String(message.hostname ?? '')];
      }, { mayRemoveProfiles: true });
      return { ok: true, config };
    }
    case 'IMPORT_SETTINGS': {
      const config = validateImportDocument(message.document);
      await writeConfig(() => config, { mayRemoveProfiles: true });
      return { ok: true, config };
    }
    case 'EXPORT_SETTINGS':
      return { ok: true, document: await readConfig() };
    default:
      throw new Error(`Unknown message type: ${message.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false;
  handleMessage(message, sender)
    .then((response) => { if (response !== undefined) sendResponse(response); })
    .catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

chrome.tabCapture.onStatusChanged.addListener(({ tabId, status }) => {
  if (status !== 'stopped' && status !== 'error') return;
  // Chromium reports only the tab ID, so a delayed event may refer to an older capture.
  queueTask(tabId, async () => {
    const state = await readTabState(tabId);
    if (state?.active) await reconcileCapture(tabId, state);
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  queueNavigation(tabId, null);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  queueNavigation(tabId, changeInfo.url);
});

function queueNavigation(tabId, url) {
  const pending = navigationUpdates.get(tabId);
  if (pending) {
    if (pending.url !== null) pending.url = url;
    return;
  }
  const update = { url };
  navigationUpdates.set(tabId, update);
  queueTask(tabId, async () => {
    try {
      while (update.url !== undefined) {
        const nextUrl = update.url;
        update.url = undefined;
        const task = nextUrl === null ? stopTab(tabId) : updateNavigation(tabId, nextUrl);
        await task.catch(() => {});
      }
    } finally {
      navigationUpdates.delete(tabId);
    }
  }).catch(() => {});
}

async function updateNavigation(tabId, url) {
  const state = await readTabState(tabId);
  if (!state) return;
  if (!isSupportedUrl(url)) {
    await stopTab(tabId);
    return;
  }
  if (normalizeHostname(url) === state.hostname) {
    await writeTabState(tabId, { ...state, url });
    return;
  }
  if (!state.active) {
    await clearTabState(tabId);
    return;
  }
  const config = await readConfig();
  const resolved = resolveNavigationSettings({ url, profiles: config.profiles, temporaryAfterNavigation: null });
  const settings = sanitizeSettings({ ...resolved.settings, enabled: true });
  const next = {
    ...state,
    url,
    hostname: resolved.hostname,
    settings,
    rememberForSite: resolved.source === 'site',
    error: null,
  };
  try {
    await sendOffscreen({ type: 'AUDIO_REPLACE', tabId, captureId: state.captureId, settings });
    await writeTabState(tabId, next);
  } catch {
    await stopAudio(tabId, state.captureId);
    await markStopped(tabId, next);
  }
}
