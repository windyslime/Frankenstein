// @vitest-environment node
import {expect,it} from 'vitest';
import {proofFiles,proofSafety,kernelResult} from '../../scripts/evaluation/decathlon/proof';

const statement='## 第 1 题\n文本\n```lean\nopen Nat in\ntheorem problem1 (n : ℕ) : n = n := by\n  sorry\n```';
const file='import Mathlib.Data.Nat.Basic\nopen Nat in\ntheorem problem1 (n : ℕ) : n = n := by\n  rfl';
it('requires an unchanged registered theorem and restricts proof directives',()=>{
  const [p]=proofFiles(statement);
  expect(p.declaration).toBe('open Nat in\ntheorem problem1 (n : ℕ) : n = n := by');
  expect(proofSafety(p,file)).toBe('');
  expect(proofSafety(p,file.replace('n = n','True'))).toBeTruthy();
  for (const bad of ['#exit','macro "x" : term => `(True)','axiom bad : False','run_tac sorry','unsafe def x := 3','import Local.Theorem','set_option warningAsError false'])
    expect(proofSafety(p,bad+'\n'+file)).toBeTruthy();
});
it('requires a clean compiler and an observed theorem with exactly the permitted axioms',()=>{
  const okay="'problem1' depends on axioms: [propext, Classical.choice, Quot.sound]\nproblem1 : ∀ n : ℕ, n = n";
  expect(kernelResult(1,0,okay)).toBe(true);
  expect(kernelResult(1,0,okay.replace(/depends.*\]/,'does not depend on any axioms'))).toBe(true);
  for(const log of ['',okay+'\nwarning: declaration uses `sorry`',okay.replace('propext','badAx'),okay.split('\n')[0],okay.replaceAll('problem1','problem12')])
    expect(kernelResult(1,0,log)).toBe(false);
  expect(kernelResult(1,1,okay)).toBe(false);
});
