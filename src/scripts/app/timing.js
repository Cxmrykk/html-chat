/**
 * How long the user waits for an action to show: from its command starting to
 * the frame after it. Each one appears as `command:<name>` under Timings in
 * the browser's Performance panel.
 */
export function timed(name, run) {
  const start = performance.now();
  const result = run();
  // A task queued from a frame runs once that frame has been painted.
  requestAnimationFrame(() => {
    setTimeout(() => {
      try {
        performance.measure(`command:${name}`, { start, end: performance.now() });
      } catch {
        /* Measuring is optional: older browsers take no options here. */
      }
    }, 0);
  });
  return result;
}
