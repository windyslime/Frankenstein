// 分工角色预览页：交互模式 + 逐帧导出接口（供 capture.cjs 调用）。

import { CharacterStage } from '../../src/features/rig-studio/character/characterStage';
import type { ShotDef, ShotName } from '../../src/features/rig-studio/character/cameraRig';
import { ROLE_ACTIONS, type RoleName } from '../../src/features/rig-studio/character/roles';

const params = new URLSearchParams(location.search);
const MODEL_VARIANT = params.get('model') === 'female' ? 'female' : 'male';
const GLB_URL = new URL(`../../../public/models/role-figure-${MODEL_VARIANT}.glb`, import.meta.url).href;
const CAPTURE = params.has('capture');

const canvas = document.getElementById('stage') as HTMLCanvasElement;
const wrap = document.getElementById('stage-wrap') as HTMLElement;
const hud = document.getElementById('hud') as HTMLElement;

interface ViewSpec {
  shot?: ShotName;
  custom?: ShotDef;
  label?: string;
  role?: RoleName;
  action?: string;
  at?: number;
}

interface TimelineStep {
  t: number;
  role?: RoleName;
  action?: string;
  shot?: ShotName;
  brand?: string | null;
}

interface TimelineSpec {
  width: number;
  height: number;
  fps: number;
  duration: number;
  steps: TimelineStep[];
  captions?: boolean;
}

const FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';

const compose = (w: number, h: number): { out: HTMLCanvasElement; ctx: CanvasRenderingContext2D } => {
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  return { out, ctx };
};

async function boot(): Promise<void> {
  const stage = await CharacterStage.create({
    glbUrl: GLB_URL,
    canvas,
    container: wrap,
    background: '#ffffff',
    pixelRatio: CAPTURE ? Number(params.get('pr') ?? 2) : undefined,
    preserveDrawingBuffer: true,
  });

  const setSize = (w: number, h: number): void => {
    wrap.style.width = `${w}px`;
    wrap.style.height = `${h}px`;
    wrap.style.flex = 'none';
    stage.resize(w, h);
  };

  // ---------- 导出接口 ----------
  const api = {
    stage,
    clipNames: stage.clipNames,

    /** 多视角联系表：用于检查人物一致性、侧脸与手势。 */
    sheet(views: ViewSpec[], cellW: number, cellH: number, cols: number): string {
      setSize(cellW, cellH);
      const rows = Math.ceil(views.length / cols);
      const { out, ctx } = compose(cellW * cols, cellH * rows);
      views.forEach((v, i) => {
        if (v.role) stage.setRole(v.role, { shot: false, blend: 0, startAt: v.at });
        if (v.action) stage.setAction(v.action, { blend: 0, startAt: v.at });
        if (v.custom) stage.rig.setShot(v.custom, { immediate: true });
        else stage.rig.setShot(v.shot ?? 'full', { immediate: true });
        stage.update(0);
        const x = (i % cols) * cellW;
        const y = Math.floor(i / cols) * cellH;
        ctx.drawImage(canvas, x, y, cellW, cellH);
        ctx.strokeStyle = '#e7e7e9';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);
        if (v.label) {
          ctx.fillStyle = '#626269';
          ctx.font = `13px ${FONT}`;
          ctx.fillText(v.label, x + 12, y + 22);
        }
      });
      return out.toDataURL('image/png');
    },

    /** 按时间线逐帧渲染：先 begin，再分批 next（避免一次返回过大）。 */
    framesBegin(spec: TimelineSpec): number {
      const { width, height, fps, duration, steps } = spec;
      setSize(width, height);
      stage.setAction('overview', { blend: 0, startAt: 1e3 });
      stage.setShot('full', { immediate: true });
      stage.setBrandColor(steps.find((s) => s.brand !== undefined)?.brand ?? null);
      const sorted = [...steps].sort((a, b) => a.t - b.t);
      const total = Math.round(duration * fps);
      const { out, ctx } = compose(width, height);
      let next = 0;
      let label = '';
      let brand: string | null = null;
      let index = 0;
      const step = (): string => {
        const t = index / fps;
        while (next < sorted.length && sorted[next].t <= t + 1e-6) {
          const s = sorted[next++];
          if (s.role) {
            stage.setRole(s.role);
            label = ROLE_ACTIONS[s.role].label;
          }
          if (s.action) {
            stage.setAction(s.action);
            label = s.action;
          }
          if (s.shot) stage.setShot(s.shot);
          if (s.brand !== undefined) {
            stage.setBrandColor(s.brand);
            brand = s.brand;
          }
        }
        stage.update(index === 0 ? 0 : 1 / fps);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(canvas, 0, 0, width, height);
        if (spec.captions !== false) {
          const pad = Math.round(width * 0.028);
          ctx.font = `600 ${Math.round(height * 0.026)}px ${FONT}`;
          ctx.fillStyle = '#1b1b1e';
          ctx.fillText(label, pad, height - pad);
          if (brand) {
            const w = ctx.measureText(label).width;
            ctx.fillStyle = brand;
            ctx.beginPath();
            ctx.arc(pad + w + 14, height - pad - 8, 6, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        index++;
        return out.toDataURL('image/png');
      };
      frameState = { total, step };
      return total;
    },

    framesNext(count: number): string[] {
      if (!frameState) return [];
      const out: string[] = [];
      for (let i = 0; i < count && out.length < frameState.total; i++) out.push(frameState.step());
      return out;
    },
  };
  let frameState: { total: number; step: () => string } | null = null;
  (window as unknown as { __preview: typeof api }).__preview = api;

  if (CAPTURE) {
    document.getElementById('bar')?.remove();
    wrap.style.flex = 'none';
    (window as unknown as { __ready: boolean }).__ready = true;
    return;
  }

  // ---------- 交互模式 ----------
  const roles = document.getElementById('roles') as HTMLElement;
  const brand = document.getElementById('brand') as HTMLInputElement;
  const widthInput = document.getElementById('width') as HTMLInputElement;
  const play = document.getElementById('play') as HTMLButtonElement;
  const buttons = new Map<RoleName, HTMLButtonElement>();
  (Object.keys(ROLE_ACTIONS) as RoleName[]).forEach((role) => {
    const b = document.createElement('button');
    b.textContent = ROLE_ACTIONS[role].label;
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => {
      stage.setBrandColor(brand.value);
      stage.setRole(role);
      buttons.forEach((btn, r) => btn.setAttribute('aria-pressed', String(r === role)));
    });
    roles.appendChild(b);
    buttons.set(role, b);
  });
  brand.addEventListener('input', () => stage.setBrandColor(brand.value));
  widthInput.addEventListener('input', () => {
    wrap.style.width = `${widthInput.value}px`;
    stage.resize();
  });
  new ResizeObserver(() => stage.resize()).observe(wrap);

  const sample: Array<[number, RoleName]> = [
    [0, 'overview'],
    [2.2, 'master'],
    [5.4, 'supervise'],
    [8.2, 'overview'],
    [10.2, 'master'],
    [10.6, 'overview'],
    [11.0, 'supervise'],
    [11.4, 'overview'],
  ];
  let timers: number[] = [];
  play.addEventListener('click', () => {
    timers.forEach((t) => window.clearTimeout(t));
    timers = [];
    stage.setBrandColor(brand.value);
    const t0 = performance.now();
    sample.forEach(([t, role]) => {
      timers.push(
        window.setTimeout(() => {
          stage.setRole(role);
          buttons.forEach((btn, r) => btn.setAttribute('aria-pressed', String(r === role)));
        }, t * 1000),
      );
    });
    timers.push(window.setTimeout(() => play.removeAttribute('aria-pressed'), (sample[sample.length - 1][0] + 2) * 1000));
    play.setAttribute('aria-pressed', 'true');
    void t0;
  });

  stage.setBrandColor(brand.value);
  stage.setRole('overview', { shotImmediate: true, blend: 0, startAt: 1e3 });
  stage.start();
  const tick = (): void => {
    const role = stage.currentRole;
    hud.innerHTML = role
      ? `<b>${ROLE_ACTIONS[role].label}</b> · ${stage.currentClip} · ${stage.blending ? '混合中' : '稳定'}`
      : '';
    requestAnimationFrame(tick);
  };
  tick();
  (window as unknown as { __ready: boolean }).__ready = true;
}

boot().catch((err) => {
  console.error(err);
  hud.textContent = `加载失败：${err instanceof Error ? err.message : String(err)}`;
  (window as unknown as { __ready: boolean }).__ready = true;
});
