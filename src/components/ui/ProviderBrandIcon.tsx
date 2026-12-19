import { useId, useMemo } from 'react';
import anthropicSvg from '@lobehub/icons-static-svg/icons/anthropic.svg?raw';
import bailianColorSvg from '@lobehub/icons-static-svg/icons/bailian-color.svg?raw';
import chatglmColorSvg from '@lobehub/icons-static-svg/icons/chatglm-color.svg?raw';
import claudeColorSvg from '@lobehub/icons-static-svg/icons/claude-color.svg?raw';
import claudecodeColorSvg from '@lobehub/icons-static-svg/icons/claudecode-color.svg?raw';
import codexColorSvg from '@lobehub/icons-static-svg/icons/codex-color.svg?raw';
import codexSvg from '@lobehub/icons-static-svg/icons/codex.svg?raw';
import deepseekColorSvg from '@lobehub/icons-static-svg/icons/deepseek-color.svg?raw';
import doubaoColorSvg from '@lobehub/icons-static-svg/icons/doubao-color.svg?raw';
import geminiColorSvg from '@lobehub/icons-static-svg/icons/gemini-color.svg?raw';
import geminicliColorSvg from '@lobehub/icons-static-svg/icons/geminicli-color.svg?raw';
import kimiColorSvg from '@lobehub/icons-static-svg/icons/kimi-color.svg?raw';
import minimaxColorSvg from '@lobehub/icons-static-svg/icons/minimax-color.svg?raw';
import moonshotSvg from '@lobehub/icons-static-svg/icons/moonshot.svg?raw';
import ollamaSvg from '@lobehub/icons-static-svg/icons/ollama.svg?raw';
import openaiSvg from '@lobehub/icons-static-svg/icons/openai.svg?raw';
import qwenColorSvg from '@lobehub/icons-static-svg/icons/qwen-color.svg?raw';
import siliconcloudColorSvg from '@lobehub/icons-static-svg/icons/siliconcloud-color.svg?raw';
import zhipuColorSvg from '@lobehub/icons-static-svg/icons/zhipu-color.svg?raw';

interface ProviderBrandIconProps {
  providerId: string;
  modelId?: string;
  name?: string;
  className?: string;
}

const FALLBACK_CLI_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7.5 9.5L10.5 12l-3 2.5M12.5 14.5h4"/></svg>`;

const FALLBACK_GENERIC_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>`;

function resolveRawSvg(providerId: string, modelId?: string, name?: string): string {
  const modelKey = `${modelId ?? ''} ${name ?? ''}`.toLowerCase();
  const providerKey = `${providerId} ${name ?? ''}`.toLowerCase();

  // 1. Model-level official marks when a specific model is rendered
  if (modelId) {
    if (modelKey.includes('claude-code') || modelKey.includes('claudecode')) {
      return claudecodeColorSvg;
    }
    if (modelKey.includes('claude')) {
      return claudeColorSvg;
    }
    if (modelKey.includes('codex')) {
      return codexColorSvg;
    }
    if (modelKey.includes('deepseek')) {
      return deepseekColorSvg;
    }
    if (modelKey.includes('qwen') || modelKey.includes('tongyi') || modelKey.includes('千问')) {
      return qwenColorSvg;
    }
    if (modelKey.includes('chatglm')) {
      return chatglmColorSvg;
    }
    if (modelKey.includes('glm')) {
      return zhipuColorSvg;
    }
    if (modelKey.includes('minimax') || modelKey.includes('abab')) {
      return minimaxColorSvg;
    }
    if (modelKey.includes('gemini-cli') || modelKey.includes('geminicli')) {
      return geminicliColorSvg;
    }
    if (modelKey.includes('gemini')) {
      return geminiColorSvg;
    }
    if (modelKey.includes('kimi')) {
      return kimiColorSvg;
    }
    if (modelKey.includes('doubao') || modelKey.includes('豆包')) {
      return doubaoColorSvg;
    }
    if (modelKey.includes('ollama')) {
      return ollamaSvg;
    }
  }

  // 2. Provider-level official company marks
  switch (providerId) {
    case 'anthropic':
      return anthropicSvg;
    case 'openai':
      return openaiSvg;
    case 'deepseek':
      return deepseekColorSvg;
    case 'zhipu':
      return zhipuColorSvg;
    case 'bailian':
      return bailianColorSvg;
    case 'minimax':
      return minimaxColorSvg;
    case 'local-cli':
      return codexSvg;
    default:
      break;
  }

  if (providerKey.includes('anthropic')) return anthropicSvg;
  if (providerKey.includes('claude')) return claudeColorSvg;
  if (providerKey.includes('openai')) return openaiSvg;
  if (providerKey.includes('codex')) return codexColorSvg;
  if (providerKey.includes('deepseek')) return deepseekColorSvg;
  if (providerKey.includes('zhipu') || providerKey.includes('智谱') || providerKey.includes('glm')) {
    return zhipuColorSvg;
  }
  if (
    providerKey.includes('bailian') ||
    providerKey.includes('dashscope') ||
    providerKey.includes('百炼') ||
    providerKey.includes('alibaba')
  ) {
    return bailianColorSvg;
  }
  if (providerKey.includes('qwen') || providerKey.includes('千问') || providerKey.includes('通义')) {
    return qwenColorSvg;
  }
  if (providerKey.includes('minimax')) return minimaxColorSvg;
  if (providerKey.includes('kimi')) return kimiColorSvg;
  if (providerKey.includes('moonshot') || providerKey.includes('月之暗面')) return moonshotSvg;
  if (providerKey.includes('silicon') || providerKey.includes('硅基')) return siliconcloudColorSvg;
  if (providerKey.includes('doubao') || providerKey.includes('volc') || providerKey.includes('火山')) {
    return doubaoColorSvg;
  }
  if (providerKey.includes('gemini') || providerKey.includes('google')) return geminiColorSvg;
  if (providerKey.includes('ollama')) return ollamaSvg;
  if (/\b(cli|local)\b/.test(providerKey)) return FALLBACK_CLI_SVG;

  return FALLBACK_GENERIC_SVG;
}

function prepareSvg(rawSvg: string, scopeId: string): string {
  // Strip <title> so official SVGs never pollute button textContent or accessible labels
  let svg = rawSvg.replace(/<title>[\s\S]*?<\/title>/gi, '');

  // Scope internal gradient/clip IDs so multiple icons on the same page never collide
  const ids = new Set<string>();
  svg.replace(/\bid="([^"]+)"/g, (_match, id: string) => {
    ids.add(id);
    return _match;
  });

  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const scoped = `${id}-${scopeId}`;
    svg = svg
      .replace(new RegExp(`id="${escaped}"`, 'g'), `id="${scoped}"`)
      .replace(new RegExp(`url\\(#${escaped}\\)`, 'g'), `url(#${scoped})`);
  }

  // Fit parent wrapper cleanly while keeping aspect ratio and aria-hidden.
  // Scope width/height changes strictly to the opening <svg> tag and avoid matching stroke-width/stroke-height.
  svg = svg.replace(/<svg\b[^>]*>/i, (openTag) => {
    let tag = openTag.replace(/\saria-hidden="[^"]*"/i, '').replace(/\sfocusable="[^"]*"/i, '');
    tag = /(?:^|\s)width="[^"]*"/i.test(tag)
      ? tag.replace(/(^|\s)width="[^"]*"/i, '$1width="100%"')
      : tag.replace(/<svg\b/i, '<svg width="100%"');
    tag = /(?:^|\s)height="[^"]*"/i.test(tag)
      ? tag.replace(/(^|\s)height="[^"]*"/i, '$1height="100%"')
      : tag.replace(/<svg\b/i, '<svg height="100%"');
    return tag.replace(/<svg\b/i, '<svg aria-hidden="true" focusable="false"');
  });

  return svg;
}

export function ProviderBrandIcon({
  providerId,
  modelId,
  name,
  className = 'h-3.5 w-3.5 shrink-0',
}: ProviderBrandIconProps) {
  const reactId = useId();
  const scopeId = reactId.replace(/[^a-zA-Z0-9_-]/g, '');

  const html = useMemo(() => {
    const raw = resolveRawSvg(providerId, modelId, name);
    return prepareSvg(raw, scopeId);
  }, [providerId, modelId, name, scopeId]);

  return (
    <span
      aria-hidden="true"
      data-brand-icon={`${providerId}${modelId ? `:${modelId}` : ''}`}
      className={`inline-flex items-center justify-center leading-none text-[var(--text-primary)] ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
