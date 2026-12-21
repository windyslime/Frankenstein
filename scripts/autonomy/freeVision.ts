import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { streamModelCompletion, type StreamCompletionResult } from '../../server/adapters';
import { SecretVault } from '../../server/keychain';
import type { ModelConfig, ProviderConfig } from '../../src/types/domain';
import { readBenchmarkConfig } from './config';
import {
  freeTransport,
  checkFreeChannel,
  freeModel,
  localFreeRate,
  type Receipt,
  type Rate,
} from './workBuddyFree';

const palette = { R: '#ed1818', G: '#04b835', B: '#224aee', Y: '#ffdd00' };
const invalid = '没有可复核的免费通道截图识别结果。';

export function colorChart(colors: string) {
  if (!/^[RGBY]{10}$/.test(colors)) throw Error(invalid);
  const cells = [...colors]
    .map(
      (c, i) =>
        '<rect width="120" height="120" x="' +
        (20 + 140 * (i % 5)) +
        '" y="' +
        (20 + 140 * Math.floor(i / 5)) +
        '" fill="' +
        palette[c as keyof typeof palette] +
        '"/>',
    )
    .join('');
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="300"><rect width="720" height="300" fill="white"/>' +
    cells +
    '</svg>';
  return new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng();
}
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function signature(provider: ProviderConfig, receipt: Receipt, colors: string) {
  return hash(
    JSON.stringify([
      provider.id,
      provider.baseUrl,
      receipt.model,
      receipt.rateChangedAt,
      receipt.checkedAt,
      receipt.freeUntil,
      receipt.responseCredit,
      hash(colorChart(colors)),
    ]),
  );
}
export function gridProof(
  provider: ProviderConfig,
  colors: string,
  reply: StreamCompletionResult,
  receipt: Receipt,
) {
  const seen = reply.text.replace(/\s+/g, '').toUpperCase();
  if (
    !reply.usedRealApi ||
    reply.source !== 'cloud-api' ||
    reply.error ||
    reply.incompleteStream ||
    reply.toolCalls.length ||
    reply.tokens <= 0 ||
    reply.responseModels?.length !== 1 ||
    reply.responseModels[0] !== receipt.model ||
    receipt.observed !== receipt.model ||
    provider.id + ':' + receipt.model !== freeModel ||
    seen !== colors
  )
    throw Error(invalid);
  return {
    ...receipt,
    colors: seen,
    digest: signature(provider, receipt, colors),
    tokens: reply.tokens,
    elapsed: reply.latencyMs,
  };
}

export function visionForTest(
  model: ModelConfig,
  provider: ProviderConfig,
  rate: Rate,
  value: unknown,
): ModelConfig {
  const proof = value as ReturnType<typeof gridProof>;
  if (
    !proof ||
    model.id !== freeModel ||
    model.providerId !== provider.id ||
    proof.model !== model.modelId ||
    proof.model !== rate.model ||
    proof.observed !== rate.model ||
    proof.freeUntil !== rate.freeUntil ||
    proof.credit !== 0 ||
    (proof.responseCredit !== null && proof.responseCredit !== 0) ||
    proof.rateChangedAt !== rate.rateChangedAt ||
    proof.checkedAt > rate.checkedAt ||
    proof.checkedAt < rate.rateChangedAt ||
    !(proof.tokens > 0) ||
    proof.digest !== signature(provider, proof, proof.colors)
  )
    throw Error(invalid);
  return { ...model, capabilities: { ...model.capabilities, vision: true } };
}

// A single explicit capability check, entirely separate from the benchmark.
// Nothing here changes the saved provider, credentials or app preferences.
async function checkScreenshots(root: string) {
  const dir = path.join(root, 'registrations');
  const mark = JSON.parse(fs.readFileSync(path.join(dir, 'switch-to-free.json'), 'utf8'));
  if (mark.model !== freeModel || !['direct-http-402', 'direct-unavailable'].includes(mark.cause))
    throw Error(invalid);
  const out = path.join(dir, 'free-vision.json');
  if (fs.existsSync(out)) throw Error('已有读取结果，未再次请求。');
  const options = readBenchmarkConfig(undefined, 'workbuddy-free-only');
  const { providers, models, dataDir } = options;
  if (providers.length !== 1 || models.length !== 1) throw Error(invalid);
  const [provider] = providers;
  const vault = new SecretVault(dataDir);
  const key = vault.getSecret(provider.apiKeyRef);
  if (!key) throw Error(invalid);
  const model = await checkFreeChannel(provider, models[0], key);
  const colors = Array.from({ length: 10 }, () => Object.keys(palette)[randomInt(4)]).join('');
  const image = colorChart(colors);
  fs.writeFileSync(path.join(dir, 'free-vision-input.png'), image, { flag: 'wx', mode: 0o600 });
  const send = globalThis.fetch;
  const receipts: Receipt[] = [];
  let sent = false;
  const once: typeof fetch = async (input, init) => {
    if (sent) throw Error(invalid);
    sent = true;
    return send(input, init);
  };
  globalThis.fetch = freeTransport(provider, once, localFreeRate, (r) => receipts.push(r));
  try {
    const reply = await streamModelCompletion({
      model,
      provider,
      vault,
      systemPrompt: '只读图，返回十个大写英文字母。',
      userPrompt:
        '图中两行各有五个色块。按第一行从左到右，再第二行从左到右，用 R 表示红色，B 蓝色，Y 黄色，G 绿色。只写连续十个字母，不要其他内容。',
      imageDataUrls: ['data:image/png;base64,' + image.toString('base64')],
      signal: AbortSignal.timeout(120000),
      onDelta: () => {},
    });
    if (receipts.length !== 1) throw Error(invalid);
    const evidence = gridProof(provider, colors, reply, receipts[0]);
    visionForTest(model, provider, localFreeRate(), evidence);
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o400 });
    console.log({ model: freeModel, matched: colors.length, responseCredit: evidence.responseCredit });
  } finally {
    globalThis.fetch = send;
  }
}

if (
  process.argv[1] === fileURLToPath(import.meta.url) &&
  process.argv[2] === '--check-after-switch' &&
  process.argv.length === 4
) {
  checkScreenshots(path.resolve(process.argv[3])).catch(() => {
    console.error(invalid);
    process.exitCode = 1;
  });
}
