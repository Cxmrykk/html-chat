import { EVENTS } from '../../store/events.js';
import { state, emit, findChat, invalidateContext, persistChat } from '../../store/state.js';
import { videoToolModels } from '../models.js';
import {
  createVideo,
  toolVideoParams,
  waitForVideo,
  fetchVideo,
  videoJobState,
} from '../video-generation.js';
import { uploadBlob, sendsGeneratedImages } from '../images.js';
import { syncVideoFrames, framesWanted } from '../video-frames.js';
import {
  allImagesOf,
  imageRef,
  findImageByRef,
  findVideoByRef,
  isImage,
  isVideo,
  videoSeconds,
  formatSeconds,
} from '../../core/attachments.js';
import { roundsOf } from '../../core/thinking.js';
import { TOOL_NAMES } from '../../core/tools.js';

/**
 * The video tools: listing the video models the user allowed, generating a
 * video (optionally from an image in the chat), and remixing one. A job
 * takes minutes; where it stands is reported through `onJob` and kept on the
 * call, so `recoverVideoJobs` can finish a job a reload cut off.
 */

const failure = (content) => ({ content, failed: true });

const FAILED_STATUSES = ['failed', 'cancelled', 'canceled', 'expired'];

function knownAttachments(chatId) {
  return (findChat(chatId)?.messages || []).flatMap(allImagesOf);
}

function modelProblem(model) {
  const allowed = videoToolModels();
  const list = allowed.join(', ') || 'none';
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id) return `Error: \`model\` is required. Available video models: ${list}.`;
  if (!allowed.includes(id)) return `Error: "${id}" is not an available video model. Available: ${list}.`;
  return '';
}

function promptProblem(prompt) {
  return typeof prompt === 'string' && prompt.trim() ? '' : 'Error: `prompt` must be a non-empty string.';
}

/** What the model is told it can see of a video: nothing, or the frames sent back. */
function visibilityNote() {
  const unseen = 'The user can see the video; you cannot.';
  if (!sendsGeneratedImages()) return unseen;
  const wanted = framesWanted();
  const which = [wanted.first && 'first', wanted.last && 'last'].filter(Boolean);
  if (!which.length) return unseen;
  const frames = which.length > 1 ? 'frames follow' : 'frame follows';
  return `The user can see the video; you cannot, but its ${which.join(' and ')} ${frames} in the next message so you can check it.`;
}

function report(verb, model, record, notes = []) {
  const seconds = videoSeconds(record);
  const size = `${record.width}×${record.height}${seconds ? `, ${formatSeconds(seconds)}` : ''}`;
  return [
    `${verb} 1 video${model ? ` with ${model}` : ''}:`,
    `- ${imageRef(record)} (${size})${notes.length ? `: ${notes.join('; ')}` : ''}`,
    '',
    visibilityNote(),
    `Pass its id to ${TOOL_NAMES.remixVideo} to change it.`,
  ].join('\n');
}

export async function listVideoModels() {
  const models = videoToolModels();
  if (!models.length) return failure('No video models are available.');
  return {
    content: ['Video models you may use:', ...models.map((id) => `- ${id}`)].join('\n'),
    failed: false,
  };
}

export async function generateVideo(args, { signal, chatId, onJob } = {}) {
  const problem = modelProblem(args.model) || promptProblem(args.prompt);
  if (problem) return failure(problem);
  const model = args.model.trim();

  let reference = null;
  if (typeof args.image === 'string' && args.image.trim()) {
    const known = knownAttachments(chatId).filter(isImage);
    const attachment = findImageByRef(known, args.image);
    if (!attachment) {
      const ids = [...new Set(known.map(imageRef))].join(', ') || 'none';
      return failure(`Error: no image in this chat has the id "${args.image}". Known image ids: ${ids}.`);
    }
    const blob = await uploadBlob(attachment);
    if (!blob) {
      return failure(
        `Error: the original of ${imageRef(attachment)} is no longer stored, only a placeholder, ` +
          'so a video cannot start from it. The user can restore it by opening it.',
      );
    }
    reference = { blob, name: attachment.name };
  }

  const params = toolVideoParams(args);
  const { record, notes } = await createVideo({
    model,
    prompt: args.prompt.trim(),
    params,
    reference,
    signal,
    onJob: (job) => onJob?.({ ...job, model: job.model || model }),
  });
  return { content: report('Generated', model, record, notes), failed: false, attachments: [record] };
}

export async function remixVideo(args, { signal, chatId, onJob } = {}) {
  const problem = promptProblem(args.prompt);
  if (problem) return failure(problem);

  const known = knownAttachments(chatId).filter(isVideo);
  const video = findVideoByRef(known, args.video);
  if (!video) {
    const ids = [...new Set(known.map(imageRef))].join(', ') || 'none';
    return failure(`Error: no video in this chat has the id "${args.video}". Known video ids: ${ids}.`);
  }
  if (!video.remoteId) {
    return failure(`Error: ${imageRef(video)} was not made by ${TOOL_NAMES.generateVideo}, so it cannot be remixed.`);
  }

  const model = video.model || '';
  const { record, notes } = await createVideo({
    model,
    prompt: args.prompt.trim(),
    remixOf: video.remoteId,
    signal,
    onJob: (job) => onJob?.({ ...job, model: job.model || model }),
  });
  return { content: report('Remixed', model, record, notes), failed: false, attachments: [record] };
}

/* ------------------------------------------------------------------ *
 * Recovery
 * ------------------------------------------------------------------ */

function pendingJobs() {
  const found = [];
  for (const chat of state.data.chats) {
    for (const message of chat.messages) {
      for (const round of roundsOf(message)) {
        for (const call of Array.isArray(round?.calls) ? round.calls : []) {
          const job = call?.videoJob;
          if (!job?.id || typeof call.result === 'string') continue;
          if (call.status !== 'interrupted' || FAILED_STATUSES.includes(job.status)) continue;
          found.push({ chat, message, call });
        }
      }
    }
  }
  return found;
}

function repaint(chat, message) {
  if (chat.id !== state.data.currentChatId) return;
  const index = chat.messages.indexOf(message);
  if (index !== -1) emit(EVENTS.MESSAGE, { index, anchored: true });
}

/**
 * Finish the video jobs a reload cut off: each call still holding a job id
 * and no result is polled until its video is ready, which is then attached
 * to the call with a result, as if the call had returned. A job that failed
 * is marked so, and never asked about again.
 */
export async function recoverVideoJobs() {
  if (!state.data.config.key) return;

  for (const { chat, message, call } of pendingJobs()) {
    const update = (job) => {
      call.videoJob = videoJobState(job, call.videoJob);
      repaint(chat, message);
      persistChat(chat.id);
    };
    try {
      const job = await waitForVideo({ id: call.videoJob.id, onJob: update });
      const record = await fetchVideo({ job, model: call.videoJob.model });
      call.attachments = [record];
      call.result = report('Generated', call.videoJob.model, record, [
        'finished after the page was reloaded',
      ]);
      call.status = 'done';
      call.videoJob = { ...call.videoJob, status: 'completed', progress: 100 };
    } catch (error) {
      call.videoJob = { ...call.videoJob, status: 'failed', error: error.message };
    }
    invalidateContext(chat.id);
    persistChat(chat.id);
    repaint(chat, message);
    syncVideoFrames(chat.id).catch((error) => console.error('Could not extract video frames:', error));
  }
}
