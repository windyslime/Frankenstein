export interface Attempt {
  id: string;
  profile: string;
  repetition: number;
  score: 0 | 1;
}

// Resample whole tasks keeping all five outcomes together. Five trials of
// the same problem must not count as five independent problems.
function lower95(totals: number[]) {
  let state = 0x5eeda11;
  const samples = new Float64Array(10000);
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let j = 0; j < totals.length; j++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      sum += totals[Math.floor((state >>> 0) * totals.length / 2 ** 32)];
    }
    samples[i] = sum / (totals.length * 5);
  }
  return samples.sort()[499];
}

export function assess(ids: string[], attempts: Attempt[]) {
  const tasks = new Map(ids.map(id => [id, new Map<number, number>()]));
  const rounds = Array.from({ length: 5 }, () => ({ graded: 0, passed: 0 }));
  for (const { id, repetition, score, profile } of attempts) {
    const results = tasks.get(id);
    if (!results || !profile || profile !== attempts[0].profile || results.has(repetition) ||
        !Number.isInteger(repetition) || repetition < 1 || repetition > 5 || ![0, 1].includes(score)) {
      throw new Error('任务、轮次、分数或配置不一致');
    }
    results.set(repetition, score);
    rounds[repetition - 1].graded++;
    rounds[repetition - 1].passed += score;
  }
  const complete = tasks.size === 642 && rounds.every(r => r.graded === tasks.size);
  const totals = [...tasks.values()].map(row => [...row.values()].reduce((a, b) => a + b, 0));
  const lower = complete ? lower95(totals) : null;
  return {
    reference: 0.93, rounds, complete,
    mean: complete ? totals.reduce((a, b) => a + b, 0) / (tasks.size * 5) : null,
    lower95: lower, stable: lower !== null && lower > 0.93 && rounds.every(r => r.passed / r.graded > 0.93),
  };
}
