import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import App from '../App';
import { buildAssignmentsFromPreset, RIG_PRESETS } from '../data/anatomicalSlots';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { INITIAL_MODELS } from './models';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { INITIAL_TASKS } from './initialTasks';
import { MODEL_CHARACTERS } from '../features/rig-studio/modelCharacters';
import {
  sampleSilhouette,
  stillSilhouette,
} from '../features/rig-studio/silhouetteMotion';
import verifyBlue from '../assets/rig-poses/verify-blue.webp';
import verifyGold from '../assets/rig-poses/verify-gold.webp';
import { useAppStore } from '../store/useAppStore';

describe('Gemini silhouette motion', () => {
  it('starts the incoming limb action ahead of the camera and settles on the original art', () => {
    const from = [stillSilhouette('hub')];

    const incoming = sampleSilhouette(from, 'head', .1, 1).find(({ id }) => id === 'head');
    expect(incoming?.gesture).toBeLessThan(1);
    expect(incoming?.push).toBe(-.13);
    expect(incoming?.opacity).toBe(0);

    const main = sampleSilhouette(from, 'head', .4, 1);
    expect(main[1].opacity).toBeGreaterThan(0);
    expect(main[1].push).toBeGreaterThan(-.13);
    expect(main.reduce((sum, layer) => sum + layer.opacity, 0)).toBeCloseTo(1);

    expect(sampleSilhouette(from, 'head', 1, 1)).toEqual([stillSilhouette('head')]);
  });

  it('keeps the composited frame when interrupted or reversed', () => {
    const midway = sampleSilhouette([stillSilhouette('head')], 'legs', .37, 1);
    const reversed = sampleSilhouette(midway, 'head', 0, -1);

    expect(reversed.find(({ id }) => id === 'head')).toEqual(midway[0]);
    expect(reversed.find(({ id }) => id === 'legs')).toEqual(midway[1]);

    const redirected = sampleSilhouette(reversed, 'chest', .32, -1);
    expect(redirected.reduce((sum, layer) => sum + layer.opacity, 0)).toBeCloseTo(1);
    expect(sampleSilhouette(redirected, 'chest', 1, -1)).toEqual([stillSilhouette('chest')]);
  });
});

describe('RigStudio page continuous transition interactions', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      activeNav: 'rig',
      mode: 'frankenstein',
      theme: 'light',
      onboardingCompleted: true,
      providers: INITIAL_PROVIDERS.map(p => ({ ...p, status: 'connected', hasSecret: true })),
      models: INITIAL_MODELS,
      activePresetId: RIG_PRESETS[0].id,
      rigSlots: buildAssignmentsFromPreset(RIG_PRESETS[0]),
      tasks: INITIAL_TASKS,
      activeTaskId: INITIAL_TASKS[0].id,
      activePermissionTier: 'sandbox',
      policyRules: INITIAL_POLICY_RULES,
      selectedCandidateModelId: null,
      selectedSlotId: 'head',
    });
  });

  it('places click feedback at the pointer and restarts it for keyboard activation', () => {
    const { container } = render(<App />);
    const marker = () => container.querySelector('.du-click');
    fireEvent.click(screen.getByTestId('hud-card-chest'), { detail: 1, clientX: 92, clientY: 165 });
    const first = marker();
    expect(first).toHaveStyle({ left: '92px', top: '165px' });
    const tab = screen.getByRole('button', { name: '总览' });
    tab.getBoundingClientRect = () => new DOMRect(360, 16, 64, 32);
    fireEvent.click(tab);
    expect(marker()).not.toBe(first);
    expect(marker()).toHaveStyle({ left: '392px', top: '32px' });
    expect(marker()).toHaveAttribute('aria-hidden', 'true');
    fireEvent.animationEnd(marker()!);
    expect(marker()).toBeNull();
  });

  it('keeps the same 3D stage and selects the assigned model with each shot', async () => {
    const user = userEvent.setup();
    render(<App />);

    const hero = screen.getByTestId('rig-hero-figure');
    expect(hero).toHaveAttribute('data-shot', 'head');
    const figure = screen.getByTestId('rig-model-character');
    const canvas = figure.querySelector('canvas');
    expect(canvas).toBeInTheDocument();
    const image = figure.querySelector('img');
    expect(image).toHaveAttribute('src', MODEL_CHARACTERS.claude.poster);

    // Normal switch: head -> chest -> legs
    await user.click(screen.getByTestId('hud-card-chest'));
    expect(hero).toHaveAttribute('data-shot', 'chest');
    expect(image).toHaveAttribute('src', MODEL_CHARACTERS.glm.poster);

    await user.click(screen.getByTestId('hud-card-legs'));
    expect(hero).toHaveAttribute('data-shot', 'legs');
    expect(hero).toHaveAttribute('data-character', 'gpt');
    expect(image).toHaveAttribute('src', verifyGold);

    await user.click(screen.getByRole('button', { name: '商鞅' }));
    expect(hero.closest('.app-shell')).toHaveAttribute('data-mode', 'shangyang');
    expect(image).toHaveAttribute('src', verifyBlue);
    expect(hero.closest('.du-stage')).toHaveAttribute('data-mode', 'shangyang');
    expect(hero.querySelector('canvas')).toBe(canvas);
    expect(screen.getByTestId('hud-card-legs')).toHaveTextContent('验结果');
    await user.click(screen.getByRole('button', { name: '弗兰肯斯坦' }));
    expect(hero.closest('.app-shell')).toHaveAttribute('data-mode', 'frankenstein');

    // Reverse switch: legs -> head
    await user.click(screen.getByTestId('hud-card-head'));
    expect(hero).toHaveAttribute('data-shot', 'head');

    // Rapid consecutive switching across roles & stages
    await user.click(screen.getByTestId('hud-card-right_arm'));
    await user.click(screen.getByTestId('hud-card-eyes'));
    await user.click(screen.getByTestId('hud-card-torso'));
    expect(hero).toHaveAttribute('data-shot', 'torso');

    // Stage switching: configure -> presets -> hub
    await user.click(screen.getByRole('button', { name: '方案选择' }));
    expect(hero).toHaveAttribute('data-stage', 'presets');
    expect(hero).toHaveAttribute('data-shot', 'presets');

    await user.click(screen.getByRole('button', { name: '总览' }));
    expect(hero).toHaveAttribute('data-stage', 'hub');
    expect(hero).toHaveAttribute('data-shot', 'hub');
    expect(hero.querySelector('canvas')).toBe(canvas);
  });
});
