export async function request(type, data = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...data });
  if (!response?.ok) throw new Error(response?.error || 'Extension request failed.');
  return response;
}

export async function watchConfig(render) {
  // A change can arrive before the initial worker reply. Never render an older snapshot over it.
  let changed = false;
  chrome.storage.local.onChanged.addListener(({ config }) => {
    if (!config) return;
    changed = true;
    render(config.newValue ?? { profiles: {}, userPresets: {} });
  });
  const initial = await request('GET_OPTIONS_DATA');
  if (!changed) render(initial.config);
}
