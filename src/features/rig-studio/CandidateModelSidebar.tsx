import { ChevronDown, GripVertical, Plus, Search, X } from 'lucide-react';
import { DragEvent, type Ref, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { ModelIdField } from '../../components/ui/ModelIdField';
import { ModelPriceFields, readPrices } from '../../components/ui/ModelPriceFields';
import { priceLabel } from '../../services/pricing';
import { providerReady } from '../../data/availableModels';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import { useAppStore, useAvailableModels } from '../../store/useAppStore';
import { ModelConfig } from '../../types/domain';

type CapabilityFilter = 'all' | 'toolCalls' | 'reasoning' | 'localCli';

export function CandidateModelSidebar({ open, onSelectModel, searchRef }: {
  open: boolean;
  onSelectModel: () => void;
  searchRef: Ref<HTMLInputElement>;
}) {
  const mode = useAppStore((s) => s.mode);
  const models = useAvailableModels();
  const setActiveNav = useAppStore(s => s.setActiveNav);
  const providers = useAppStore(s => s.providers).filter(providerReady);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const modelScores = useAppStore((s) => s.modelScores);
  const selectedCandidateModelId = useAppStore((s) => s.selectedCandidateModelId);
  const setSelectedCandidateModelId = useAppStore((s) => s.setSelectedCandidateModelId);
  const selectedSlotId = useAppStore((s) => s.selectedSlotId);
  const assignModelToSlot = useAppStore((s) => s.assignModelToSlot);
  const addModel = useAppStore((s) => s.addModel);

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CapabilityFilter>('all');
  const [modalOpen, setModalOpen] = useState(false);

  const [providerId, setNewProviderId] = useState('');
  const provider = providers.find(p => p.id === providerId) ?? providers[0];
  const [newName, setNewName] = useState('');
  const [newModelId, setNewModelId] = useState('');
  const [newEffectiveCtx, setNewEffectiveCtx] = useState('96000');
  const [formError, setFormError] = useState<string | null>(null);

  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const modalFormRef = useRef<HTMLFormElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const resetModalForm = useCallback(() => {
    setNewName('');
    setNewModelId('');
    setNewEffectiveCtx('96000');
    setFormError(null);
  }, []);

  const closeModal = useCallback(() => {
    resetModalForm();
    setModalOpen(false);
  }, [resetModalForm]);

  useEffect(() => {
    if (!open && modalOpen) {
      closeModal();
    }
  }, [open, modalOpen, closeModal]);

  useEffect(() => {
    if (!modalOpen) return;
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameInputRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        closeModal();
        return;
      }
      if (e.key === 'Tab' && modalFormRef.current) {
        const focusable = Array.from(
          modalFormRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || !modalFormRef.current.contains(active))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (active === last || !modalFormRef.current.contains(active))) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      const restoreTarget = prevFocusRef.current?.isConnected ? prevFocusRef.current : addTriggerRef.current;
      if (restoreTarget?.isConnected && restoreTarget.offsetParent !== null) {
        restoreTarget.focus();
      }
    };
  }, [modalOpen, closeModal]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !e.defaultPrevented && !modalOpen && selectedCandidateModelId) {
        setSelectedCandidateModelId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalOpen, selectedCandidateModelId, setSelectedCandidateModelId]);

  const mountedByModel = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const slot of ANATOMICAL_SLOTS) {
      const mId = rigSlots[slot.id].modelId;
      if (!mId) continue;
      const list = map.get(mId) ?? [];
      const title =
        mode === 'shangyang' && slot.shangyangRoleTitle
          ? slot.shangyangRoleTitle
          : slot.roleTitle;
      list.push(title);
      map.set(mId, list);
    }
    return map;
  }, [rigSlots, mode]);

  const scoreByModelId = useMemo(
    () => new Map(modelScores.map((s) => [s.modelId, s])),
    [modelScores],
  );

  const groupedModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = models.filter((m) => {
      if (filter !== 'all' && !m.capabilities[filter]) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.providerName.toLowerCase().includes(q)
      );
    });

    const groups: { providerId: string; providerName: string; items: ModelConfig[] }[] = [];
    for (const m of filtered) {
      let grp = groups.find((g) => g.providerId === m.providerId);
      if (!grp) {
        grp = { providerId: m.providerId, providerName: m.providerName, items: [] };
        groups.push(grp);
      }
      grp.items.push(m);
    }
    return { total: filtered.length, groups };
  }, [models, filter, query]);

  const handleDragStart = (e: DragEvent<HTMLButtonElement>, model: ModelConfig) => {
    e.dataTransfer.setData('application/x-frankenstein-model', model.id);
    e.dataTransfer.setData('text/plain', model.id);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const handleRowClick = (model: ModelConfig) => {
    const next = selectedCandidateModelId === model.id ? null : model.id;
    setSelectedCandidateModelId(next);
    if (next) onSelectModel();
  };

  const handleQuickCreate = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmedName = newName.trim();
    const trimmedModelId = newModelId.trim();
    if (!provider) {
      setFormError('请先选择可用服务商。');
      return;
    }
    if (!trimmedName) {
      setFormError('请输入模型名称。');
      return;
    }
    if (!trimmedModelId) {
      setFormError('请输入 Model ID。');
      return;
    }
    const eff = Math.max(8000, Number(newEffectiveCtx) || 64000);
    setFormError(null);
    let created: ModelConfig;
    try {
      created = addModel({
        providerId: provider.id,
        name: trimmedName,
        modelId: trimmedModelId,
        maxContextTokens: eff * 2,
        effectiveContextTokens: eff,
        toolCalls: true,
        reasoning: true,
        localCli: provider.protocol === 'local-cli',
        prices: readPrices(e.currentTarget),
      });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '添加模型失败，请检查填写内容。');
      return;
    }
    if (selectedSlotId && !rigSlots[selectedSlotId]?.locked) {
      assignModelToSlot(selectedSlotId, created.id);
    }
    closeModal();
  };

  return (
    <>
    <aside id="rig-model-catalog" aria-label="可用模型栏" className="model-catalog" hidden={!open}>
      <div className="catalog-title">
        <h2>可用模型 <span className="tabular-nums">{groupedModels.total}</span></h2>
        <button
          ref={addTriggerRef}
          type="button"
          onClick={() => {
            if (providers.length) {
              resetModalForm();
              setModalOpen(true);
            } else {
              setActiveNav('providers');
            }
          }}
          className="chrome-button"
          aria-label="添加可用模型"
        >
          <Plus size={15} aria-hidden="true" /> 添加
        </button>
      </div>

      <div className="catalog-controls">
        <label className="catalog-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            ref={searchRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索模型或服务商"
            aria-label="搜索可用模型"
          />
        </label>
        <div className="catalog-filters" role="group" aria-label="按能力筛选">
          {([
            ['all', '全部'],
            ['toolCalls', '工具'],
            ['reasoning', '思考'],
            ['localCli', '命令行'],
          ] satisfies [CapabilityFilter, string][]).map(([id, label]) => (
            <button key={id} type="button" onClick={() => setFilter(id)} aria-pressed={filter === id}>{label}</button>
          ))}
        </div>
      </div>

      <div className="catalog-list">
        {!models.length ? (
          <div className="catalog-empty" role="status">
            <p>暂无可用模型</p>
            <p>连接服务商后，同步目录或手动添加对话模型。</p>
            <button type="button" className="chrome-button" onClick={() => setActiveNav('providers')}>前往模型设置</button>
          </div>
        ) : groupedModels.total === 0 && <p className="catalog-empty" role="status">没有符合条件的模型</p>}
        {groupedModels.groups.map((group) => (
          <section key={group.providerId} className="catalog-group" aria-label={group.providerName}>
            <h3>
              <ProviderBrandIcon providerId={group.providerId} name={group.providerName} className="size-4 shrink-0" />
              {group.providerName}
            </h3>
            {group.items.map((model) => {
              const roles = mountedByModel.get(model.id)?.join('、');
              const caps = [
                model.capabilities.toolCalls && '工具',
                model.capabilities.reasoning && '思考',
                model.capabilities.localCli && '命令行',
              ].filter(Boolean).join(' / ');
              const metadata = [
                `${Math.round(model.effectiveContextTokens / 1000)}K`,
                caps,
                priceLabel(model),
              ].filter(Boolean).join('　');
              const summary = scoreByModelId.get(model.id);
              const topBadges = summary?.topSkills.slice(0, 2) ?? [];
              return (
                <button
                  type="button"
                  key={model.id}
                  data-testid={`candidate-model-${model.id}`}
                  className="catalog-model"
                  draggable
                  onDragStart={(event) => handleDragStart(event, model)}
                  onClick={() => handleRowClick(model)}
                  aria-pressed={selectedCandidateModelId === model.id}
                  aria-label={`${model.name}，${model.providerName}，可拖入或点击分配`}
                  title={[
                    model.name,
                    roles,
                    metadata,
                    topBadges.length > 0
                      ? `强项：${topBadges.map((b) => `${b.label} ${Math.round(b.score)}分${b.sampleCount > 0 ? `(${b.sampleCount}次)` : ''}`).join(' · ')}`
                      : '',
                  ].filter(Boolean).join('\n')}
                >
                  <div className="catalog-model-main">
                    <GripVertical size={13} className="catalog-grip" aria-hidden="true" />
                    <span className="catalog-model-name">{model.name}</span>
                    {roles && <span className="catalog-role">{roles}</span>}
                  </div>
                  {topBadges.length > 0 && (
                    <div className="catalog-skill-row">
                      {topBadges.map((b) => (
                        <span
                          key={b.skillId}
                          data-testid={`skill-badge-${model.id}-${b.skillId}`}
                          className={`catalog-skill-badge${b.sampleCount > 0 ? ' is-measured' : ''}`}
                        >
                          {b.label} {Math.round(b.score)}
                        </span>
                      ))}
                    </div>
                  )}
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </aside>

      {/* Quick Add Model Modal rendered outside hidden aside */}
      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="quick-add-model-title"
          className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeModal();
          }}
        >
          <form
            ref={modalFormRef}
            noValidate
            onSubmit={handleQuickCreate}
            className="max-h-full w-full max-w-sm overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-popover)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <h3
                id="quick-add-model-title"
                className="text-[13px] font-semibold text-[var(--text-primary)]"
              >
                添加自定义模型
              </h3>
              <button
                type="button"
                aria-label="关闭窗口"
                onClick={closeModal}
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-3 p-4 text-xs">
              {formError && (
                <p
                  role="alert"
                  className="rounded-lg border px-2.5 py-2 text-[var(--tone-danger-text)]"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--tone-danger-text) 35%, transparent)',
                    backgroundColor: 'var(--tone-danger-bg)',
                  }}
                >
                  {formError}
                </p>
              )}
              <div>
                <label
                  htmlFor="qa-provider"
                  className="mb-1 block font-medium text-[var(--text-secondary)]"
                >
                  服务商
                </label>
                <div className="relative">
                  <select
                    id="qa-provider"
                    value={provider?.id ?? ''}
                    onChange={(e) => {
                      setNewProviderId(e.target.value);
                      setNewModelId('');
                      setFormError(null);
                    }}
                    className="select-clean w-full cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 pr-7 text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                  >
                    {providers.map((p) => (
                      <option key={p.id} value={p.id} className="bg-[var(--bg-surface)]">
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                    aria-hidden="true"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="qa-name"
                  className="mb-1 block font-medium text-[var(--text-secondary)]"
                >
                  模型名称
                </label>
                <input
                  id="qa-name"
                  ref={nameInputRef}
                  required
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    setFormError(null);
                  }}
                  placeholder="例如：MiniMax-M4-Pro"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="qa-model-id"
                  className="mb-1 block font-medium text-[var(--text-secondary)]"
                >
                  Model ID
                </label>
                <ModelIdField
                  id="qa-model-id"
                  provider={provider}
                  value={newModelId}
                  onChange={(value) => {
                    setNewModelId(value);
                    setFormError(null);
                  }}
                  placeholder="例如：MiniMax-M4"
                  className="font-mono-num w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="qa-ctx"
                  className="mb-1 block font-medium text-[var(--text-secondary)]"
                >
                  角色上下文预算 (tokens)
                </label>
                <input
                  id="qa-ctx"
                  type="number"
                  min={8000}
                  step={4000}
                  value={newEffectiveCtx}
                  onChange={(e) => setNewEffectiveCtx(e.target.value)}
                  className="font-mono-num w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                />
              </div>
              <ModelPriceFields />
            </div>

            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-panel)] px-4 py-3">
              <button
                type="button"
                onClick={closeModal}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-fg)] hover:bg-[var(--btn-primary-hover)]"
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
