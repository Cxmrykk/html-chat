import { createBlobCache } from './image-cache.js';

/**
 * Generated videos, kept in a Cache API cache of their own so they survive a
 * reload, capped separately from the images (Video Cache). Fails soft like
 * the image cache.
 */
const videos = createBlobCache('html-chat-videos-v1', 'videos');

/** The video stored under `hash`, or null. */
export const getVideo = videos.get;
/** Remove the oldest videos until at most `capBytes` are stored. */
export const trimVideos = videos.trim;
/** Store a video, then trim back to the cap. */
export const putVideo = videos.put;
