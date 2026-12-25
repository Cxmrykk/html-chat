import '../vendor/styles.js';
import { state, setSession, flushPersistence } from '../store/state.js';
import * as configRepo from '../data/config-repo.js';
import * as chatsRepo from '../data/chats-repo.js';
import * as prefsRepo from '../data/prefs-repo.js';
import { purgeRetiredData } from '../data/retired-repo.js';
import { ensureActiveModel, refreshModels } from '../services/models.js';
import { purgeOldChats } from '../services/conversation.js';
import { warmTypesetter } from '../services/typesetter.js';
import { syncVideoFrames } from '../services/video-frames.js';
import { recoverVideoJobs } from '../services/tools/videos.js';
import { installBindings, renderAll } from '../ui/bindings.js';
import { hydrateConnectionForm } from '../ui/components/connection-form.js';
import { installEventHandlers } from './events.js';
import { installShortcuts } from './shortcuts.js';

/** Bootstrap: load, wire, render. Nothing else belongs here. */

/** How often Auto-Purge looks again while the page stays open. */
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

function purgeQuietly(options) {
  return purgeOldChats(options).catch((error) => console.error('Auto-Purge failed:', error));
}

/** Everything is saved a moment after it changes; whatever is still waiting goes now. */
function installPersistenceFlush() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersistence();
  });
  window.addEventListener('pagehide', () => {
    flushPersistence();
  });
}

async function init() {
  // Starts while storage is being read, so it is ready for the first chat.
  warmTypesetter();

  const [config, chats, prefs] = await Promise.all([
    configRepo.loadConfig(),
    chatsRepo.loadChats(),
    prefsRepo.loadPrefs(),
  ]);

  state.data.config = config;
  state.data.chats = chats.sort((a, b) => Number(b.id) - Number(a.id));
  state.data.currentChatId =
    prefs.currentChatId || (state.data.chats.length ? state.data.chats[0].id : null);

  // Before the purge, which may save the preferences.
  setSession(
    {
      sidebarHidden: prefs.sidebarHidden,
      chatHidden: prefs.chatHidden,
      promptHeight: prefs.promptHeight,
      theme: prefs.theme,
    },
    { silent: true },
  );

  // Before anything renders: a chat left open long ago is purged like any other.
  await purgeQuietly({ keepCurrent: false });

  hydrateConnectionForm();
  // The cached list (or legacy migration) may already point somewhere stale.
  ensureActiveModel();
  installPersistenceFlush();
  installBindings();
  installEventHandlers();
  installShortcuts();
  renderAll();
  // Not awaited: the cached model list renders immediately, this refines it.
  refreshModels();
  // Not awaited: nothing reads the retired records, they only take up space.
  purgeRetiredData().catch((error) => console.error('Could not remove retired data:', error));
  // Not awaited: the open chat's video frames, and videos a reload cut off.
  syncVideoFrames().catch((error) => console.error('Could not extract video frames:', error));
  recoverVideoJobs().catch((error) => console.error('Could not recover video jobs:', error));
  setInterval(() => purgeQuietly(), PURGE_INTERVAL_MS);
}

init();
