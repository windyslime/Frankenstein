import type { TaskRecord } from '../src/types/domain';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// One live turn. A pause is acknowledged only when the executor reaches
// a checkpoint, or is already parked waiting for a permission decision.
export class TaskRun {
  readonly controller = new AbortController();
  private readonly finished = deferred<boolean>();
  private pause?: { acknowledged: ReturnType<typeof deferred<boolean>>; resume: ReturnType<typeof deferred<void>> };
  waitingForPermission = false;

  constructor(readonly task: TaskRecord, private readonly publish: (task: TaskRecord) => void) {}

  requestPause(): Promise<boolean> {
    if (this.controller.signal.aborted) return Promise.resolve(false);
    this.pause ??= { acknowledged: deferred<boolean>(), resume: deferred<void>() };
    if (this.waitingForPermission) this.acknowledgePause();
    return this.pause.acknowledged.promise;
  }

  private acknowledgePause() {
    if (!this.pause || this.task.paused) return;
    this.task.paused = true;
    this.publish(this.task);
    this.pause.acknowledged.resolve(true);
  }

  async checkpoint() {
    this.controller.signal.throwIfAborted();
    while (this.pause) {
      this.acknowledgePause();
      await this.pause.resume.promise;
      this.controller.signal.throwIfAborted();
    }
  }

  resume(): boolean {
    if (!this.pause || !this.task.paused || this.controller.signal.aborted) return false;
    this.task.paused = false;
    this.publish(this.task);
    this.pause.resume.resolve();
    this.pause = undefined;
    return true;
  }

  stop(): Promise<boolean> {
    this.controller.abort();
    this.pause?.resume.resolve();
    return this.finished.promise;
  }

  finish() {
    this.pause?.acknowledged.resolve(false);
    this.finished.resolve(this.controller.signal.aborted && this.task.state === '已停止');
  }
}
