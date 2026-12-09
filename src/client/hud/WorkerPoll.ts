/**
 * Throttle for HUD queries to the game worker: due at most every
 * `intervalMs`, and never while the previous query is still running.
 */
export class WorkerPoll {
  private last = 0;
  private inFlight = false;

  constructor(private readonly intervalMs: number) {}

  due(): boolean {
    return !this.inFlight && performance.now() - this.last >= this.intervalMs;
  }

  run(query: Promise<unknown>): void {
    this.inFlight = true;
    this.last = performance.now();
    void query.finally(() => {
      this.inFlight = false;
    });
  }
}
