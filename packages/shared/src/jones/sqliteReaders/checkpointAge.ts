/**
 * Asks for a checkpoint once frames have waited `maxAgeMs` in the log. With synchronous=NORMAL only
 * a checkpoint flushes commits to disk, so frames below the size threshold must not wait forever.
 */
export const makeCheckpointAge = (maxAgeMs: number, request: () => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = false;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    /** Stays true until a checkpoint is asked for, so a busy writer only delays it. */
    due: () => due,
    /** A checkpoint was asked for. Frames it leaves behind start a new wait. */
    requested: () => {
      due = false;
      clear();
    },
    /** Report after every observation whether committed frames still wait for a checkpoint. */
    waiting: (frames: boolean) => {
      if (!frames) {
        due = false;
        clear();
      } else if (!due && timer === undefined) {
        // oxlint-disable-next-line effecttsgo/global-timers -- Started from the checkpoint worker's reply callback, outside a fiber.
        timer = setTimeout(() => {
          timer = undefined;
          due = true;
          request();
        }, maxAgeMs);
        timer.unref();
      }
    },
  };
};
