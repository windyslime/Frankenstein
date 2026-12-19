import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildAssignmentsFromPreset, RIG_PRESETS } from '../data/anatomicalSlots';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { BenchmarksPage } from '../features/benchmarks/BenchmarksPage';
import { CandidateModelSidebar } from '../features/rig-studio/CandidateModelSidebar';
import { ConversationStream } from '../features/workbench/ConversationStream';
import { useAppStore } from '../store/useAppStore';
import type { ModelSkillSummary, TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const SAMPLE_SCORES: ModelSkillSummary[] = [
  {
    modelId: 'minimax-m4',
    modelName: 'MiniMax-M4',
    providerName: 'MiniMax',
    characterId: 'minimax',
    overallScore: 91.2,
    totalSamples: 6,
    avgToolSuccess: 0.96,
    skills: {
      visual_webgl_ui: {
        skillId: 'visual_webgl_ui',
        score: 92,
        sampleCount: 4,
        effectiveWeight: 3.4,
        avgToolSuccess: 0.97,
        avgLatencyMs: 1400,
        avgCostCny: 0.03,
        updatedAt: '2026-12-13T00:00:00Z',
      },
      greenfield_codegen: {
        skillId: 'greenfield_codegen',
        score: 89,
        sampleCount: 2,
        effectiveWeight: 1.9,
        avgToolSuccess: 0.95,
        avgLatencyMs: 1300,
        avgCostCny: 0.02,
        updatedAt: '2026-12-13T00:00:00Z',
      },
    },
    topSkills: [
      { skillId: 'visual_webgl_ui', label: '前端/3D', score: 92, sampleCount: 4 },
      { skillId: 'greenfield_codegen', label: '新建代码', score: 89, sampleCount: 2 },
    ],
  },
];

describe('Model Action-Skill UI Surfaces', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      onboardingCompleted: true,
      backendConnected: false,
      providers: INITIAL_PROVIDERS.map((p) => ({ ...p, status: 'connected', hasSecret: true })),
      models: INITIAL_MODELS,
      rigSlots: buildAssignmentsFromPreset(RIG_PRESETS[0]),
      policyRules: INITIAL_POLICY_RULES,
      tasks: INITIAL_TASKS,
      activeTaskId: INITIAL_TASKS[0].id,
      modelScores: SAMPLE_SCORES,
    });
  });

  it('renders 8-dimension leaderboard in BenchmarksPage, supports resetting scores, and preserves empty replay notice', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ tasks: [] });
    render(<BenchmarksPage />);

    expect(screen.getByText('暂无回放记录')).toBeVisible();
    const board = screen.getByTestId('model-skill-leaderboard');
    expect(within(board).getByText('模型动作能力榜（A+C 实测融合）')).toBeInTheDocument();
    expect(within(board).getByText('前端/3D')).toBeInTheDocument();
    expect(within(board).getByText('代码盲审')).toBeInTheDocument();
    expect(within(board).getByText('96%')).toBeInTheDocument();

    await user.click(within(board).getByRole('button', { name: '重置 MiniMax-M4 评分' }));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: '确认重置' }));
    expect(useAppStore.getState().modelScores[0].totalSamples).toBe(0);
  });

  it('renders Top-2 skill badges on Rig Studio CandidateModelSidebar', () => {
    render(<CandidateModelSidebar open onSelectModel={() => {}} searchRef={null} />);
    expect(screen.getByTestId('skill-badge-minimax-m4-visual_webgl_ui')).toHaveTextContent(
      '前端/3D 92',
    );
    expect(screen.getByTestId('skill-badge-minimax-m4-greenfield_codegen')).toHaveTextContent(
      '新建代码 89',
    );
  });

  it('renders matched skills, match score, and session scope badge on ConversationStream role_spawn cards', () => {
    const task: TaskRecord = {
      ...structuredClone(INITIAL_TASKS[0]),
      stream: [
        {
          id: 'm-spawn-ui-1',
          seq: 1,
          kind: 'role_spawn',
          timestamp: '15:30:00',
          roleSpawn: {
            requestedBy: 'Claude Opus 4.6',
            approvedBy: '主控会话选角',
            newRoleTitle: '主执行',
            previousModelName: 'GPT-5.2 Codex',
            assignedModelName: 'MiniMax-M4',
            reason: '匹配 WebGL 3D 场景能力',
            matchedSkills: ['visual_webgl_ui'],
            matchScore: 92,
            scope: 'task',
          },
        },
      ],
    };
    render(<ConversationStream task={task} onOpenEvidence={() => {}} />);
    const card = screen.getByTestId('role-spawn-card');
    expect(card).toHaveTextContent('仅本会话');
    expect(card).toHaveTextContent('前端/3D · 匹配 92分');
    expect(card).toHaveTextContent('GPT-5.2 Codex → MiniMax-M4');
  });
});
