import {expect,test} from 'bun:test';
import {codexTaskRequiredSubagents,codexTaskAgentInstruction,codexTaskAgentRequirementMet,codexTaskTabBudget} from '../src/pc-control/codex-tasks';

test('an explicit agent minimum is distinct from the optional maximum',()=>{
  expect(codexTaskRequiredSubagents('FENO_REQUIRED_SUBAGENTS: 2\nIndependent checks')).toBe(2);
  expect(codexTaskRequiredSubagents('Normal task')).toBe(0);
  expect(codexTaskRequiredSubagents('Normal task\nFENO_REQUIRED_SUBAGENTS: 2')).toBe(0);
  expect(()=>codexTaskRequiredSubagents('FENO_REQUIRED_SUBAGENTS: 9')).toThrow();
  expect(codexTaskAgentInstruction(3,2)).toContain('en az 2 alt ajanı');
  expect(codexTaskAgentInstruction(3)).toContain('başlatmayı dene');
  expect(codexTaskAgentInstruction(0)).toContain('Alt ajan kullanma');
});
test('root plus two agents requires two recorded starts and available capacity',()=>{
  expect(codexTaskAgentRequirementMet(2,0)).toBe(false);
  expect(codexTaskAgentRequirementMet(2,1)).toBe(false);
  expect(codexTaskAgentRequirementMet(2,2)).toBe(true);
  expect(codexTaskAgentRequirementMet(0,0)).toBe(true);
  expect(codexTaskTabBudget(3,3)).toBe(1);
  expect(codexTaskTabBudget(3,1)).toBe(3);
});
