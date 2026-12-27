// oxlint-disable effecttsgo/global-timers -- Tab lifetimes and viewer callbacks run outside Effect.
export class DisconnectHold {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private until = 0;

  get active() {
    return this.timer !== undefined;
  }
  get remainingMs() {
    return Math.max(0, Math.ceil(this.until - performance.now()));
  }

  start(expired: () => void) {
    this.clear();
    this.until = performance.now() + 30_000;
    this.timer = setTimeout(() => {
      this.clear();
      expired();
    }, 30_000);
    this.timer.unref();
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.until = 0;
  }
}
