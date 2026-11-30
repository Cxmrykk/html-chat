import { $, setHidden } from '../dom.js';
import { state } from '../../store/state.js';
import { imageModels, videoModels } from '../../services/models.js';

/**
 * The sidebar's connection form, beyond what the user types into it. The
 * Image (and Video) Manipulation switch only means something once such a
 * model is identified, so until then it is not shown. Its checked state is
 * kept while hidden.
 */
export function renderConnectionForm() {
  setHidden($('#cfg-image-gen-label'), !imageModels().length);
  setHidden($('#cfg-video-gen-label'), !videoModels().length);
}

/** Fill the form from the config: at startup, and after settings are imported. */
export function hydrateConnectionForm() {
  const config = state.data.config;
  if ($('#cfg-url')) $('#cfg-url').value = config.url;
  if ($('#cfg-key')) $('#cfg-key').value = config.key;
  if ($('#cfg-js-exec')) $('#cfg-js-exec').checked = Boolean(config.jsExecution);
  if ($('#cfg-image-gen')) $('#cfg-image-gen').checked = Boolean(config.imageGeneration);
  if ($('#cfg-video-gen')) $('#cfg-video-gen').checked = Boolean(config.videoGeneration);
  renderConnectionForm();
}
