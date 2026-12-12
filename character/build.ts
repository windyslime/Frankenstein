// 角色生成器 · 入口
// 用法：tsx character/build.ts [--no-clips] [--variant=male|female]
// 产出：
//   · public/models/role-figure-male.glb / .json
//   · public/models/role-figure-female.glb / .json
//   · public/models/role-figure.glb / .json（与 male 保持同步以兼容旧引用）

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIP_NAMES, PALETTE, SLOT } from './src/config';
import { SampledClip, writeGlb } from './src/glb';
import { buildModel } from './src/model';
import { CharacterVariant, getVariantProfile } from './src/variants';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = resolve(root, 'public/models');
const noClips = process.argv.includes('--no-clips');
const variantArg = process.argv.find((a) => a.startsWith('--variant='))?.split('=')[1] as CharacterVariant | undefined;
const variants: CharacterVariant[] = variantArg ? [variantArg] : ['male', 'female'];

mkdirSync(outDir, { recursive: true });

for (const variant of variants) {
  const t0 = performance.now();
  const profile = getVariantProfile(variant);
  const model = buildModel(profile);

  let clips: SampledClip[] = [];
  let clipMeta: Array<Record<string, unknown>> = [];
  if (!noClips) {
    const { sampleClips } = await import('./src/clips');
    const sampled = sampleClips(model.skeleton, profile);
    clips = sampled.clips;
    clipMeta = sampled.meta;
  }

  const extras = {
    character: profile.characterName,
    variant: profile.id,
    label: profile.label,
    style: 'toon-silhouette-faceless',
    slots: SLOT,
    palette: PALETTE,
    clips: clipMeta,
    anchors: model.skeleton.anchors.map((a) => ({ name: a.name, bone: a.bone })),
  };

  const glb = writeGlb(model, clips, extras);
  const metaJson = JSON.stringify(
    {
      generator: 'character/build.ts',
      variant: profile.id,
      label: profile.label,
      stats: model.stats,
      bones: model.skeleton.bones.map((b) => b.name),
      clipNames: clips.length ? clips.map((c) => c.name) : CLIP_NAMES.map((n) => n),
      clips: clipMeta,
      palette: PALETTE,
      slots: SLOT,
    },
    null,
    2,
  );

  const fileBase = `role-figure-${variant}`;
  writeFileSync(resolve(outDir, `${fileBase}.glb`), glb);
  writeFileSync(resolve(outDir, `${fileBase}.json`), metaJson);

  if (variant === 'male') {
    writeFileSync(resolve(outDir, 'role-figure.glb'), glb);
    writeFileSync(resolve(outDir, 'role-figure.json'), metaJson);
  }

  const ms = Math.round(performance.now() - t0);
  console.log(
    `${fileBase}.glb  ${(glb.length / 1024).toFixed(0)} KB  ` +
      `${model.stats.parts} 部件 / ${model.stats.vertices} 顶点 / ${model.stats.triangles} 三角面 / ` +
      `${model.skeleton.bones.length} 骨骼 / ${clips.length} 片段  (${ms} ms)`,
  );
}
