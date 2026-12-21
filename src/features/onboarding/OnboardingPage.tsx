import { ArrowRight, Check, ChevronDown, LoaderCircle, MessageSquare, Network, Plug } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useAppStore } from '../../store/useAppStore';
import type { NavSection } from '../../types/domain';

interface OnboardingPageProps {
  onFinish: (destination?: NavSection) => void;
}

export function OnboardingPage({ onFinish }: OnboardingPageProps) {
  const pinned=useAppStore(s=>s.executionChannel==='hy4-free');
  const providers = useAppStore((s) => s.providers);
  const backendConnected = useAppStore((s) => s.backendConnected);
  const hydrateFromBackend = useAppStore((s) => s.hydrateFromBackend);
  const saveProviderSecret = useAppStore((s) => s.saveProviderSecret);

  const [providerId, setProviderId] = useState('');
  const [secret, setSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState('');
  const [error, setError] = useState('');
  const [switchNotice, setSwitchNotice] = useState('');
  const [connectedProvider, setConnectedProvider] = useState('');
  const [catalogNotice, setCatalogNotice] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);

  const cloudProviders = providers.filter((provider) => provider.protocol !== 'local-cli');
  const provider = cloudProviders.find((item) => item.id === providerId) ?? cloudProviders[0];
  const prevProviderIdRef = useRef<string | undefined>(provider?.id);

  useEffect(() => {
    const prevId = prevProviderIdRef.current;
    const nextId = provider?.id;
    if (prevId !== undefined && prevId !== nextId) {
      setSecret('');
      setError('');
      setSwitchNotice('服务商列表已更新，已清空先前输入的密钥，请确认目标服务商后重新填写。');
    }
    prevProviderIdRef.current = nextId;
  }, [provider?.id]);

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [connectedProvider]);

  const connect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!provider || !backendConnected || saving) return;
    if (!secret.trim()) {
      setError('请输入有效的 API Key。');
      return;
    }
    const targetId = provider.id;
    const targetName = provider.name;
    setSaving(true);
    setError('');
    setSwitchNotice('');
    try {
      const result = await saveProviderSecret(targetId, secret.trim(), true);
      if (result.ok) {
        setSecret('');
        if (targetId === 'deepseek') {
          const sync = useAppStore.getState().providerTestFeedback[targetId];
          setCatalogNotice(sync?.ok ? sync.detail : '模型目录未同步，请打开模型设置重试。');
        }
        setConnectedProvider(targetName);
      } else {
        setError(result.detail ?? '无法保存密钥。请检查本地引擎是否在线，再试一次。');
      }
    } finally {
      setSaving(false);
    }
  };

  if (!providers.length) {
    return (
      <main className="onboarding" aria-labelledby="onboarding-title">
        <div className="onboarding-content">
          <div className="onboarding-intro">
            <h1 id="onboarding-title" ref={heading} tabIndex={-1}>欢迎使用弗兰肯斯坦</h1>
            <p>{pinned?'本版只使用本机 WorkBuddy 提供的 HY4 Flash 免费版。也可以先浏览工作台。':'从你自己的模型开始。这里没有预设服务商或模型，你也可以先浏览工作台。'}</p>
          </div>
          <ol className="onboarding-setup">
            <li><Plug aria-hidden="true" /><div><strong>添加服务商</strong><p>{pinned?'选择 WorkBuddy 网关，填写本机接口地址，保存后设置密钥。':'选择协议，填写接口地址，保存后再设置自己的 API Key。'}</p></div></li>
            <li><Network aria-hidden="true" /><div><strong>添加模型</strong><p>{pinned?'同步模型目录。服务商连接成功后，每次调用仍会核对费用和额度。':'从服务商同步目录，或手动填写模型 ID。'}</p></div></li>
            <li><MessageSquare aria-hidden="true" /><div><strong>开始会话</strong><p>{pinned?'选择项目并创建任务。所有角色使用同一免费模型，无法核实时暂停。':'在分工中指定主控模型，再选择项目并创建任务。'}</p></div></li>
          </ol>
          <div className="onboarding-actions">
            <button type="button" className="chrome-button" onClick={() => onFinish()}>暂时跳过</button>
            <button type="button" className="chrome-button primary-button" disabled={!backendConnected}
              onClick={() => onFinish('providers')}>添加服务商 <ArrowRight size={16} aria-hidden="true" /></button>
          </div>
          {!backendConnected && <div className="onboarding-engine" role="status">
            正在连接本地引擎…
            <button type="button" onClick={() => void hydrateFromBackend()}>重试连接</button>
          </div>}
        </div>
      </main>
    );
  }

  return (
    <main className="onboarding" aria-labelledby="onboarding-title">
      <div className="onboarding-content">
        <ol className="onboarding-steps" aria-label="新手引导进度">
          <li aria-current={!connectedProvider ? 'step' : undefined}>
            <span aria-hidden="true">{connectedProvider ? <Check size={13} /> : '1'}</span>
            连接模型
          </li>
          <li aria-current={connectedProvider ? 'step' : undefined}>
            <span aria-hidden="true">2</span>
            开始使用
          </li>
        </ol>

        {connectedProvider ? (
          <>
            <div className="onboarding-intro">
              <h1 id="onboarding-title" ref={heading} tabIndex={-1}>服务商已连接</h1>
              <p>{connectedProvider} 的模型目录可访问，API Key 已保存。对话权限需在实际使用时确认。{catalogNotice || '请在模型设置中同步目录或手动添加模型。'}</p>
            </div>
            <div className="onboarding-destinations">
              <button type="button" onClick={() => onFinish('providers')}>
                <Plug size={21} strokeWidth={1.65} aria-hidden="true" />
                <span><strong>打开模型设置</strong><small>同步服务商目录，或添加可用的对话模型。</small></span>
                <ArrowRight size={16} aria-hidden="true" />
              </button>
              <button type="button" onClick={() => onFinish('rig')}>
                <Network size={21} strokeWidth={1.65} aria-hidden="true" />
                <span><strong>打开分工</strong><small>把已接入的模型分配给主控或其他角色。</small></span>
                <ArrowRight size={16} aria-hidden="true" />
              </button>
              <button type="button" onClick={() => onFinish('workbench')}>
                <MessageSquare size={20} strokeWidth={1.65} aria-hidden="true" />
                <span><strong>打开会话</strong><small>新建任务，或在输入前选择主控模型。</small></span>
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="onboarding-intro">
              <h1 id="onboarding-title" ref={heading} tabIndex={-1}>欢迎使用弗兰肯斯坦</h1>
              <p>测试只查询服务商的模型目录，不发起对话。保存后可在模型设置中管理模型。</p>
            </div>

            <form noValidate className="onboarding-form" onSubmit={(event) => void connect(event)} aria-busy={saving}>
              <div className="onboarding-field">
                <label htmlFor="onboarding-provider">服务商</label>
                <div className="onboarding-select">
                  <select
                    className="select-clean"
                    id="onboarding-provider"
                    value={provider?.id ?? ''}
                    disabled={!provider || saving}
                    onChange={(event) => {
                      prevProviderIdRef.current = event.target.value;
                      setProviderId(event.target.value);
                      setSecret('');
                      setError('');
                      setSwitchNotice('');
                    }}
                  >
                    {!provider && <option value="">暂无服务商</option>}
                    {cloudProviders.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                  <ChevronDown size={15} aria-hidden="true" />
                </div>
              </div>
              <div className="onboarding-field">
                <label htmlFor="onboarding-secret">API Key</label>
                <input
                  id="onboarding-secret"
                  type="password"
                  required
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={secret}
                  placeholder={provider?.hasSecret ? '已配置，可粘贴新密钥以更新' : '粘贴服务商提供的 API Key'}
                  aria-invalid={Boolean(error)}
                  aria-describedby={[
                    'onboarding-secret-hint',
                    error ? 'onboarding-error' : '',
                    switchNotice ? 'onboarding-switch-notice' : '',
                  ].filter(Boolean).join(' ')}
                  disabled={!provider || saving}
                  onChange={(event) => {
                    setSecret(event.target.value);
                    setError('');
                    setSwitchNotice('');
                  }}
                />
                <div id="onboarding-secret-hint" className="onboarding-hint">
                  {provider && <span>连接地址 <code>{provider.baseUrl}</code></span>}
                  {!backendConnected && (
                    <div className="onboarding-engine">
                      <span role="status">{reconnecting ? '正在连接本地引擎…' : '本地引擎连接后可测试密钥。'}</span>
                      <button type="button" disabled={reconnecting} onClick={async () => {
                        setReconnecting(true);
                        setReconnectError('');
                        try {
                          await hydrateFromBackend();
                          if (!useAppStore.getState().backendConnected) {
                            setReconnectError('仍未连接到本地引擎，请确认服务已启动后重试。');
                          }
                        } finally {
                          setReconnecting(false);
                        }
                      }}>重试连接</button>
                      {reconnectError && <span role="alert" className="onboarding-error">{reconnectError}</span>}
                    </div>
                  )}
                </div>
                {switchNotice && <p id="onboarding-switch-notice" className="onboarding-error" role="status">{switchNotice}</p>}
                {error && <p id="onboarding-error" className="onboarding-error" role="alert">{error}</p>}
              </div>
              <div className="onboarding-actions">
                <button type="button" className="chrome-button" disabled={saving} onClick={() => onFinish()}>
                  暂时跳过
                </button>
                <button type="submit" className="chrome-button primary-button" disabled={!provider || !backendConnected || saving}>
                  {saving ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <Plug size={16} aria-hidden="true" />}
                  {saving ? '正在测试连接…' : '测试并保存'}
                </button>
              </div>
            </form>
            <button type="button" className="onboarding-settings" disabled={saving} onClick={() => onFinish('providers')}>
              在模型设置中添加其他服务商 <ArrowRight size={13} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </main>
  );
}
