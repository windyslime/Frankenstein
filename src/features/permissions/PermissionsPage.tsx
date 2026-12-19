import { Check, Copy, Plus, RotateCcw, ShieldAlert, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import { PERMISSION_TIERS } from '../../data/initialPolicies';
import { useAppStore } from '../../store/useAppStore';
import { ApprovalAction, PermissionTierId } from '../../types/domain';

function yamlScalar(value: string): string {
  if (
    /^[A-Za-z0-9_./-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.endsWith('.') &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(value)
  ) {
    return value;
  }
  return JSON.stringify(value);
}

export function PermissionsPage() {
  const mode = useAppStore((s) => s.mode);
  const models = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const activePermissionTier = useAppStore((s) => s.activePermissionTier);
  const setActivePermissionTier = useAppStore((s) => s.setActivePermissionTier);
  const policyRules = useAppStore((s) => s.policyRules);
  const updatePolicyRuleAction = useAppStore((s) => s.updatePolicyRuleAction);
  const addPolicyRulePattern = useAppStore((s) => s.addPolicyRulePattern);
  const removePolicyRulePattern = useAppStore((s) => s.removePolicyRulePattern);
  const resetPolicyRules = useAppStore((s) => s.resetPolicyRules);
  const syncError = useAppStore((s) => s.syncError);
  const clearSyncError = useAppStore((s) => s.clearSyncError);

  const [pendingTurbo, setPendingTurbo] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [pendingAllowRule, setPendingAllowRule] = useState<{ id: string; category: string } | null>(null);
  const [newPatternInputs, setNewPatternInputs] = useState<Record<string, string>>({});
  const [patternErrors, setPatternErrors] = useState<Record<string, string>>({});

  const handleSelectTier = (tier: PermissionTierId) => {
    if (tier === 'turbo') {
      if (activePermissionTier === 'turbo') return;
      setPendingTurbo(true);
      return;
    }
    setActivePermissionTier(tier);
  };

  const handleAddPattern = (ruleId: string, existingPatterns: string[]) => {
    const trimmed = (newPatternInputs[ruleId] ?? '').trim();
    if (!trimmed) {
      setPatternErrors((prev) => ({ ...prev, [ruleId]: '请输入匹配项。' }));
      return;
    }
    if (existingPatterns.includes(trimmed)) {
      setPatternErrors((prev) => ({ ...prev, [ruleId]: '该匹配项已存在。' }));
      return;
    }
    addPolicyRulePattern(ruleId, trimmed);
    setNewPatternInputs((prev) => ({ ...prev, [ruleId]: '' }));
    setPatternErrors((prev) => {
      const next = { ...prev };
      delete next[ruleId];
      return next;
    });
  };

  const generatedYaml = useMemo(() => {
    const rolesYaml = ANATOMICAL_SLOTS.map((slot) => {
      const assign = rigSlots[slot.id];
      const model = models.find((m) => m.id === assign.modelId);
      const backup = models.find((m) => m.id === assign.backupModelId);
      const provider = providers.find((p) => p.id === model?.providerId);
      return [
        `  ${slot.id}:`,
        `    role: ${yamlScalar(slot.roleTitle)}`,
        `    model: ${model ? yamlScalar(`${provider?.id ?? model.providerId}/${model.modelId}`) : 'unassigned'}`,
        `    backup_models: [${backup ? yamlScalar(`${backup.providerId}/${backup.modelId}`) : ''}]`,
        `    locked: ${assign.locked}`,
      ].join('\n');
    }).join('\n');

    return [
      `mode: ${yamlScalar(mode)}`,
      '',
      'roles:',
      rolesYaml,
      '',
      'permissions:',
      `  active_profile: ${yamlScalar(activePermissionTier)}`,
      '  approvals:',
      ...policyRules.map((rule) => `    ${rule.id}: ${rule.action}`),
      '  patterns:',
      ...policyRules.map((rule) => `    ${rule.id}: ${JSON.stringify(rule.patterns)}`),
    ].join('\n');
  }, [mode, rigSlots, models, providers, policyRules, activePermissionTier]);

  return (
    <div className="settings-workspace">
      <main className="settings-document">
        <div className="settings-content">
          {syncError && (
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
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="settings-heading">
              执行权限与白名单
            </h1>
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              恢复默认
            </button>
          </div>

          <section
            aria-label="权限档位选择"
            className="permission-tiers"
          >
            {PERMISSION_TIERS.map((tier) => {
              const active = activePermissionTier === tier.id;
              return (
                <button
                  key={tier.id}
                  type="button"
                  onClick={() => handleSelectTier(tier.id)}
                  className="permission-tier"
                  aria-pressed={active}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-baseline gap-1.5">
                      <span
                        className={tier.dangerous ? 'text-xs font-semibold text-[var(--tone-danger-text)]' : 'text-xs font-semibold text-[var(--text-primary)]'}
                      >
                        {tier.cnLabel}
                      </span>
                      <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                        {tier.name}
                      </span>
                    </div>
                    {tier.dangerous && (
                      <ShieldAlert
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-danger-text)]"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {tier.summary}
                  </p>
                </button>
              );
            })}
          </section>

          <section className="settings-section">
            <div className="settings-subheading">
              操作权限规则
            </div>
            <div className="divide-y divide-[var(--border-hairline)]">
              {policyRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex flex-col gap-2.5 px-4 py-3 md:flex-row md:items-center md:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-[var(--text-primary)]">
                        {rule.category}
                      </span>
                      {rule.sensitive && (
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: 'var(--tone-warn-bg)',
                            color: 'var(--tone-warn-text)',
                          }}
                        >
                          敏感
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {rule.patterns.map((pat) => (
                        <span
                          key={pat}
                          className="font-mono-num inline-flex max-w-full items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] pr-0.5 pl-2 text-[10.5px] text-[var(--text-secondary)]"
                        >
                          <span className="break-all">{pat}</span>
                          <button
                            type="button"
                            aria-label={`删除${rule.category}的匹配项 ${pat}`}
                            onClick={() => removePolicyRulePattern(rule.id, pat)}
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-[var(--bg-hover)] hover:text-[var(--tone-danger-text)]"
                          >
                            <X className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleAddPattern(rule.id, rule.patterns);
                        }}
                        className="inline-flex items-center gap-1"
                      >
                        <input
                          type="text"
                          aria-label={`为${rule.category}添加规则`}
                          aria-invalid={Boolean(patternErrors[rule.id])}
                          value={newPatternInputs[rule.id] ?? ''}
                          onChange={(e) => {
                            setNewPatternInputs((prev) => ({
                              ...prev,
                              [rule.id]: e.target.value,
                            }));
                            setPatternErrors((prev) => {
                              if (!(rule.id in prev)) return prev;
                              const next = { ...prev };
                              delete next[rule.id];
                              return next;
                            });
                          }}
                          placeholder="+ 新增匹配"
                          className="font-mono-num w-24 rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        />
                        <button
                          type="submit"
                          aria-label={`添加规则至${rule.category}`}
                          className="flex h-5 w-5 items-center justify-center rounded border border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          <Plus className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </form>
                    </div>
                    {patternErrors[rule.id] && (
                      <p role="alert" className="mt-1 text-[10.5px] text-[var(--tone-danger-text)]">
                        {patternErrors[rule.id]}
                      </p>
                    )}
                  </div>

                  <div
                    role="group"
                    aria-label={`${rule.category}处理方式`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] p-0.5"
                  >
                    {(
                      [
                        ['allow', '直接允许'],
                        ['ask', '每次问我'],
                        ['deny', '直接拒绝'],
                      ] as [ApprovalAction, string][]
                    ).map(([act, lbl]) => (
                      <button
                        key={act}
                        type="button"
                        aria-pressed={rule.action === act}
                        onClick={() => {
                          if (rule.sensitive && act === 'allow' && rule.action !== 'allow') {
                            setPendingAllowRule({ id: rule.id, category: rule.category });
                            return;
                          }
                          updatePolicyRuleAction(rule.id, act);
                        }}
                        style={
                          rule.action === act
                            ? act === 'allow'
                              ? {
                                  backgroundColor: 'var(--tone-ok-bg)',
                                  color: 'var(--tone-ok-text)',
                                }
                              : act === 'ask'
                                ? {
                                    backgroundColor: 'var(--tone-warn-bg)',
                                    color: 'var(--tone-warn-text)',
                                  }
                                : {
                                    backgroundColor: 'var(--tone-danger-bg)',
                                    color: 'var(--tone-danger-text)',
                                  }
                            : undefined
                        }
                        className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          rule.action === act
                            ? ''
                            : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
          <details className="settings-section policy-preview">
            <summary>配置文件预览</summary>
            <YamlPreview key={generatedYaml} yaml={generatedYaml} />
          </details>

        </div>
      </main>

      <ConfirmDangerDialog
        open={pendingTurbo}
        title="确认开启全权放行（Turbo）？"
        consequence="开启后，命令执行和文件修改将按当前系统账号权限直接运行，不再逐条弹窗确认，可能改动项目外文件。"
        confirmLabel="确认开启"
        onConfirm={() => {
          setActivePermissionTier('turbo');
          setPendingTurbo(false);
        }}
        onCancel={() => setPendingTurbo(false)}
      />

      <ConfirmDangerDialog
        open={confirmReset}
        title="确认恢复默认权限规则？"
        consequence="会清空你在当前项目里新增的白名单与自定义规则，恢复成初始安全设置。"
        confirmLabel="恢复默认"
        onConfirm={() => {
          resetPolicyRules();
          setConfirmReset(false);
        }}
        onCancel={() => setConfirmReset(false)}
      />

      <ConfirmDangerDialog
        open={pendingAllowRule !== null}
        title={`确认直接允许敏感操作「${pendingAllowRule?.category ?? ''}」？`}
        consequence="开启后，匹配的敏感操作将不再弹窗确认，直接自动执行，可能带来安全或数据风险。"
        confirmLabel="确认允许"
        onConfirm={() => {
          if (pendingAllowRule) {
            updatePolicyRuleAction(pendingAllowRule.id, 'allow');
          }
          setPendingAllowRule(null);
        }}
        onCancel={() => setPendingAllowRule(null)}
      />
    </div>
  );
}

function YamlPreview({ yaml }: { yaml: string }) {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const manualText = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (status === 'failed') {
      manualText.current?.focus();
      manualText.current?.select();
    }
    if (status === 'copied') {
      const timer = window.setTimeout(() => setStatus('idle'), 1500);
      return () => window.clearTimeout(timer);
    }
  }, [status]);

  const copyYaml = async () => {
    setStatus('copying');
    try {
      await navigator.clipboard.writeText(yaml);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };

  return (
    <>
      <div className="flex items-center justify-between px-4 py-2">
        <span className="font-mono-num text-xs font-medium text-[var(--text-primary)]">
          frankenstein.yaml
        </span>
        <button
          type="button"
          onClick={copyYaml}
          disabled={status === 'copying'}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
        >
          {status === 'copied' ? (
            <>
              <Check className="h-3 w-3 text-[var(--tone-ok-text)]" aria-hidden="true" />
              已复制
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" aria-hidden="true" />
              {status === 'copying' ? '复制中…' : '复制'}
            </>
          )}
        </button>
      </div>
      {status === 'failed' ? (
        <>
          <p role="status" className="px-4 pb-2 text-xs text-[var(--tone-warn-text)]">
            无法写入剪贴板，请手动复制下方配置。
          </p>
          <textarea
            ref={manualText}
            aria-label="手动复制配置"
            readOnly
            value={yaml}
            wrap="off"
            className="font-mono-num block h-80 w-full bg-[var(--bg-panel)] px-4 py-2 text-[11px] leading-5 text-[var(--text-secondary)] select-text"
          />
        </>
      ) : (
        <pre className="font-mono-num max-h-80 overflow-auto px-4 pb-4 text-[11px] leading-5 text-[var(--text-secondary)] select-text">
          {yaml}
        </pre>
      )}
    </>
  );
}
