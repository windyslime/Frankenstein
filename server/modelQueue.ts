import type { ModelConfig } from '../src/types/domain';

type Release = () => void;
interface Waiting {
  limit: number;
  grant(release: Release): void;
}
interface Pool {
  active: Map<Release,number>;
  waiting: Waiting[];
}

// A runtime can drive several conversations at once. Aliases for the same
// provider and model share capacity, independently of slot or task.
export class ModelQueue {
  private readonly pools=new Map<string,Pool>();

  acquire(model:ModelConfig,signal:AbortSignal):Promise<Release> {
    const key=JSON.stringify([model.providerId,model.modelId]);
    const limit=Number.isSafeInteger(model.maxConcurrency) && model.maxConcurrency>0 ? model.maxConcurrency : 1;
    return new Promise((resolve,reject)=>{
      signal.throwIfAborted();
      const pool=this.pools.get(key) ?? {active:new Map<Release,number>(),waiting:[] as Waiting[]};
      this.pools.set(key,pool);
      const cancel=()=>{
        const index=pool.waiting.indexOf(entry);
        if (index<0) return;
        pool.waiting.splice(index,1);
        reject(signal.reason);
        this.drain(key,pool);
      };
      const entry:Waiting={limit,grant(release) {
        signal.removeEventListener('abort',cancel);
        resolve(release);
      }};
      pool.waiting.push(entry);
      signal.addEventListener('abort',cancel,{once:true});
      this.drain(key,pool);
    });
  }

  private drain(key:string,pool:Pool) {
    while(pool.waiting.length) {
      const first=pool.waiting[0];
      if (pool.active.size>=Math.min(first.limit,...pool.active.values())) return;
      pool.waiting.shift();
      const release=()=>{
        if (pool.active.delete(release)) this.drain(key,pool);
      };
      pool.active.set(release,first.limit);
      first.grant(release);
    }
    if (!pool.active.size) this.pools.delete(key);
  }
}
