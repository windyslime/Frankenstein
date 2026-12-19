import type { ProviderConfig } from '../../types/domain';

export function ModelIdField({ provider, id, value, onChange, placeholder, className }: {
  provider?: ProviderConfig;
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  className: string;
}) {
  const ids = provider?.allowedModelIds;
  if (!ids) {
    return (
      <input
        id={id}
        required
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        className={className}
      />
    );
  }
  return (
    <select id={id} required value={ids.includes(value) ? value : ''} onChange={e => onChange(e.target.value)}
      className={className}>
      <option value="" disabled>{ids.length ? '从本机白名单选择' : '本机白名单为空'}</option>
      {ids.map(modelId => <option key={modelId} value={modelId}>{modelId}</option>)}
    </select>
  );
}
