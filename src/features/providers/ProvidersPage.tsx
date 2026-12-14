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
import { useEffect, useMemo, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { InfoTooltip } from '../../components/ui/InfoTooltip';
import { ModelIdField } from '../../components/ui/ModelIdField';
import { ModelPriceFields, readPrices } from '../../components/ui/ModelPriceFields';
import { formatCny, priceLabel, rate } from '../../services/pricing';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { workBuddyConfigError } from '../../services/workbuddy';
import { useAppStore } from '../../store/useAppStore';
import { ProviderProtocol } from '../../types/domain';

export function ProvidersPage() {
  const providers = useAppStore((s) => s.providers);
  const models = useAppStore((s) => s.models);
  const testProviderConnection = useAppStore((s) => s.testProviderConnection);
  const syncProviderModels = useAppStore((s) => s.syncProviderModels);
  const toggleModelCapability = useAppStore((s) => s.toggleModelCapability);
  const saveProviderSecret = useAppStore((s) => s.saveProviderSecret);
  const providerTestFeedback = useAppStore((s) => s.providerTestFeedback);
  const backendConnected = useAppStore((s) => s.backendConnected);
  const deleteProvider = useAppStore((s) => s.deleteProvider);
  const addProvider = useAppStore((s) => s.addProvider);
  const addModel = useAppStore((s) => s.addModel);
  const updateModelPrices = useAppStore(s => s.updateModelPrices);
  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const editingModel = models.find(m => m.id === editingPriceId);
  const updateModelEffectiveContext = useAppStore(
    (s) => s.updateModelEffectiveContext,
  );

  const [selectedId, setSelectedId] = useState(providers[0]?.id ?? '');
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [addProviderOpen, setAddProviderOpen] = useState(false);
  const [addModelOpen, setAddModelOpen] = useState(false);
  const [editingSecret, setEditingSecret] = useState(false);
  const [secretInput, setSecretInput] = useState('');
  const [secretNotice, setSecretNotice] = useState<string | null>(null);
  const [syncingModels, setSyncingModels] = useState(false);

  const [pName, setPName] = useState('');
  const [pProtocol, setPProtocol] = useState<ProviderProtocol>('openai-compatible');
  const [pBaseUrl, setPBaseUrl] = useState('https://api.example.com/v1');
  const [pKeyRef, setPKeyRef] = useState('KEYCHAIN://CUSTOM_API_KEY');

  const [mName, setMName] = useState('');
  const [mId, setMId] = useState('');
  const [mMaxCtx, setMMaxCtx] = useState('128000');
  const [mEffCtx, setMEffCtx] = useState('64000');

  const [cacheHitTokensK, setCacheHitTokensK] = useState(48);
  const [newTokensK, setNewTokensK] = useState(1.2);
  const [outputTokensK, setOutputTokensK] = useState(0.4);
  const [wakeIntervalMin, setWakeIntervalMin] = useState(4);

  const activeProvider =
    providers.find((p) => p.id === selectedId) ?? providers[0];
  const [savingSecret, setSavingSecret] = useState(false);
  useEffect(() => {
    setSecretInput('');
    setEditingSecret(false);
    setSecretNotice(null);
  }, [activeProvider?.id]);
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
    const keepAliveOnce =
      (cacheHitTokensK / 1000) * cached +
      (newTokensK / 1000) * input +
      (outputTokensK / 1000) * output;
    const coldStart =
      ((cacheHitTokensK + newTokensK) / 1000) * input +
      (outputTokensK / 1000) * output;
    const keepAliveCount = Math.max(1, Math.floor(30 / Math.max(1, wakeIntervalMin)));
    const netSaving = coldStart - keepAliveOnce * keepAliveCount;
    return { keepAliveOnce, coldStart, netSaving };
  }, [cacheHitTokensK, newTokensK, outputTokensK, wakeIntervalMin, providerModels]);

  const configError = workBuddyConfigError({ name: pName, baseUrl: pBaseUrl, protocol: pProtocol });

  const handleCreateProvider = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pName.trim() || configError) return;
    const created = addProvider({
      name: pName.trim(),
      protocol: pProtocol,
      baseUrl: pBaseUrl.trim(),
      apiKeyRef: pKeyRef.trim(),
      accentColor: '#98a0ae',
    });
    setSelectedId(created.id);
    setPName('');
    setAddProviderOpen(false);
  };

  const handleCreateModel = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!activeProvider || !mName.trim() || !mId.trim()) return;
    addModel({
      providerId: activeProvider.id,
      name: mName.trim(),
      modelId: mId.trim(),
      maxContextTokens: Number(mMaxCtx) || 128000,
      effectiveContextTokens: Number(mEffCtx) || 64000,
      toolCalls: true,
      reasoning: true,
      localCli: activeProvider.protocol === 'local-cli',
      prices: readPrices(e.currentTarget),
    });
    setMName('');
    setMId('');
    setAddModelOpen(false);
  };

  return (
    <div className="providers-workspace">
      <div className="provider-navigation" aria-label="模型服务商">
        <header className="workspace-toolbar">
          <h1>模型与服务商</h1>
          <button
            type="button"
            onClick={() => setAddProviderOpen(true)}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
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

      {activeProvider && (
        <main className="settings-document">
          <div className="settings-content">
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
                  {backendConnected && activeProvider.status === 'connected' && (activeProvider.hasSecret || activeProvider.protocol === 'local-cli') && (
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
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {activeProvider.protocol !== 'local-cli' && (
                    <button
                      type="button"
                      disabled={syncingModels}
                      onClick={async () => {
                        setSyncingModels(true);
                        try {
                          await syncProviderModels(activeProvider.id);
                        } finally {
                          setSyncingModels(false);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 text-[var(--text-secondary)] ${syncingModels ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      {syncingModels ? '同步中…' : '同步模型'}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void testProviderConnection(activeProvider.id)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Activity className="h-3.5 w-3.5 text-[var(--text-secondary)]" aria-hidden="true" />
                    测试连接
                  </button>

                  <button
                    type="button"
                    onClick={() => setDeleteTargetId(activeProvider.id)}
                    aria-label={`删除服务商 ${activeProvider.name}`}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-[var(--tone-danger-text)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    删除
                  </button>
                </div>
              </div>

              <div className="provider-meta">
                <div className="provider-field">
                  <div className="text-[11px] text-[var(--text-muted)]">接入协议</div>
                  <div className="font-mono-num mt-1 font-medium text-[var(--text-primary)]">
                    {activeProvider.protocol}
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
                      <span>API Key（系统钥匙串）</span>
                      <InfoTooltip
                        label="密钥保存方式"
                        content="API Key 存在操作系统钥匙串里，配置文件只保留引用名，导出日志时会自动脱敏。"
                      />
                    </div>
                    {activeProvider.protocol !== 'local-cli' && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingSecret((v) => !v);
                          setSecretNotice(null);
                        }}
                        className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {activeProvider.hasSecret ? '更新密钥' : '设置密钥'}
                      </button>
                    )}
                  </div>
                  <div
                    className="font-mono-num mt-1 break-all text-[11px] font-medium"
                    style={{
                      color: activeProvider.hasSecret
                        ? 'var(--tone-ok-text)'
                        : 'var(--text-secondary)',
                    }}
                  >
                    {activeProvider.hasSecret
                      ? `${activeProvider.apiKeyRef}（已存入 ${activeProvider.secretPreview}）`
                      : activeProvider.apiKeyRef}
                  </div>
                  {editingSecret && (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (savingSecret) return;
                        setSavingSecret(true);
                        setSecretNotice(null);
                        const res = await saveProviderSecret(
                          activeProvider.id,
                          secretInput,
                        );
                        setSavingSecret(false);
                        if (!res.ok) {
                          setSecretNotice(res.detail || (backendConnected ? '保存失败' : '本地引擎未连接'));
                          return;
                        }
                        setSecretInput('');
                        setEditingSecret(false);
                        setSecretNotice(
                          !secretInput.trim() ? '已清除本机保存的密钥' : res.storedInKeychain ? '已写入系统钥匙串' : '已保存到本机受保护密钥文件',
                        );
                      }}
                      className="mt-2 flex gap-1.5"
                    >
                      <input
                        disabled={savingSecret}
                        type="password"
                        aria-label={`输入 ${activeProvider.name} API Key`}
                        value={secretInput}
                        onChange={(e) => setSecretInput(e.target.value)}
                        placeholder={activeProvider.id === 'deepseek' ? '粘贴官方 API Key，保存后验证并同步模型' : '粘贴 API Key'}
                        className="font-mono-num min-w-0 flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:outline-none"
                      />
                      <button
                        disabled={savingSecret || (!activeProvider.hasSecret && !secretInput.trim())}
                        type="submit"
                        className="shrink-0 rounded bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-fg)]"
                      >
                        {savingSecret ? '连接中…' : activeProvider.hasSecret && !secretInput.trim() ? '清除密钥' : '保存'}
                      </button>
                    </form>
                  )}
                  {secretNotice && (
                    <div className="mt-1.5 text-[10.5px] text-[var(--text-secondary)]">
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
                  onClick={() => setAddModelOpen(true)}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] transition-colors hover:bg-[var(--btn-primary-hover)]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  添加模型
                </button>
              </div>

              {!providerModels.length ? (
                <p className="text-xs text-[var(--text-muted)]">
                  {activeProvider.protocol === 'local-cli' ? '测试连接后，添加本地模型。' : '尚未配置模型。设置密钥后，点击「同步模型」或手动添加。'}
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
                      <th className="py-2 font-medium">单价（元/百万 token）</th>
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
                          <input
                            type="number"
                            aria-label={`${m.name}角色上下文预算`}
                            min={8000}
                            max={m.maxContextTokens}
                            step={8000}
                            value={m.effectiveContextTokens}
                            onChange={(e) =>
                              updateModelEffectiveContext(
                                m.id,
                                Number(e.target.value) || m.effectiveContextTokens,
                              )
                            }
                            className="font-mono-num w-28 rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] focus:outline-none"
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
                                  aria-pressed={enabled}
                                  onClick={() => toggleModelCapability(m.id, cap)}
                                  className={`rounded border px-1.5 py-0.5 text-[10.5px] transition-colors ${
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
                        <td className="font-mono-num py-3 text-[var(--text-secondary)]">
                          <span>{priceLabel(m)}</span>
                          <button type="button" className="ml-2 underline" aria-label={`编辑${m.name}单价`}
                            onClick={() => setEditingPriceId(m.id)}>编辑</button>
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
                      value={cacheHitTokensK}
                      onChange={(e) => setCacheHitTokensK(Number(e.target.value) || 0)}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[var(--text-muted)]">保活间隔（分钟）</span>
                    <input
                      type="number"
                      min={1}
                      value={wakeIntervalMin}
                      onChange={(e) => setWakeIntervalMin(Number(e.target.value) || 1)}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[var(--text-muted)]">新增输入（K token）</span>
                    <input
                      type="number"
                      step={0.2}
                      value={newTokensK}
                      onChange={(e) => setNewTokensK(Number(e.target.value) || 0)}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)]"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[var(--text-muted)]">回复长度（K token）</span>
                    <input
                      type="number"
                      step={0.1}
                      value={outputTokensK}
                      onChange={(e) => setOutputTokensK(Number(e.target.value) || 0)}
                      className="font-mono-num mt-1 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-[var(--text-primary)]"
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <form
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
                onClick={() => setAddProviderOpen(false)}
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
                  onChange={(e) => setPName(e.target.value)}
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="np-proto" className="mb-1 block text-[var(--text-secondary)]">
                  接入协议
                </label>
                <div className="relative">
                  <select
                    id="np-proto"
                    value={pProtocol}
                    onChange={(e) => setPProtocol(e.target.value as ProviderProtocol)}
                    className="select-clean w-full cursor-pointer rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 pr-8 text-[var(--text-primary)] focus:outline-none"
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
              <div>
                <label htmlFor="np-url" className="mb-1 block text-[var(--text-secondary)]">
                  Base URL
                </label>
                <input
                  id="np-url"
                  required
                  value={pBaseUrl}
                  aria-invalid={Boolean(configError)}
                  onChange={(e) => setPBaseUrl(e.target.value)}
                  className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
                />
                {configError && <p role="alert" className="mt-1 text-[var(--tone-danger-text)]">{configError}</p>}
              </div>
              <div>
                <label htmlFor="np-key" className="mb-1 block text-[var(--text-secondary)]">
                  钥匙串引用名
                </label>
                <input
                  id="np-key"
                  required
                  value={pKeyRef}
                  onChange={(e) => setPKeyRef(e.target.value)}
                  className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-panel)] px-4 py-3">
              <button
                type="button"
                onClick={() => setAddProviderOpen(false)}
                className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={Boolean(configError)}
                className="rounded-md disabled:opacity-50 bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)]"
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}

      {editingModel && (
        <div role="dialog" aria-modal="true" aria-label="编辑单价" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form className="w-full max-w-sm space-y-4 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 text-xs shadow-[var(--shadow-popover)]"
            onSubmit={e => {
              e.preventDefault();
              updateModelPrices(editingModel.id, readPrices(e.currentTarget));
              setEditingPriceId(null);
            }}>
            <h3 className="break-all text-sm font-semibold">{editingModel.name}</h3>
            <ModelPriceFields prices={editingModel} />
            <div className="flex justify-end gap-3">
              <button type="button" onClick={() => setEditingPriceId(null)}>取消</button>
              <button type="submit" className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[var(--btn-primary-fg)]">保存单价</button>
            </div>
          </form>
        </div>
      )}

      {/* Add Model Dialog */}
      {addModelOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-model-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <form
            onSubmit={handleCreateModel}
            className="max-h-full w-full max-w-sm overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-popover)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <h3 id="add-model-title" className="text-sm font-semibold">
                添加模型到 {activeProvider?.name}
              </h3>
              <button
                type="button"
                aria-label="关闭窗口"
                onClick={() => setAddModelOpen(false)}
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
                  onChange={(e) => setMName(e.target.value)}
                  placeholder="例如：GLM-5-Turbo"
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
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
                  onChange={setMId}
                  placeholder="例如：glm-5-turbo"
                  className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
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
                    value={mEffCtx}
                    onChange={(e) => setMEffCtx(e.target.value)}
                    className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="am-max" className="mb-1 block text-[var(--text-secondary)]">
                    最大窗口
                  </label>
                  <input
                    id="am-max"
                    type="number"
                    value={mMaxCtx}
                    onChange={(e) => setMMaxCtx(e.target.value)}
                    className="font-mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1.5 text-[var(--text-primary)] focus:outline-none"
                  />
                </div>
              </div>
              <ModelPriceFields />
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-panel)] px-4 py-3">
              <button
                type="button"
                onClick={() => setAddModelOpen(false)}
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
    </div>
  );
}
