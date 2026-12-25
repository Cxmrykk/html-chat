/**
 * Must run before prismjs itself is evaluated, so Prism neither highlights
 * the document on load (`manual`) nor, in a worker, answers every message
 * the worker receives (`disableWorkerMessageHandler`).
 *
 * This lives in its own import-free module because ES module imports are
 * hoisted: a bare statement at the top of vendor/prism.js would run *after*
 * prismjs had already initialised.
 */
globalThis.Prism = globalThis.Prism || {};
globalThis.Prism.manual = true;
globalThis.Prism.disableWorkerMessageHandler = true;
