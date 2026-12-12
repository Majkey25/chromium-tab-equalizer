import { createAudioGraph } from './lib/audio-engine.js';
import { sanitizeSettings } from './lib/settings.js';

const graphs = new Map();
let audioContext = null;

async function ensureContext() {
  if (!audioContext || audioContext.state === 'closed') audioContext = new AudioContext();
  if (audioContext.state === 'suspended') await audioContext.resume();
  return audioContext;
}

function stopTracks(stream) {
  for (const track of stream.getTracks()) {
    track.onended = null;
    track.stop();
  }
}

async function destroyGraph(tabId, captureId) {
  const record = graphs.get(tabId);
  if (!record || (captureId !== undefined && record.captureId !== captureId)) return;
  graphs.delete(tabId);
  if (record.stream) stopTracks(record.stream);
  record.graph?.destroy();
  if (graphs.size === 0 && audioContext && audioContext.state !== 'closed') {
    const context = audioContext;
    audioContext = null;
    await context.close();
  }
}

async function startGraph(tabId, { captureId, streamId, settings }) {
  await destroyGraph(tabId);
  // Keep the shared context alive while this tab is still acquiring its stream.
  const record = { captureId, stream: null, graph: null };
  graphs.set(tabId, record);
  const context = await ensureContext();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });
  if (graphs.get(tabId) !== record) {
    stopTracks(stream);
    throw new Error('Tab capture was canceled.');
  }
  record.stream = stream;
  const source = context.createMediaStreamSource(stream);
  record.graph = createAudioGraph(context, source, sanitizeSettings(settings));
  for (const track of stream.getTracks()) {
    track.onended = () => {
      destroyGraph(tabId, captureId).finally(() => chrome.runtime.sendMessage({
        type: 'AUDIO_FAILED', tabId, captureId, error: 'Tab audio capture ended. Enable processing again to restart.'
      })).catch(() => {});
    };
  }
}

async function handleMessage(message) {
  const tabId = Number(message.tabId);
  if (!Number.isInteger(tabId)) throw new Error('Invalid tab ID.');
  switch (message.type) {
    case 'AUDIO_START':
      if (!message.streamId) throw new Error('Missing tab capture stream ID.');
      await startGraph(tabId, message);
      break;
    case 'AUDIO_STATUS':
    case 'AUDIO_PATCH':
    case 'AUDIO_REPLACE': {
      const record = graphs.get(tabId);
      const matches = record?.graph && record.captureId === message.captureId;
      const active = Boolean(matches && record.stream.active && record.graph.context.state !== 'closed');
      if (message.type === 'AUDIO_STATUS') {
        if (matches && !active) await destroyGraph(tabId, message.captureId);
        return { ok: true, active };
      }
      if (!active) throw new Error('No live audio graph exists for this tab.');
      record.graph.apply(sanitizeSettings(message.settings));
      break;
    }
    case 'AUDIO_STOP':
      await destroyGraph(tabId, message.captureId);
      break;
    default:
      throw new Error(`Unknown audio message: ${message.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  handleMessage(message)
    .then((response) => sendResponse(response ?? { ok: true }))
    .catch(async (error) => {
      const tabId = Number(message.tabId);
      if (Number.isInteger(tabId)) await destroyGraph(tabId, message.captureId).catch(() => {});
      chrome.runtime.sendMessage({ type: 'AUDIO_FAILED', tabId, captureId: message.captureId, error: error.message }).catch(() => {});
      sendResponse({ ok: false, error: error.message });
    });
  return true;
});
