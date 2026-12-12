import { request, watchConfig } from './lib/client.js';
import { MAX_IMPORT_BYTES } from './lib/settings.js';

const $ = (selector) => document.querySelector(selector);
const profilesEl = $('#profiles');
const presetsEl = $('#presets');
const profileCount = $('#profile-count');
const presetCount = $('#preset-count');
const messageEl = $('#message');
const errorEl = $('#error');
const importFile = $('#import-file');

function setMessage(message = '', error = '') {
  messageEl.textContent = message;
  errorEl.textContent = error;
  errorEl.hidden = !error;
}

function summary(settings) {
  const volume = Math.round((settings.volume ?? 1) * 100);
  return `${settings.preset || 'Custom'} · ${volume}% volume`;
}

function row(title, onDelete) {
  const wrapper = document.createElement('div');
  wrapper.className = 'row';
  const text = document.createElement('div');
  const strong = document.createElement('strong');
  strong.textContent = title;
  text.append(strong, document.createElement('span'));
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Delete';
  button.addEventListener('click', onDelete);
  wrapper.append(text, button);
  return wrapper;
}

function renderList(list, count, records, emptyText, onDelete) {
  const names = Object.keys(records).sort((a, b) => a.localeCompare(b));
  if (count.textContent !== String(names.length)) count.textContent = String(names.length);
  if (!names.length) {
    if (list.querySelector('.empty')) return;
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = emptyText;
    list.replaceChildren(empty);
    return;
  }

  // Keep focus on unchanged rows while other tabs save or remove settings.
  const rows = new Map([...list.children].map(item => [item.querySelector('strong')?.textContent, item]));
  for (const [name, item] of rows) {
    if (name === undefined || !Object.hasOwn(records, name)) item.remove();
  }
  for (const [index, name] of names.entries()) {
    const item = rows.get(name) ?? row(name, () => onDelete(name));
    const subtitle = item.querySelector('span');
    const value = summary(records[name]);
    if (subtitle.textContent !== value) subtitle.textContent = value;
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
  }
}

function render(config) {
  renderList(profilesEl, profileCount, config.profiles, 'No saved site profiles.', async (hostname) => {
    try { await request('DELETE_SITE_PROFILE', { hostname }); setMessage(`Removed ${hostname}.`); }
    catch (error) { setMessage('', error.message); }
  });
  renderList(presetsEl, presetCount, config.userPresets, 'No custom presets yet.', async (name) => {
    try { await request('DELETE_USER_PRESET', { name }); setMessage(`Removed preset ${name}.`); }
    catch (error) { setMessage('', error.message); }
  });
}

$('#export').addEventListener('click', async () => {
  try {
    const documentData = (await request('EXPORT_SETTINGS')).document;
    const blob = new Blob([`${JSON.stringify(documentData, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'chromium-tab-equalizer-settings.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setMessage('Export created.');
  } catch (error) { setMessage('', error.message); }
});

$('#import-button').addEventListener('click', () => importFile.click());
importFile.addEventListener('change', async () => {
  const [file] = importFile.files;
  importFile.value = '';
  if (!file) return;
  try {
    if (file.size > MAX_IMPORT_BYTES) throw new RangeError('The file exceeds the 2 MiB limit.');
    const documentData = JSON.parse(await file.text());
    if (!confirm('Replace all saved site profiles and custom presets with this file?')) return;
    await request('IMPORT_SETTINGS', { document: documentData });
    setMessage('Settings imported.');
  } catch (error) { setMessage('', `Import failed: ${error.message}`); }
});

$('#clear-all').addEventListener('click', async () => {
  if (!confirm('Delete all saved site profiles and custom presets?')) return;
  try {
    await request('IMPORT_SETTINGS', { document: { schemaVersion: 1, profiles: {}, userPresets: {}, preferences: {} } });
    setMessage('Saved data cleared.');
  } catch (error) { setMessage('', error.message); }
});

watchConfig(render).catch((error) => setMessage('', error.message));
