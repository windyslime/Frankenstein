import { isBeta } from '../../data/beta';
import {
  Activity,
  Calculator,
  CheckCircle2,
  ChevronDown,
  KeyRound,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { InfoTooltip } from '../../components/ui/InfoTooltip';
import { ModelIdField } from '../../components/ui/ModelIdField';
import { ModelPriceFields, validatePrices } from '../../components/ui/ModelPriceFields';
import { formatCny, priceLabel, rate } from '../../services/pricing';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import {billingReasons} from '../../services/freeBilling';
import {localBillingStatus} from '../../services/localApi';
import { roleCeiling, isWorkBuddy, workBuddyConfigError,freeGatewayId,freeEndpoint } from '../../services/workbuddy';
import { useAppStore } from '../../store/useAppStore';
import type { ModelConfig, ProviderConfig, ProviderProtocol } from '../../types/domain';

let customKeyRefCounter = 0;

function normalizeKeyRef(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:KEYCHAIN|LOCAL_ENV|ENV):\/\//i, '')
    .trim()
    .toUpperCase();
}

function generateUniqueKeyRef(providers: ProviderConfig[]): string {
  const existing = new Set(providers.map((p) => normalizeKeyRef(p.apiKeyRef)));
  const stamp = Date.now().toString(36).toUpperCase();
  while (true) {
    customKeyRefCounter += 1;
    const candidate = `KEYCHAIN://CUSTOM_${stamp}_${customKeyRefCounter}_API_KEY`;
    if (!existing.has(normalizeKeyRef(candidate))) return candidate;
  }
}

const SENSITIVE_QUERY_KEYS = new Set(['key', 'api_key', 'apikey', 'token', 'secret', 'access_token']);

function providerConfigError(input: { name: string; baseUrl: string; protocol: ProviderProtocol }): string | null {
  const wbError = workBuddyConfigError(input);
  if (wbError) return wbError;
  const trimmed = input.baseUrl.trim();
  if (!trimmed) return '请填写接口地址（Base URL）。';
  if (input.protocol === 'local-cli') {
    if (trimmed.startsWith('stdio://')) {
      return trimmed.slice('stdio://'.length).trim()
        ? null
        : 'stdio:// 后请填写可执行命令或标识。';
    }
    if (trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) return null;
    return 'local-cli 接口地址需为 stdio:// 命令或绝对路径。';
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return '请输入有效的 HTTP(S) 接口地址。';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return '接口地址仅支持 http:// 或 https:// 协议。';
  }
  if (url.username || url.password) {
    return '接口地址中请勿包含用户名或密码。';
  }
  if (url.search) {
    for (const key of url.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        return '接口地址中请勿携带 API Key 或敏感查询参数。';
      }
    }
    return '接口地址请勿包含查询参数。';
  }
  if (url.hash) {
    return '接口地址请勿包含 # 片段。';
  }
  return null;
}

function clampNonNeg(raw: string, min = 0): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, n);
}

function useModalA11y(open: boolean, onClose: () => void) {
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (prevFocusRef.current && prevFocusRef.current.isConnected) {
        prevFocusRef.current.focus();
      }
    };
  }, [open]);
}

function ContextBudgetInput({
  model,
  disabled,
  onCommit,
}: {
  model: ModelConfig;
  disabled: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(model.effectiveContextTokens));
  useEffect(() => {
    setDraft(String(model.effectiveContextTokens));
  }, [model.effectiveContextTokens]);

  const ceiling=roleCeiling(model),minCtx=Math.min(8000,ceiling);

  const commit = () => {
    const trimmed = draft.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isFinite(parsed) || parsed <= 0) {
      setDraft(String(model.effectiveContextTokens));
      return;
    }
    const clamped = Math.round(Math.max(minCtx, Math.min(ceiling, parsed)));
    if (clamped !== model.effectiveContextTokens) onCommit(clamped);
    setDraft(String(clamped));
  };

  return (
    <input
      type="number"
      aria-label={`${model.name}角色上下文预算`}
      disabled={disabled}
      min={minCtx}
      max={ceiling}
      title={model.defaultContextTokens?'本通道可用上限 '+ceiling.toLocaleString()+' token':undefined}
      step={model.defaultContextTokens?1:8000}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setDraft(String(model.effectiveContextTokens));
          e.currentTarget.blur();
        }
      }}
      className="font-mono-num w-28 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
    />
  );
}

function BillingCheck(){
  const [feedback,update]=useState('仅读取本地计费记录，不发送模型请求。');
  const [checking,setChecking]=useState(false);
  async function inspect(){
    setChecking(true);
    try{
      const s=await localBillingStatus();
      const valid=s?.scope==='local-billing'&&s.requests===0&&Object.hasOwn(billingReasons,s.reason)&&
        Number.isSafeInteger(s.checkedAt)&&s.eligible===(s.reason==='verified');
      update(valid?new Date(s.checkedAt).toLocaleTimeString()+' · '+billingReasons[s.reason]:
        '无法读取本地计费状态，免费条件待核实。');
    }finally{setChecking(false)}
  }
  return <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
    <button type="button" className="rounded-md border border-[var(--border-strong)] px-3 py-1.5 disabled:opacity-50"
      disabled={checking} onClick={()=>void inspect()}>{checking?'正在核对…':'核对免费条件'}</button>
    <span role="status">{feedback}</span>
  </div>;
}

export function ProvidersPage({ startAdding = false }: { startAdding?: boolean } = {}) {
  const providers = useAppStore((s) => s.providers);
  const pinned=useAppStore(s=>s.executionChannel==='hy4-free');
  const models = useAppStore((s) => s.models);
  const testProviderConnection = useAppStore((s) => s.testProviderConnection);
  const syncProviderModels = useAppStore((s) => s.syncProviderModels);
  const toggleModelCapability = useAppStore((s) => s.toggleModelCapability);
  const saveProviderSecret = useAppStore((s) => s.saveProviderSecret);
  const providerTestFeedback = useAppStore((s) => s.providerTestFeedback);
  const testingProviders = useAppStore((s) => s.testingProviders);
  const syncingProviders = useAppStore((s) => s.syncingProviders);
  const backendConnected = useAppStore((s) => s.backendConnected);
  const syncError = useAppStore((s) => s.syncError);
  const clearSyncError = useAppStore((s) => s.clearSyncError);
  const deleteProvider = useAppStore((s) => s.deleteProvider);
  const addProvider = useAppStore((s) => s.addProvider);
  const addModel = useAppStore((s) => s.addModel);
  const deleteModel = useAppStore((s) => s.deleteModel);
  const updateModelPrices = useAppStore((s) => s.updateModelPrices);
  const updateModelEffectiveContext = useAppStore(
    (s) => s.updateModelEffectiveContext,
  );

  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const [editPriceError, setEditPriceError] = useState('');
  const editingModel = models.find((m) => m.id === editingPriceId);

  const [selectedId, setSelectedId] = useState(providers[0]?.id ?? '');
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deleteModelTarget, setDeleteModelTarget] = useState<{ id: string; name: string } | null>(null);
  const [clearSecretTargetId, setClearSecretTargetId] = useState<string | null>(null);
  const [addProviderOpen, setAddProviderOpen] = useState(false);
  const [addModelOpen, setAddModelOpen] = useState(false);
  const [editingSecret, setEditingSecret] = useState(false);
  const [secretInput, setSecretInput] = useState('');
  const [secretNotice, setSecretNotice] = useState<string | null>(null);

  const [pName, setPName] = useState('');
  const [workBuddy, setWorkBuddy] = useState(false);
  const [pProtocol, setPProtocol] = useState<ProviderProtocol>('openai-compatible');
  const [pBaseUrl, setPBaseUrl] = useState(isBeta ? '' : 'https://api.example.com/v1');
  const [pKeyRef, setPKeyRef] = useState('');
  const [pError, setPError] = useState('');

  const [mName, setMName] = useState('');
  const [mId, setMId] = useState('');
  const [mMaxCtx, setMMaxCtx] = useState('128000');
  const [mEffCtx, setMEffCtx] = useState('64000');
  const [addModelError, setAddModelError] = useState('');

  const [cacheHitTokensK, setCacheHitTokensK] = useState(48);
  const [newTokensK, setNewTokensK] = useState(1.2);
  const [outputTokensK, setOutputTokensK] = useState(0.4);
  const [wakeIntervalMin, setWakeIntervalMin] = useState(4);

  const activeProvider =
    providers.find((p) => p.id === selectedId) ?? providers[0];
  const [savingSecret, setSavingSecret] = useState(false);
  const savingSecretRef = useRef(false);
  const inFlightTestRef = useRef<Set<string>>(new Set());
  const inFlightSyncRef = useRef<Set<string>>(new Set());
  const currentProviderIdRef = useRef(activeProvider?.id ?? '');
  currentProviderIdRef.current = activeProvider?.id ?? '';

  const isTesting = Boolean(activeProvider && testingProviders[activeProvider.id]);
  const isSyncing = Boolean(activeProvider && syncingProviders[activeProvider.id]);

  useEffect(() => {
    setSecretInput('');
    setEditingSecret(false);
    setSecretNotice(null);
    setMId('');
    setMName('');
    setAddModelError('');
    setClearSecretTargetId(null);
  }, [activeProvider?.id]);

  const openAddProvider = useCallback(() => {
    const state=useAppStore.getState();
    const local=state.executionChannel==='hy4-free'&&!state.providers.some(p=>p.id===freeGatewayId);
    setWorkBuddy(local);
    setPName(local?'WorkBuddy':'');
    setPProtocol('openai-compatible');
    setPBaseUrl(local||isBeta ? '' : 'https://api.example.com/v1');
    setPKeyRef(generateUniqueKeyRef(useAppStore.getState().providers));
    setPError('');
    setAddProviderOpen(true);
  }, []);

  useEffect(() => {
    if (startAdding) openAddProvider();
  }, [startAdding, openAddProvider]);

  const closeAddProvider = useCallback(() => {
    setWorkBuddy(false);
    setPName('');
    setPProtocol('openai-compatible');
    setPBaseUrl(isBeta ? '' : 'https://api.example.com/v1');
    setPKeyRef('');
    setPError('');
    setAddProviderOpen(false);
  }, []);

  const closeAddModel = useCallback(() => {
    setMName('');
    setMId('');
    setMMaxCtx('128000');
    setMEffCtx('64000');
    setAddModelError('');
    setAddModelOpen(false);
  }, []);

  const closeEditPrice = useCallback(() => {
    setEditPriceError('');
    setEditingPriceId(null);
  }, []);

  useModalA11y(addProviderOpen, closeAddProvider);
  useModalA11y(addModelOpen, closeAddModel);
  useModalA11y(Boolean(editingModel), closeEditPrice);

  const providerModels = models.filter(
    (m) => m.providerId === activeProvider?.id,
  );

  const costEval = useMemo(() => {
    const refModel = providerModels[0];
    if (!refModel) return null;
    const input = rate(refModel.inputPricePer1M);
    const cached = rate(refModel.cachedInputPricePer1M);
    const output = rate(refModel.outputPricePer1M);
    if (input === null || cached === null || output === null) return null;
    const hit = Number.isFinite(cacheHitTokensK) ? Math.max(0, cacheHitTokensK) : 0;
    const fresh = Number.isFinite(newTokensK) ? Math.max(0, newTokensK) : 0;
    const out = Number.isFinite(outputTokensK) ? Math.max(0, outputTokensK) : 0;
    const interval = Number.isFinite(wakeIntervalMin) ? Math.max(1, wakeIntervalMin) : 1;
    const keepAliveOnce =
      (hit / 1000) * cached +
      (fresh / 1000) * input +
      (out / 1000) * output;
    const coldStart =
      ((hit + fresh) / 1000) * input +
      (out / 1000) * output;
    const keepAliveCount = Math.max(1, Math.floor(30 / interval));
    const netSaving = coldStart - keepAliveOnce * keepAliveCount;
    if (!Number.isFinite(keepAliveOnce) || !Number.isFinite(coldStart) || !Number.isFinite(netSaving)) {
      return null;
    }
    return { keepAliveOnce, coldStart, netSaving };
  }, [cacheHitTokensK, newTokensK, outputTokensK, wakeIntervalMin, providerModels]);

  const gateway = workBuddy ? 'workbuddy' as const : undefined;
  const endpoint={gateway,baseUrl:pBaseUrl.trim(),protocol:pProtocol};
  const configError = providerConfigError({ name: pName, baseUrl: pBaseUrl, protocol: pProtocol }) ||
    workBuddyConfigError(endpoint)||(pinned&&workBuddy&&!freeEndpoint(endpoint)?'请填写本机 WorkBuddy 网关的 /v1 地址。':null);
  const keyRefError = useMemo(() => {
    if (!addProviderOpen) return null;
    const trimmed = pKeyRef.trim();
    if (!trimmed) return '请填写钥匙串引用名。';
    const normalized = normalizeKeyRef(trimmed);
    if (!normalized) return '请填写有效的钥匙串引用名。';
    if (providers.some((p) => normalizeKeyRef(p.apiKeyRef) === normalized)) {
      return '该钥匙串引用名已被其他服务商使用，请换一个唯一名称。';
    }
    return null;
  }, [addProviderOpen, pKeyRef, providers]);

  const pNameWhitespaceError = pName.length > 0 && !pName.trim() ? '服务商名称不能为空或全为空格。' : null;

  const handleCreateProvider = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = pName.trim();
    if (!trimmedName) {
      setPError('请填写服务商名称。');
      return;
    }
    if (configError) {
      setPError(configError);
      return;
    }
    if (keyRefError) {
      setPError(keyRefError);
      return;
    }
    try {
      const created = addProvider({
        name: pName.trim(),
        ...endpoint,
        apiKeyRef: pKeyRef.trim(),
        accentColor: '#98a0ae',
      });
      setSelectedId(created.id);
      closeAddProvider();
    } catch(error) {
      setPError(error instanceof Error?error.message:'添加服务商失败。');
    }
  };

  const handleCreateModel = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!activeProvider) return;
    const trimmedName = mName.trim();
    const trimmedId = mId.trim();
    if (!trimmedName) {
      setAddModelError('请填写显示名称。');
      return;
    }
    if (!trimmedId) {
      setAddModelError('请填写 Model ID。');
      return;
    }
    const rawMax = mMaxCtx.trim();
    const maxCtx = Number(rawMax);
    if (!rawMax || !Number.isFinite(maxCtx) || !Number.isInteger(maxCtx) || maxCtx < 1000) {
      setAddModelError('最大窗口必须是不小于 1000 的整数。');
      return;
    }
    const rawEff = mEffCtx.trim();
    const effCtx = Number(rawEff);
    const minEff = Math.min(1000, maxCtx);
    if (!rawEff || !Number.isFinite(effCtx) || !Number.isInteger(effCtx) || effCtx < minEff || effCtx > maxCtx) {
      setAddModelError(`角色上下文预算必须为 ${minEff} 到 ${maxCtx} 之间的整数。`);
      return;
    }
    const { prices, error: priceError } = validatePrices(e.currentTarget);
    if (priceError) {
      setAddModelError(priceError);
      return;
    }
    try {
      addModel({
        providerId: activeProvider.id,
        name: trimmedName,
        modelId: trimmedId,
        maxContextTokens: maxCtx,
        effectiveContextTokens: effCtx,
        toolCalls: true,
        reasoning: true,
        localCli: activeProvider.protocol === 'local-cli',
        prices,
      });
      closeAddModel();
    } catch (err) {
      setAddModelError(err instanceof Error ? err.message : '添加模型失败。');
    }
  };

  const handleTestProvider = async (providerId: string) => {
    if (savingSecretRef.current || inFlightTestRef.current.has(providerId)) return;
    inFlightTestRef.current.add(providerId);
    try {
      await testProviderConnection(providerId);
    } finally {
      inFlightTestRef.current.delete(providerId);
    }
  };

  const handleSyncProvider = async (providerId: string) => {
    if (savingSecretRef.current || inFlightSyncRef.current.has(providerId)) return;
    inFlightSyncRef.current.add(providerId);
    try {
      await syncProviderModels(providerId);
    } finally {
      inFlightSyncRef.current.delete(providerId);
    }
  };

  const handleSaveSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProvider || savingSecretRef.current) return;
    const trimmed = secretInput.trim();
    if (!trimmed) {
      setSecretNotice(activeProvider.hasSecret ? '留空不会修改现有密钥。如需移除，请点击「清除密钥」。' : '请填写有效的 API Key。');
      return;
    }
    const targetId = activeProvider.id;
    savingSecretRef.current = true;
    setSavingSecret(true);
    setSecretNotice(null);
    try {
      const res = await saveProviderSecret(targetId, trimmed);
      if (currentProviderIdRef.current !== targetId) return;
      if (!res.ok) {
        setSecretNotice(res.detail || (useAppStore.getState().backendConnected ? '保存失败' : '本地引擎未连接'));
        return;
      }
      setSecretInput('');
      setEditingSecret(false);
      setSecretNotice(
        res.storedInKeychain ? '已写入系统钥匙串' : '已保存到本机受保护密钥文件',
      );
    } finally {
      savingSecretRef.current = false;
      setSavingSecret(false);
    }
  };

  const handleClearSecret = async (targetId: string) => {
    if (savingSecretRef.current) return;
    savingSecretRef.current = true;
    setSavingSecret(true);
    setSecretNotice(null);
    try {
      const res = await saveProviderSecret(targetId, '');
      setClearSecretTargetId(null);
      if (currentProviderIdRef.current !== targetId) return;
      if (!res.ok) {
        setSecretNotice(res.detail || (useAppStore.getState().backendConnected ? '清除失败' : '本地引擎未连接'));
        return;
      }
      const stillHasSecret = Boolean(
        useAppStore.getState().providers.find((p) => p.id === targetId)?.hasSecret,
      );
      setSecretInput('');
      setEditingSecret(false);
      setSecretNotice(
        stillHasSecret
          ? '已移除本机保存的密钥，当前仍由环境变量提供'
          : '已清除本机保存的密钥',
      );
    } finally {
      savingSecretRef.current = false;
      setSavingSecret(false);
    }
  };

  const syncErrorBanner = syncError ? (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
      style={{
        borderColor: 'color-mix(in srgb, var(--tone-danger-text) 32%, transparent)',
        backgroundColor: 'var(--tone-danger-bg)',
        color: 'var(--tone-danger-text)',
      }}
    >
      <span>{syncError}</span>
      <button
        type="button"
        aria-label="关闭同步错误提示"
        onClick={clearSyncError}
        className="rounded p-0.5 hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  ) : null;

  return (
    <div className="providers-workspace">
      <div className="provider-navigation" aria-label="模型服务商">
        <header className="workspace-toolbar">
          <h1>模型与服务商</h1>
          <button
            type="button"
            disabled={savingSecret}
            onClick={openAddProvider}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            添加
          </button>
        </header>

        <div className="provider-tabs">
          {providers.map((p) => {
            const active = p.id === activeProvider?.id;
            const count = models.filter((m) => m.providerId === p.id).length;
            return (
              <button
                key={p.id}
                type="button"
                disabled={savingSecret}
                onClick={() => setSelectedId(p.id)}
                className="provider-tab"
                aria-pressed={active}
              >
                <ProviderBrandIcon providerId={p.id} name={p.name} className="size-4 shrink-0" />
                <span>{p.name}</span>
                <span className="provider-count tabular-nums">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {!activeProvider ? (
        <main className="settings-document">
          <div className="settings-content space-y-4">
            {syncErrorBanner}
            <section className="settings-section flex flex-col items-start gap-2.5 py-8">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">尚未添加模型服务商</h2>
              <p className="text-xs text-[var(--text-muted)]">
                添加一个模型服务商后，即可配置 API Key、同步目录或手动添加模型。
              </p>
              <button
                type="button"
                onClick={openAddProvider}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] transition-colors hover:bg-[var(--btn-primary-hover)]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                添加服务商
              </button>
            </section>
          </div>
        </main>
      ) : (
        <main className="settings-document">
          <div className="settings-content">
            {syncErrorBanner}
            <section className="settings-section">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
                <div className="flex items-center gap-2.5">
                  <ProviderBrandIcon
                    providerId={activeProvider.id}
                    name={activeProvider.name}
                    className="h-4 w-4 shrink-0"
                  />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    {activeProvider.name}
                  </h2>
                  {!backendConnected ? (
                    <span className="font-mono-num inline-flex items-center gap-1 rounded-md bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                      离线
                    </span>
                  ) : activeProvider.status === 'connected' && (activeProvider.hasSecret || activeProvider.protocol === 'local-cli') ? (
                    <span
                      className="font-mono-num inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: 'var(--tone-ok-bg)',
                        color: 'var(--tone-ok-text)',
                      }}
                    >
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                      已连接{activeProvider.lastLatencyMs ? ` · ${activeProvider.lastLatencyMs}ms` : ''}
                    </span>
                  ) : activeProvider.status === 'error' ? (
                    <span
                      className="font-mono-num inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: 'var(--tone-danger-bg)',
                        color: 'var(--tone-danger-text)',
                      }}
                    >
                      连接异常
                    </span>
                  ) : (
                    <span className="font-mono-num inline-flex items-center gap-1 rounded-md bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                      未测试
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {activeProvider.protocol !== 'local-cli' && (
                    <button
                      type="button"
                      disabled={isSyncing || savingSecret}
                      onClick={() => void handleSyncProvider(activeProvider.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 text-[var(--text-secondary)] ${isSyncing ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      {isSyncing ? '同步中…' : '同步模型'}
                    </button>
                  )}

                  <button
                    type="button"
                    title={activeProvider.protocol === 'local-cli' ? '只检查可执行文件，不运行命令' : '只查询模型目录，不发起对话或导入模型'}
                    disabled={isTesting || savingSecret}
                    onClick={() => void handleTestProvider(activeProvider.id)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <Activity className={`h-3.5 w-3.5 text-[var(--text-secondary)] ${isTesting ? 'animate-pulse' : ''}`} aria-hidden="true" />
                    {isTesting ? '测试中…' : activeProvider.protocol === 'local-cli' ? '检查路径' : '测试连接'}
                  </button>

                  <button
                    type="button"
                    disabled={savingSecret}
                    onClick={() => setDeleteTargetId(activeProvider.id)}
                    aria-label={`删除服务商 ${activeProvider.name}`}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-[var(--tone-danger-text)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    删除
                  </button>
                </div>
              </div>

              {pinned&&activeProvider.id===freeGatewayId&&<BillingCheck key={activeProvider.baseUrl}/>}
              <div className="provider-meta">
                <div className="provider-field">
                  <div className="text-[11px] text-[var(--text-muted)]">接入协议</div>
                  <div className="font-mono-num mt-1 font-medium text-[var(--text-primary)]">
                    {activeProvider.protocol}{isWorkBuddy(activeProvider) && ' · WorkBuddy'}
                  </div>
                </div>
                <div className="provider-field">
                  <div className="text-[11px] text-[var(--text-muted)]">接口地址</div>
                  <div className="font-mono-num mt-1 break-all text-[11px] font-medium text-[var(--text-primary)]">
                    {activeProvider.baseUrl}
                  </div>
                </div>
                <div className="provider-field">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-muted)]">
                    <div className="flex items-center gap-1">
                      <KeyRound className="h-3 w-3" aria-hidden="true" />
                      <span>API Key{isBeta ? '（本机加密保存）' : '（系统钥匙串）'}</span>
                      <InfoTooltip
                        label="密钥保存方式"
                        content="密钥保存在本机，服务商配置只保留引用名。"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      className="font-mono-num mt-1 break-all text-[11px] font-medium"
                      style={{
                        color: activeProvider.hasSecret
                          ? 'var(--tone-ok-text)'
                          : 'var(--text-secondary)',
                      }}
                    >
                      {isBeta ? (activeProvider.hasSecret ? activeProvider.secretPreview : '尚未设置') : activeProvider.hasSecret
                        ? `${activeProvider.apiKeyRef}（已存入 ${activeProvider.secretPreview}）`
                        : activeProvider.apiKeyRef}
                    </div>
                    {activeProvider.protocol !== 'local-cli' && (
                      <div className="flex items-center gap-1 whitespace-nowrap">
                        {activeProvider.hasSecret && (
                          <button
                            type="button"
                            disabled={savingSecret}
                            onClick={() => setClearSecretTargetId(activeProvider.id)}
                            className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--tone-danger-text)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            清除密钥
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={savingSecret}
                          onClick={() => {
                            setEditingSecret((v) => !v);
                            setSecretNotice(null);
                          }}
                          className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          {activeProvider.hasSecret ? '更新密钥' : '设置密钥'}
                        </button>
                      </div>
                    )}
                  </div>
                  {editingSecret && (
                    <form
                      noValidate
                      onSubmit={(e) => void handleSaveSecret(e)}
                      className="mt-2 space-y-1"
                    >
                      <div className="flex gap-1.5">
                        <input
                          disabled={savingSecret}
                          type="password"
                          aria-label={`输入 ${activeProvider.name} API Key`}
                          value={secretInput}
                          onChange={(e) => setSecretInput(e.target.value)}
                          placeholder={activeProvider.id === 'deepseek' ? '粘贴官方 API Key，保存后验证并同步模型' : '粘贴 API Key'}
                          className="font-mono-num min-w-0 flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        />
                        <button
                          disabled={savingSecret || !secretInput.trim()}
                          type="submit"
                          className="shrink-0 rounded bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)] disabled:opacity-50"
                        >
                          {savingSecret ? '连接中…' : '保存'}
                        </button>
                      </div>
                      {activeProvider.hasSecret && !secretInput.trim() && (
                        <p className="text-[10.5px] text-[var(--text-muted)]">
                          留空不会修改现有密钥
                        </p>
                      )}
                    </form>
                  )}
                  {secretNotice && (
                    <div role="status" className="mt-1.5 text-[10.5px] text-[var(--text-secondary)]">
                      {secretNotice}
                    </div>
                  )}
                </div>
              </div>

              {(providerTestFeedback[activeProvider.id] || activeProvider.lastError) && (
                <div
                  className="mt-3 rounded-lg border px-3 py-2 text-[11.5px]"
                  style={
                    providerTestFeedback[activeProvider.id]?.ok
                      ? {
                          borderColor: 'rgba(16, 185, 129, 0.3)',
                          backgroundColor: 'var(--tone-ok-bg)',
                          color: 'var(--tone-ok-text)',
                        }
                      : {
                          borderColor: 'rgba(245, 158, 11, 0.3)',
                          backgroundColor: 'var(--tone-warn-bg)',
                          color: 'var(--tone-warn-text)',
                        }
                  }
                >
                  {providerTestFeedback[activeProvider.id]?.detail ??
                    activeProvider.lastError}
                </div>
              )}
            </section>

            <section className="settings-section">
              <div className="mb-3.5 flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                    已配置的模型
                    {activeProvider.allowedModelIds && ' · 仅显示本机白名单'}
                  </h3>
                  <InfoTooltip
                    label="上下文预算说明"
                    content="最大窗口是模型的上下文上限。角色上下文预算用于分工和用量显示，不会触发自动压缩。"
                  />
                </div>
                <button
                  type="button"
                  disabled={savingSecret}
                  onClick={() => {
                    setAddModelError('');
                    setAddModelOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] transition-colors hover:bg-[var(--btn-primary-hover)] disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  添加模型
                </button>
              </div>

              {!providerModels.length ? (
                <p className="text-xs text-[var(--text-muted)]">
                  {activeProvider.protocol === 'local-cli'
                    ? '检查路径后，添加本地模型。'
                    : activeProvider.hasSecret
                      ? '尚未配置模型。点击「同步模型」获取可用目录，或手动添加模型。'
                      : '尚未配置模型。设置密钥后，点击「同步模型」或手动添加。'}
                </p>
              ) : <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] text-[11px] text-[var(--text-muted)]">
                      <th className="py-2 pr-3 font-medium">模型名称</th>
                      <th className="py-2 pr-3 font-medium">Model ID</th>
                      <th className="py-2 pr-3 font-medium">角色上下文预算</th>
                      <th className="py-2 pr-3 font-medium">最大窗口</th>
                      <th className="py-2 pr-3 font-medium">支持能力</th>
                      <th className="py-2 pr-3 font-medium">单价（元/百万 token）</th>
                      <th className="py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)]">
                    {providerModels.map((m) => (
                      <tr key={m.id}>
                        <td className="py-3 pr-3 font-medium text-[var(--text-primary)]">
                          <div className="flex items-center gap-2">
                            <ProviderBrandIcon
                              providerId={m.providerId}
                              modelId={m.modelId}
                              name={m.name}
                              className="h-3.5 w-3.5 shrink-0"
                            />
                            <span>{m.name}</span>
                          </div>
                        </td>
                        <td className="font-mono-num py-3 pr-3 text-[var(--text-secondary)]">
                          {m.modelId}
                        </td>
                        <td className="py-3 pr-3">
                          <ContextBudgetInput
                            model={m}
                            disabled={savingSecret}
                            onCommit={(val) => updateModelEffectiveContext(m.id, val)}
                          />
                        </td>
                        <td className="font-mono-num py-3 pr-3 text-[var(--text-muted)]">
                          {m.maxContextTokens.toLocaleString()}
                        </td>
                        <td className="py-3 pr-3 text-[11px] text-[var(--text-secondary)]">
                          <div className="flex flex-wrap gap-1">
                            {(
                              [
                                ['toolCalls', '工具'],
                                ['reasoning', '思考'],
                                ['vision', '视觉'],
                                ['promptCache', '缓存'],
                              ] as const
                            ).map(([cap, label]) => {
                              const enabled = Boolean(m.capabilities[cap]);
                              return (
                                <button
                                  key={cap}
                                  type="button"
                                  disabled={savingSecret}
                                  aria-pressed={enabled}
                                  onClick={() => toggleModelCapability(m.id, cap)}
                                  className={`rounded border px-1.5 py-0.5 text-[10.5px] transition-colors disabled:opacity-50 ${
                                    enabled
                                      ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]'
                                      : 'border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-muted)] opacity-60 hover:opacity-100'
                                  }`}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </td>
                        <td className="font-mono-num py-3 pr-3 text-[var(--text-secondary)]">
                          <span>{priceLabel(m)}</span>
                          <button
                            type="button"
                            disabled={savingSecret}
                            className="ml-2 underline disabled:opacity-50"
                            aria-label={`编辑${m.name}单价`}
                            onClick={() => {
                              setEditPriceError('');
                              setEditingPriceId(m.id);
                            }}
                          >
                            编辑
                          </button>
                        </td>
                        <td className="py-3 text-right">
                          <button
                            type="button"
                            disabled={savingSecret}
                            aria-label={`删除模型 ${m.name}`}
                            onClick={() => setDeleteModelTarget({ id: m.id, name: m.name })}
                            className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--tone-danger-text)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>}
            </section>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <section className="settings-section text-xs">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="font-semibold text-[var(--text-primary)]">
                    多轮续写与缓存
                  </h3>
                  <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                    更新 {activeProvider.cacheProfile.verifiedDate}
                  </span>
                </div>
                <dl className="space-y-2.5 text-[11.5px]">
                  <div className="flex justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
                    <dt className="text-[var(--text-muted)]">续写方式</dt>
                    <dd className="text-right text-[var(--text-primary)]">
                      {activeProvider.cacheProfile.sessionContinuity}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
                    <dt className="text-[var(--text-muted)]">Response ID 有效期</dt>
                    <dd className="font-mono-num text-right text-[var(--text-primary)]">
                      {activeProvider.cacheProfile.responseIdTtl}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--text-muted)]">缓存有效期</dt>
                    <dd
                      className="text-right font-medium"
                      style={{ color: 'var(--tone-warn-text)' }}
                    >
                      {activeProvider.cacheProfile.cacheTtl}
                    </dd>
                  </div>
                </dl>
              </section>

              <section className="settings-section text-xs">
                <div className="mb-3 flex items-center gap-1.5">
                  <Calculator
                    className="h-3.5 w-3.5 text-[var(--text-secondary)]"
                    aria-hidden="true"
                  />
                  <h3 className="font-semibold text-[var(--text-primary)]">
                    缓存保活费用估算
                  </h3>
                  <InfoTooltip
                    label="保活划算吗"
                    content="只有当缓存保活 30 分钟的总花费低于重新冷启动发送完整上下文的花费时，才建议开启保活。"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                  <label className="block">
                    <span className="text-[var(--text-muted)]">复用前缀（K token）</span>
                    <input
                      type="number"
                      min={0}
                      value={cacheHitTokensK}
                      onChange={(e) => setCacheHitTokensK(clampNonNeg(e.target.value, 0))}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[var(--text-muted)]">保活间隔（分钟）</span>
                    <input
                      type="number"
                      min={1}
                      value={wakeIntervalMin}
                      onChange={(e) => setWakeIntervalMin(clampNonNeg(e.target.value, 1))}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[var(--text-muted)]">新增输入（K token）</span>
                    <input
                      type="number"
                      min={0}
                      step={0.2}
                      value={newTokensK}
                      onChange={(e) => setNewTokensK(clampNonNeg(e.target.value, 0))}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[var(--text-muted)]">回复长度（K token）</span>
                    <input
                      type="number"
                      min={0}
                      step={0.1}
                      value={outputTokensK}
                      onChange={(e) => setOutputTokensK(clampNonNeg(e.target.value, 0))}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    />
                  </label>
                </div>

                <p className="mt-3 text-[11px] text-[var(--text-muted)]">
                  {providerModels.length ? `参考模型 ${providerModels[0].name}${costEval ? '' : ' · 单价不全，暂无法估算'}` : '请先添加模型并填写单价'}
                </p>
                {costEval && <div className="font-mono-num mt-2 flex flex-wrap items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2 text-[11px]">
                  <span>单次保活 {formatCny(costEval.keepAliveOnce)}</span>
                  <span>重传冷启 {formatCny(costEval.coldStart)}</span>
                  <span
                    className="font-semibold"
                    style={{
                      color:
                        costEval.netSaving >= 0
                          ? 'var(--tone-ok-text)'
                          : 'var(--tone-danger-text)',
                    }}
                  >
                    30 分钟{costEval.netSaving >= 0 ? '净省' : '多花'} {formatCny(Math.abs(costEval.netSaving))}
                  </span>
                </div>}
              </section>
            </div>
          </div>
        </main>
      )}

      {/* Add Provider Dialog */}
      {addProviderOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-provider-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeAddProvider();
          }}
          className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <form
            noValidate
            onSubmit={handleCreateProvider}
            className="w-full max-w-sm overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-popover)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <h3 id="add-provider-title" className="text-sm font-semibold">
                添加服务商
              </h3>
              <button
                type="button"
                aria-label="关闭窗口"
                onClick={closeAddProvider}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="space-y-3 p-4 text-xs">
              <div>
                <label htmlFor="np-name" className="mb-1 block text-[var(--text-secondary)]">
                  服务商名称
                </label>
                <input
                  id="np-name"
                  required
                  value={pName}
                  aria-invalid={Boolean(pNameWhitespaceError)}
                  onChange={(e) => {
                    setPName(e.target.value);
                    setPError('');
                  }}
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                />
                {pNameWhitespaceError && (
                  <p role="alert" className="mt-1 text-[var(--tone-danger-text)]">{pNameWhitespaceError}</p>
                )}
              </div>
              <div>
                <label htmlFor="np-proto" className="mb-1 block text-[var(--text-secondary)]">
                  接入协议
                </label>
                <div className="relative">
                  <select
                    id="np-proto"
                    value={pProtocol}
                    onChange={(e) => {
                      setPProtocol(e.target.value as ProviderProtocol);
                      setPError('');
                    }}
                    className="select-clean w-full cursor-pointer rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 pr-8 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                  >
                    <option value="openai-compatible">openai-compatible</option>
                    <option value="responses-api">responses-api</option>
                    <option value="anthropic-messages">anthropic-messages</option>
                    <option value="local-cli">local-cli</option>
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                    aria-hidden="true"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-[var(--text-secondary)]">
                <input type="checkbox" checked={workBuddy} onChange={e => {setWorkBuddy(e.target.checked);setPError('')}} />
                WorkBuddy 网关
              </label>
              {pinned&&<p className="text-xs text-[var(--text-secondary)]">
                当前仅使用本机 WorkBuddy 的 HY4 Flash 免费版。保存后设置密钥并同步模型。费用无法核实时暂停，不切换服务商。
              </p>}
              <div>
                <label htmlFor="np-url" className="mb-1 block text-[var(--text-secondary)]">
                  Base URL
                </label>
                <input
                  id="np-url"
                  required
                  value={pBaseUrl}
                  placeholder={pProtocol === 'local-cli' ? '填写本地命令路径' : '填写服务商提供的接口地址'}
                  aria-invalid={Boolean(configError && pBaseUrl)}
                  onChange={(e) => {
                    setPBaseUrl(e.target.value);
                    setPError('');
                  }}
                  className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                />
                {configError && pBaseUrl && <p role="alert" className="mt-1 text-[var(--tone-danger-text)]">{configError}</p>}
              </div>
              {!isBeta && <div>
                <label htmlFor="np-key" className="mb-1 block text-[var(--text-secondary)]">
                  钥匙串引用名
                </label>
                <input
                  id="np-key"
                  required
                  value={pKeyRef}
                  aria-invalid={Boolean(keyRefError)}
                  onChange={(e) => {
                    setPKeyRef(e.target.value);
                    setPError('');
                  }}
                  className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                />
                {keyRefError && <p role="alert" className="mt-1 text-[var(--tone-danger-text)]">{keyRefError}</p>}
              </div>}
              {pError && pError !== configError && pError !== keyRefError && (
                <p role="alert" className="text-[var(--tone-danger-text)]">{pError}</p>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-panel)] px-4 py-3">
              <button
                type="button"
                onClick={closeAddProvider}
                className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={Boolean(configError || keyRefError)}
                className="rounded-md bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-50"
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}

      {editingModel && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="编辑单价"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeEditPrice();
          }}
          className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <form
            noValidate
            className="w-full max-w-sm space-y-4 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 text-xs shadow-[var(--shadow-popover)]"
            onSubmit={(e) => {
              e.preventDefault();
              const { prices, error } = validatePrices(e.currentTarget);
              if (error) {
                setEditPriceError(error);
                return;
              }
              updateModelPrices(editingModel.id, prices);
              closeEditPrice();
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="break-all text-sm font-semibold">{editingModel.name}</h3>
              <button
                type="button"
                aria-label="关闭窗口"
                onClick={closeEditPrice}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <ModelPriceFields key={editingModel.id} prices={editingModel} />
            {editPriceError && (
              <p role="alert" className="text-[var(--tone-danger-text)]">{editPriceError}</p>
            )}
            <div className="flex justify-end gap-3">
              <button type="button" onClick={closeEditPrice}>取消</button>
              <button type="submit" className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[var(--btn-primary-fg)]">保存单价</button>
            </div>
          </form>
        </div>
      )}

      {/* Add Model Dialog */}
      {addModelOpen && activeProvider && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-model-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeAddModel();
          }}
          className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <form
            noValidate
            onSubmit={handleCreateModel}
            className="max-h-full w-full max-w-sm overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-popover)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <h3 id="add-model-title" className="text-sm font-semibold">
                添加模型到 {activeProvider.name}
              </h3>
              <button
                type="button"
                aria-label="关闭窗口"
                onClick={closeAddModel}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="space-y-3 p-4 text-xs">
              <div>
                <label htmlFor="am-name" className="mb-1 block text-[var(--text-secondary)]">
                  显示名称
                </label>
                <input
                  id="am-name"
                  required
                  value={mName}
                  onChange={(e) => {
                    setMName(e.target.value);
                    setAddModelError('');
                  }}
                  placeholder="填写模型显示名称"
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                />
              </div>
              <div>
                <label htmlFor="am-id" className="mb-1 block text-[var(--text-secondary)]">
                  Model ID
                </label>
                <ModelIdField
                  id="am-id"
                  provider={activeProvider}
                  value={mId}
                  onChange={(val) => {
                    setMId(val);
                    setAddModelError('');
                  }}
                  placeholder="填写服务商提供的模型 ID"
                  className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="am-eff" className="mb-1 block text-[var(--text-secondary)]">
                    角色上下文预算
                  </label>
                  <input
                    id="am-eff"
                    type="number"
                    min={1}
                    value={mEffCtx}
                    onChange={(e) => {
                      setMEffCtx(e.target.value);
                      setAddModelError('');
                    }}
                    className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                  />
                </div>
                <div>
                  <label htmlFor="am-max" className="mb-1 block text-[var(--text-secondary)]">
                    最大窗口
                  </label>
                  <input
                    id="am-max"
                    type="number"
                    min={1000}
                    value={mMaxCtx}
                    onChange={(e) => {
                      setMMaxCtx(e.target.value);
                      setAddModelError('');
                    }}
                    className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                  />
                </div>
              </div>
              <ModelPriceFields />
              {addModelError && (
                <p role="alert" className="text-[var(--tone-danger-text)]">{addModelError}</p>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-panel)] px-4 py-3">
              <button
                type="button"
                onClick={closeAddModel}
                className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-md bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)]"
              >
                添加模型
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDangerDialog
        open={deleteTargetId !== null}
        title="确认删除这个服务商？"
        consequence="删除后，该服务商下的所有模型会从可用列表移除，分工页里已经分配了这些模型的位置也会一并清空。"
        confirmLabel="确认删除"
        onConfirm={() => {
          if (deleteTargetId) deleteProvider(deleteTargetId);
          setDeleteTargetId(null);
        }}
        onCancel={() => setDeleteTargetId(null)}
      />

      <ConfirmDangerDialog
        open={deleteModelTarget !== null}
        title={`确认删除模型「${deleteModelTarget?.name ?? ''}」？`}
        consequence="删除后，该模型将从可用列表移除，分工页里已分配到该模型的位置也会清空。"
        confirmLabel="确认删除"
        onConfirm={() => {
          if (deleteModelTarget) deleteModel(deleteModelTarget.id);
          setDeleteModelTarget(null);
        }}
        onCancel={() => setDeleteModelTarget(null)}
      />

      <ConfirmDangerDialog
        open={clearSecretTargetId !== null}
        title="确认清除本机保存的密钥？"
        consequence={isBeta ? "清除后需要重新填写该服务商的 API Key。" : "清除后将从本机钥匙串移除该服务商的 API Key。如果系统中仍配置了对应环境变量，服务商将继续使用环境变量。"}
        confirmLabel="确认清除"
        pending={savingSecret}
        onConfirm={() => {
          if (clearSecretTargetId) void handleClearSecret(clearSecretTargetId);
        }}
        onCancel={() => setClearSecretTargetId(null)}
      />
    </div>
  );
}
