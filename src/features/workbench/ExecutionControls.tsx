import { ChevronDown, Settings2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { changeRun, type RunCommand } from '../../services/runtimeApi';
import { formatCny } from '../../services/pricing';
import { freeGatewayId } from '../../services/workbuddy';
import { useAppStore } from '../../store/useAppStore';
import type { TaskRecord } from '../../types/domain';
import type { ExecutionPreferences } from '../../types/runtime';
import { hasVerificationTargets } from '../../types/verification';

export const modeNames = { auto: '自动', fast: '快速', standard: '标准', cooperate: '协作', compete: '竞争' };
export const strategyNames = { sequential: '顺序竞争', parallel: '并行竞争', elimination: '淘汰赛' };

function useCommand(task: TaskRecord) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const accept = useAppStore(s => s.acceptServerTask);
  const disabled = useAppStore(s => !s.backendConnected || !!s.changingRun[task.id] || !!s.sends[task.id]?.pending ||
    !!s.taskControls[task.id] && !s.taskControls[task.id]?.error);
  return {
    busy: pending || disabled || task.running, error, pending,
    submit: async (command: RunCommand, current = task) => {
      const state = useAppStore.getState();
      if (lock.current || disabled || task.running || state.changingRun[task.id] || state.sends[task.id]?.pending)
        return false;
      if (current.id!==task.id || current.turnCount!==task.turnCount ||
          (current.optionsVersion ?? 0)!==(task.optionsVersion ?? 0)) {
        setError('执行设置已变更，请重新打开后核对');
        return false;
      }
      const mark = (pending:boolean) => useAppStore.setState(s=>({
        changingRun:{...s.changingRun,[task.id]:pending || undefined},
      }));
      mark(true);
      setError('');
      setPending(true);
      lock.current = true;
      try {
        accept(await changeRun(current, command));
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : '无法获取本地引擎确认');
        return false;
      } finally {
        mark(false);
        lock.current = false;
        setPending(false);
      }
    },
  };
}

export function ExecutionOptions({ task }: { task: TaskRecord }) {
  const pinned = useAppStore(s => s.executionChannel === 'hy4-free');
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const { busy, pending, error, submit } = useCommand(task);
  const editing = useRef(task);
  const [budget,setBudget] = useState(String(task.budgetCny));
  const [options, update] = useState<ExecutionPreferences>(task.preferences ?? {});
  const mode = options.mode ?? 'auto';
  const competing = mode === 'compete' || mode === 'auto';
  const close = () => {
    menu.current?.querySelector('summary')?.focus();
    if (menu.current) menu.current.open = false;
  };
  const providers = useAppStore(s => s.providers).filter(p => p.protocol !== 'local-cli');
  const currentMode = modeNames[task.preferences?.mode ?? 'auto'];
  return (
    <details className="composer-permissions run-options" ref={menu}
      onToggle={e => {
        setOpen(e.currentTarget.open);
        if (e.currentTarget.open) {
          editing.current=task;
          update(task.preferences ?? {});
          setBudget(String(task.budgetCny));
        }
      }}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
      onKeyDown={e => { if (e.key === 'Escape') close(); }}>
      <summary className="composer-permission-trigger" aria-label={'执行选项，当前为' + currentMode} title="执行选项">
        <Settings2 size={15} aria-hidden="true" /><span>{currentMode}</span><ChevronDown size={12} aria-hidden="true" />
      </summary>
      {open && <form className="composer-permission-menu run-form" aria-label="执行选项" onSubmit={async e => {
        e.preventDefault();
        const next = pinned ? { ...options, providerId: freeGatewayId } : options;
        if (await submit({ action: 'preferences', preferences: next, budgetCny:Number(budget) }, editing.current)) close();
      }}>
        <fieldset disabled={busy || !!task.runtime?.recovery}>
          <legend>本会话的执行选项</legend>
          {pinned?<p>所有角色仅用本机 WorkBuddy 的 HY4 Flash 免费版。计费不明时暂停。</p>:<>
          <label>仅向此服务商发送模型请求
            <select name="providerId" value={options.providerId ?? ''} onChange={e => update({ ...options, providerId:e.target.value || undefined })}>
              <option value="">不限定</option>
              {options.providerId && !providers.some(p => p.id === options.providerId) &&
                <option value={options.providerId}>原连接不可用</option>}
              {providers.map(p => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
            </select>
          </label>
          <p>含首次需求分析。请在发送前选择同一服务商的主控。</p></>}
          <label>执行模式
            <select name="mode" value={mode} onChange={e => update({ ...options, mode: e.target.value as ExecutionPreferences['mode'] })}>
              {Object.entries(modeNames).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          {(mode==='auto'||mode==='fast') && <p>范围明确、能在本地验证的小改动由单个 Agent 完成。跨模块任务可分工执行，合并后统一验证。</p>}
          {competing && <>
            <label>竞争策略
              <select value={options.strategy ?? 'sequential'}
                onChange={e => update({ ...options, strategy: e.target.value as ExecutionPreferences['strategy'] })}>
                {Object.entries(strategyNames).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label>允许融合并重新验收
              <input type="checkbox" checked={!!options.fusion} onChange={e => update({ ...options, fusion: e.target.checked })} />
            </label>
          </>}
          {!pinned&&<label>会话预算（元）
            <input required type="number" min={Math.max(task.spentCny,0.000001)} max={1000000} step="any"
              value={budget} onChange={e => setBudget(e.target.value)} />
          </label>}
          <label>会话 Token 上限
            <input type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1} placeholder="留空不限总量" value={options.tokenLimit ?? ''}
              onChange={e => update({ ...options, tokenLimit: e.target.value ? Number(e.target.value) : undefined })} />
          </label>
          <label>超时（秒）
            <input type="number" min={0.1} max={86400} step={0.001} placeholder="默认"
              value={options.timeoutMs === undefined ? '' : options.timeoutMs / 1000}
              onChange={e => update({ ...options, timeoutMs: e.target.value ? Math.round(Number(e.target.value) * 1000) : undefined })} />
          </label>
          <p>{task.running || task.runtime?.recovery ? '运行和恢复期间沿用原有设置。' :
            pinned?'可限制令牌总量和时长。不会切换付费服务。':'预算包含已用费用。服务商实际计费可能与预估有差异。'}</p>
          <button className="chrome-button primary-button" type="submit">{pending ? '保存中…' : '保存执行选项'}</button>
        </fieldset>
        {error && <p role="alert">{error}</p>}
      </form>}
    </details>
  );
}

export function RecoveryControls({ task }: { task: TaskRecord }) {
  const { busy, pending, error, submit } = useCommand(task);
  const abort = useAppStore(s => s.controlTask);
  const [note, setNote] = useState('');
  const [extra, setExtra] = useState('');
  const [tokens, setTokens] = useState('');
  const [seconds, setSeconds] = useState('');
  const [confirmation, ask] = useState<'stop' | 'extend' | 'reconcile'>();
  const pinned=useAppStore(s=>s.executionChannel==='hy4-free')||!!task.runtime?.channel;
  const recovery = task.runtime?.recovery;
  if (!recovery) return null;
  const operation = recovery.unresolved.find(id => !id.startsWith('publish/'));
  const legacy = task.runtime?.requirement && !hasVerificationTargets(task.runtime.requirement);
  const publication = !operation && recovery.unresolved.some(id=>id.startsWith('publish/'));
  const amount = pinned?0:Number(extra);
  const additionalTokens = Number(tokens);
  const additionalMs = Math.round(Number(seconds) * 1000);
  const needsApproval = amount > 0 || additionalTokens > 0 || additionalMs > 0;
  const resume = () => void submit({ action: 'recover', additionalCny: amount, additionalTokens, additionalMs });
  const approve = () => {
    if (confirmation === 'stop') void abort(task.id, 'abort');
    if (confirmation === 'extend') resume();
    if (confirmation === 'reconcile' && operation)
      void submit({ action: 'reconcile', operation, outcome: 'notApplied', note: note.trim() });
    ask(undefined);
  };
  return (
    <section className="recovery-panel run-panel" aria-label="中断恢复">
      <strong>任务已中断</strong>
      <p>{recovery.reason}</p>
      {pinned?<p>恢复时会重新核对免费条件，无法确认就暂停。</p>:
        task.runtime?.costShortfall && <p>按当前估算，本次调用至少还需要 ¥{task.runtime.costShortfall}。实际用量以服务商回执为准。</p>}
      {task.runtime?.tokenShortfall && <p>本次调用至少还需要 {task.runtime.tokenShortfall} Token。只增加金额无法解除 Token 限制。</p>}
      {task.preferences?.timeoutMs && <p>每次恢复重新计时。当前时限 {task.preferences.timeoutMs / 1000} 秒。</p>}
      <fieldset disabled={busy}>
        {task.runtime?.superseded && !operation ? <button className="chrome-button primary-button" type="button"
          onClick={()=>void submit({action:'recover'})}>接续已收到的补充</button> : operation ? <>
          <p>请核对服务商或操作记录。若已生效或结果不明，请勿重试。</p>
          <p>待核对 {recovery.unresolved.length} 项 · <code>{operation}</code></p>
          <label>未生效依据
            <input type="text" value={note} maxLength={800} onChange={e => setNote(e.target.value)} placeholder="记录核对结果，请勿填写密钥" />
          </label>
          <button className="chrome-button" type="button" disabled={!note.trim()} onClick={() => ask('reconcile')}>登记未生效</button>
        </> : legacy ? <p role="status">旧任务缺少验证目标或执行限制。请先核对已写入的文件，停止本次运行，再补充需求并重新确认。历史记录会保留。</p>
          : <form className="flex flex-wrap items-center gap-2" onSubmit={e => {
          e.preventDefault();
          if (needsApproval) ask('extend');
          else resume();
        }}>
          {publication && <p>恢复会逐项核对文件，补齐未写入的已审查改动。遇到其他修改会停止并保留现场。</p>}
          {!pinned&&<label>追加预算（元）
            <input type="number" min={task.runtime?.costShortfall ?? 0} max={1000000} step="any" required={!!task.runtime?.costShortfall}
              value={extra} placeholder={String(task.runtime?.costShortfall ?? 0)}
              onChange={e => setExtra(e.target.value)} />
          </label>}
          {task.preferences?.tokenLimit && <label>追加 Token
            <input type="number" min={task.runtime?.tokenShortfall ?? 0} max={Number.MAX_SAFE_INTEGER - task.preferences.tokenLimit}
              step={1} value={tokens} required={!!task.runtime?.tokenShortfall} placeholder={String(task.runtime?.tokenShortfall ?? 0)}
              onChange={e => setTokens(e.target.value)} />
          </label>}
          {task.preferences?.timeoutMs && <label>延长单次时限（秒）
            <input type="number" min={0} max={(86400000 - task.preferences.timeoutMs) / 1000} step={0.001}
              value={seconds} placeholder="0" onChange={e => setSeconds(e.target.value)} />
          </label>}
          <button type="submit" className="chrome-button primary-button">
            {pending ? '正在核对…' : needsApproval ? '确认追加并恢复' : publication ? '核对并补齐发布' : '核对版本并恢复'}
          </button>
        </form>}
        <button className="chrome-button" type="button" onClick={() => ask('stop')}>停止本次运行</button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <ConfirmDangerDialog open={!!confirmation} onCancel={() => ask(undefined)} onConfirm={approve}
        title={confirmation === 'stop' ? '停止中断的任务？' : confirmation === 'extend' ? '批准追加预算？' : '已确认操作未生效？'}
        consequence={confirmation === 'stop' ? '保留任务记录，停止后不能从本次检查点续跑。' :
          confirmation === 'extend' ? (pinned?'只调整当前运行限制':'本次追加 ' + formatCny(amount) + '，总预算变为 ' + formatCny(task.budgetCny + amount)) +
            (additionalTokens ? '，另加 ' + additionalTokens + ' Token' : '') +
            (additionalMs ? '，单次时限延长 ' + additionalMs / 1000 + ' 秒' : '') + (pinned?'。仍只允许免费请求。':'。恢复后可能继续产生费用。') :
          '恢复后允许再次执行此操作，错误确认可能导致重复费用。核对依据将写入操作记录。'} />
    </section>
  );
}
