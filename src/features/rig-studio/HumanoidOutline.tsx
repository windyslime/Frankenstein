import { useEffect, useRef, useState, type CSSProperties } from 'react';
import verifyBlue from '../../assets/rig-poses/verify-blue.webp';
import type { ModelConfig, WorkMode } from '../../types/domain';
import { MODEL_CHARACTERS, resolveModelCharacter } from './modelCharacters';
import type { ModelCharacterRenderer } from './modelCharacterRenderer';
import {
  SILHOUETTE_SHOTS,
  type CameraShotId,
  type RigStage,
  type TransitionDir,
} from './silhouetteMotion';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

interface HumanoidHeroFigureProps {
  model?: ModelConfig;
  mode: WorkMode;
  stage: RigStage;
  shotId: CameraShotId;
  transitionDir: TransitionDir;
  transitionKey: number;
  parallax: { x: number; y: number };
}

export function HumanoidHeroFigure({ model, mode, stage, shotId, transitionDir, transitionKey, parallax }: HumanoidHeroFigureProps) {
  const characterId = resolveModelCharacter(model);
  // Use a plain silhouette for the verification preview even before a model
  // is assigned. This is only a mesh choice and never creates an assignment.
  const meshId = characterId ?? (shotId === 'legs' ? 'deepseek' : null);
  const character = characterId ? MODEL_CHARACTERS[characterId] : null;
  const shot = SILHOUETTE_SHOTS[shotId];
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [renderer, setRenderer] = useState<ModelCharacterRenderer | null>(null);
  const [ready, setReady] = useState(false);
  const [fallbackReason, setFallbackReason] = useState<string | null>(() =>
    typeof WebGL2RenderingContext === 'undefined' ? '当前环境不支持 WebGL2，已使用静态预览。' : null,
  );
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.(REDUCED_MOTION)?.matches ?? false);

  useEffect(() => {
    const media = window.matchMedia?.(REDUCED_MOTION);
    const onChange = () => setReducedMotion(media.matches);
    media?.addEventListener?.('change', onChange);
    return () => media?.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof WebGL2RenderingContext === 'undefined') {
      setFallbackReason('当前环境不支持 WebGL2，已使用静态预览。');
      return;
    }
    let disposed = false;
    let instance: ModelCharacterRenderer | null = null;
    void import('./modelCharacterRenderer').then(({ ModelCharacterRenderer }) => {
      if (disposed) return;
      instance = new ModelCharacterRenderer(canvas, (value) => {
        if (!disposed) {
          setReady(value);
          if (value) setFallbackReason(null);
        }
      });
      setRenderer(instance);
    }).catch((error: unknown) => {
      if (!disposed) {
        console.warn('角色舞台暂不可用，显示模型预览', error);
        setFallbackReason('3D 预览暂不可用，已使用静态预览。');
      }
    });
    return () => {
      disposed = true;
      instance?.dispose();
    };
  }, []);

  useEffect(() => {
    renderer?.setReducedMotion(reducedMotion);
    renderer?.setView(shotId, transitionDir, transitionKey);
  }, [renderer, reducedMotion, shotId, transitionDir, transitionKey]);

  useEffect(() => {
    renderer?.setMode(mode);
  }, [renderer, mode]);

  useEffect(() => {
    void renderer?.setCharacter(meshId);
  }, [renderer, meshId]);

  useEffect(() => {
    renderer?.setParallax(parallax);
  }, [renderer, parallax]);

  const poster = shotId === 'legs'
    ? (mode === 'shangyang' ? verifyBlue : shot.src)
    : character?.poster ?? shot.src;
  const imageStyle = {
    '--figure-x': `${shot.center[0] * 100}%`,
    '--figure-y': '54%',
    '--figure-height': '85%',
    '--figure-width': `${stage === 'presets' ? 42 : 38}%`,
    '--figure-flip': 1,
  } as CSSProperties;

  return (
    <div
      className="du-hero-layer du-model-layer"
      data-testid="rig-hero-figure"
      data-stage={stage}
      data-shot={shotId}
      data-character={characterId ?? 'none'}
      data-rendered={ready && Boolean(meshId)}
      data-animated={ready && Boolean(meshId) && !reducedMotion}
      data-fallback={Boolean(fallbackReason && (!ready || !meshId))}
      title={fallbackReason && (!ready || !meshId) ? fallbackReason : undefined}
      aria-hidden="true"
    >
      {character && <div className="du-figure-atmosphere" />}
      <div className="du-model-figure" data-testid="rig-model-character">
        <img className="du-figure-still" src={poster} style={imageStyle} alt="" draggable={false} />
        <canvas className="du-figure-canvas" ref={canvasRef} />
      </div>
    </div>
  );
}
