/** Runs jobs strictly one at a time, in order. A failing job never affects the next one. */
export class JobQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #stopped = false;
  #size = 0;

  /** Jobs waiting or running. */
  get size(): number {
    return this.#size;
  }

  run<T>(job: () => Promise<T>): Promise<T> {
    this.#size += 1;
    const result = this.#tail.then(async () => {
      try {
        if (this.#stopped) throw new Error('Shutting down');
        return await job();
      } finally {
        this.#size -= 1;
      }
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  /** Rejects jobs that have not started. The running job is left to finish or be aborted. */
  stop(): void {
    this.#stopped = true;
  }
}
