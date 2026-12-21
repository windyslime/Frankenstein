import { Budget } from './budget';
import { ProviderUnavailable } from './failures';
import type { PolicyRuleItem, TaskRecord } from '../src/types/domain';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// One live turn. A pause is acknowledged only when the executor reaches
// a checkpoint, or is already parked waiting for a permission decision.
export class TaskRun {
  free?: import('./freeChannel').FreeSession;
  checkControls?:()=>void;
  checkInstructions?:()=>void;
  readonly controller = new AbortController();
  private readonly finished = deferred<boolean>();
  private pause?: { acknowledged: ReturnType<typeof deferred<boolean>>; resume: ReturnType<typeof deferred<void>> };
  waitingForPermission = false;
  rules?: PolicyRuleItem[];
  readonly budget: Budget;
  // Local to this live turn. Explicit recovery gets a new TaskRun. Calls
  // already in flight must settle and can then be replayed from the journal.
  private deferredProviders = new Map<string, ProviderUnavailable>();

  deferProvider(id: string, name: string, status?: number) {
    const reason = status === 402 ? ' 服务商余额不足或拒绝计费（HTTP 402）。' : ' 暂无可用账号。';
    const issue = new ProviderUnavailable(name + reason + '已保存已完成的操作，恢复渠道后可以继续。');
    this.deferredProviders.set(id, issue);
    return issue;
  }

  checkProvider(id: string) {
    const issue = this.deferredProviders.get(id);
    if (issue) throw issue;
  }

  private timer?: ReturnType<typeof setTimeout>;
  private expired = false;
  get timedOut() { return this.expired; }
  private dispatchWindow = new AbortController();
  get pauseSignal() { return this.dispatchWindow.signal; }

  constructor(readonly task: TaskRecord, private readonly publish: (task: TaskRecord) => void) {
    this.budget = new Budget(task);
    const ttl = task.preferences?.timeoutMs && Math.max(1, this.budget.timeLeft());
    if (ttl) {
      this.timer = setTimeout(() => this.expire(), ttl);
      this.timer.unref?.();
    }
  }

  private expire() {
    if (this.controller.signal.aborted) return;
    this.expired = true;
    this.controller.abort(new Error('本次运行时间预算已耗尽'));
    this.pause?.resume.resolve();
  }

  requestPause(): Promise<boolean> {
    if (this.controller.signal.aborted) return Promise.resolve(false);
    this.pause ??= { acknowledged: deferred<boolean>(), resume: deferred<void>() };
    this.dispatchWindow.abort();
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
    this.checkControls?.();
    if (this.budget.timeLeft() <= 0) this.expire();
    this.controller.signal.throwIfAborted();
    while (this.pause) {
      this.acknowledgePause();
      await this.pause.resume.promise;
      if (this.budget.timeLeft() <= 0) this.expire();
      this.controller.signal.throwIfAborted();
    }
    this.checkInstructions?.();
  }

  resume(): boolean {
    if (!this.pause || !this.task.paused || this.controller.signal.aborted) return false;
    this.dispatchWindow = new AbortController();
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
    if (this.timer) clearTimeout(this.timer);
    this.pause?.acknowledged.resolve(false);
    this.finished.resolve(this.controller.signal.aborted && this.task.state === '已停止');
  }
}
