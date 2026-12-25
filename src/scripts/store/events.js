/** Every event the store can emit. Views subscribe; nothing else pushes renders. */
export const EVENTS = {
  /** Chat list membership, ordering, lock state or selection changed. */
  CHATS: 'chats',
  /** The current chat's message array changed wholesale. */
  MESSAGES: 'messages',
  /**
   * One message changed in place. Payload: { index, streaming?, anchored? }.
   * `streaming` marks a partial update that will be followed by more;
   * `anchored` asks the view to stay where it is instead of following the
   * transcript down.
   */
  MESSAGE: 'message',
  /** Messages were removed from the end of the chat. Payload: { length }. */
  MESSAGES_TRUNCATED: 'messages:truncated',
  /** One message was appended. Payload: { index }. */
  MESSAGE_APPENDED: 'message:appended',
  /** A message edit started, stopped, or its selected part changed. */
  EDIT: 'edit',
  /** The images waiting in the composer changed. */
  COMPOSER: 'composer',
  /**
   * Whether the original of an image or video is held changed. Payload: { hash }.
   */
  IMAGES: 'images',
  /** UI mode: active view, editing target, sidebar visibility. */
  SESSION: 'session',
  /** A request started, changed phase, or finished. */
  GENERATION: 'generation',
  /**
   * What a chat would send may have changed, and with it its token and image
   * counts, or how they are shown. Payload: { chatId }.
   */
  CONTEXT: 'context',
  /** How fast a chat's reply is being written changed. Payload: { chatId }. */
  SPEED: 'speed',
  /** The model list, or the status of fetching it, changed. */
  MODELS: 'models',
  /** The text typed into the chat search changed. */
  SEARCH: 'search',
  /**
   * Math or code finished typesetting in the background. Payload:
   * { entries }, a list of `[key, html]` (see `services/typesetter.js`).
   */
  TYPESET: 'typeset',
  /**
   * A background save failed: what is on screen is not what is stored.
   * Payload: { what }.
   */
  SAVE_FAILED: 'save:failed',
};
