/**
 * Videos API client, as OpenAI specifies it:
 *
 *   POST /videos               create a job (multipart: model, prompt, seconds,
 *                              size, input_reference)
 *   GET  /videos/{id}          the job: status (queued, in_progress,
 *                              completed, failed), progress, error
 *   GET  /videos/{id}/content  the finished video
 *   POST /videos/{id}/remix    a new job from a finished one (JSON: prompt)
 *
 * Every call resolves with the job object, except the content, which
 * resolves with a Blob. Takes config explicitly; touches no state.
 */

function baseOf(config) {
  return (config.url || '').trim().replace(/\/+$/, '');
}

function authHeaders(config) {
  // Local servers need no key, and some reject an empty Bearer token.
  return config.key ? { Authorization: `Bearer ${config.key}` } : {};
}

async function failureOf(response) {
  const detail = await response.json().catch(() => ({}));
  const message =
    detail.error?.message ||
    (typeof detail.error === 'string' ? detail.error : '') ||
    (typeof detail.detail === 'string' ? detail.detail : '');
  return new Error(message || `HTTP ${response.status}`);
}

function jobOf(payload) {
  if (!payload || typeof payload.id !== 'string' || !payload.id) {
    throw new Error('The server answered without a video job id.');
  }
  return payload;
}

function videoUrl(config, id, suffix = '') {
  return `${baseOf(config)}/videos/${encodeURIComponent(id)}${suffix}`;
}

/**
 * Start a job. `params` are extra form fields (`seconds`, `size`);
 * `reference` (`{ blob, name }`) is the image the video starts from.
 */
export async function requestVideoCreate({ config, model, prompt, params = {}, reference = null, signal }) {
  const form = new FormData();
  form.append('model', model);
  form.append('prompt', prompt);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    form.append(key, String(value));
  }
  if (reference) form.append('input_reference', reference.blob, reference.name || 'reference.png');

  const response = await fetch(`${baseOf(config)}/videos`, {
    method: 'POST',
    // No Content-Type: the browser sets the multipart boundary itself.
    headers: authHeaders(config),
    body: form,
    signal,
  });
  if (!response.ok) throw await failureOf(response);
  return jobOf(await response.json());
}

/** Start a job that remixes the finished video of job `id`. */
export async function requestVideoRemix({ config, id, prompt, signal }) {
  const response = await fetch(videoUrl(config, id, '/remix'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(config) },
    body: JSON.stringify({ prompt }),
    signal,
  });
  if (!response.ok) throw await failureOf(response);
  return jobOf(await response.json());
}

/** Where job `id` stands. */
export async function requestVideoStatus({ config, id, signal }) {
  const response = await fetch(videoUrl(config, id), { headers: authHeaders(config), signal });
  if (!response.ok) throw await failureOf(response);
  return jobOf(await response.json());
}

/** The finished video of job `id`. */
export async function requestVideoContent({ config, id, signal }) {
  const response = await fetch(videoUrl(config, id, '/content'), {
    headers: authHeaders(config),
    signal,
  });
  if (!response.ok) throw await failureOf(response);
  const blob = await response.blob();
  return blob.type.startsWith('video/') ? blob : new Blob([blob], { type: 'video/mp4' });
}
