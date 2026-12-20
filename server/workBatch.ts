import { RunFailure } from './failures';

export interface WorkUnit {
  id: string;
  /** Covers the frozen requirement, materials and processing contract. */
  inputHash: string;
}
interface Decision<T> {
  value: T;
  settled: boolean;
}
export interface UnitRevision<T> extends WorkUnit, Decision<T> { attempt: number }
export interface WorkBatch<U extends WorkUnit, T> {
  units: readonly U[];
  workers: number;
  maxAttempts: number;
  signal: AbortSignal;
  history?: readonly UnitRevision<T>[];
  /** The host can close admission early while allowing admitted work to finish. */
  admit?(unit: U, attempt: number): boolean;
  open?(): boolean;
  inspect(unit: U, attempt: number, prior: readonly UnitRevision<T>[]): Promise<Decision<T>>;
  /** Synchronous atomic checkpoint, not permission to publish into a workspace. */
  store(revision: UnitRevision<T>): void;
}

/** Independent items have separate histories and need no barrier between
 * waves. A retry joins the back of the queue after all unstarted items.
 * Dependencies and shared files still belong in the normal delivery DAG. */
export async function runWorkBatch<U extends WorkUnit,T>(batch:WorkBatch<U,T>) {
  const {units,workers,maxAttempts,signal}=batch;
  const records=new Map<string,UnitRevision<T>[]>();
  const indexed=new Map(units.map(u=>[u.id,u]));
  if (!Number.isSafeInteger(workers)||workers<1||!Number.isSafeInteger(maxAttempts)||maxAttempts<1||
      units.length!==indexed.size||units.some(u=>!u.id.trim()||!u.inputHash.trim()))
    throw new RunFailure('planning','批次工作项或并发配置无效');
  for(const unit of units) records.set(unit.id,[]);
  for(const item of batch.history??[]) {
    const prior=records.get(item.id);
    if (!prior||indexed.get(item.id)?.inputHash!==item.inputHash||prior.at(-1)?.settled||
        item.attempt!==prior.length+1||item.attempt>maxAttempts||typeof item.settled!=='boolean')
      throw new RunFailure('conflict','批次检查点与冻结输入不符');
    prior.push(structuredClone(item));
  }
  const queue=units.filter(unit=>{
    const prior=records.get(unit.id)!;
    return !prior.at(-1)?.settled&&prior.length<maxAttempts;
  }).sort((a,b)=>records.get(a.id)!.length-records.get(b.id)!.length);
  const open=()=>!signal.aborted&&(!batch.open||batch.open());
  let stopped=false;
  async function worker() {
    try {
      while(!stopped&&open()){
        const unit=queue.shift();
        if (!unit) return;
        const prior=records.get(unit.id)!;
        const attempt=prior.length+1;
        if (batch.admit&&!batch.admit(unit,attempt)) continue;
        const result=await batch.inspect(unit,attempt,structuredClone(prior));
        if (!open()) return;
        const row={id:unit.id,inputHash:unit.inputHash,attempt,value:result.value,settled:result.settled};
        batch.store(row);
        prior.push(row);
        if (!row.settled&&attempt<maxAttempts) queue.push(unit);
      }
    } catch(error) {
      stopped=true;
      throw error;
    }
  }
  const jobs=await Promise.allSettled(Array.from({length:Math.min(workers,queue.length)},worker));
  const failed=jobs.find(j=>j.status==='rejected');
  if (failed) throw failed.reason;
  signal.throwIfAborted();
  return records;
}
