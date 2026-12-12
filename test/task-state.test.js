import test from 'node:test';
import assert from 'node:assert/strict';
import { taskActions, taskStatuses, transition, validPosition } from '../shared/task-state.ts';
import { parseTaskPlan, storedPlan, consistentHistory } from '../server/task-integrity.ts';

test('遍历人工至四步任务的阶段、进度和分工，操作与状态转换都不能跳步或自行验收', () => {
  for (const status of Object.keys(taskStatuses)) {
    for (let planned = 0; planned <= 4; planned++) {
      for (let step = 0; step <= planned; step++) {
        const position = { status, step };
        for (let mask = 0; mask < 8; mask++) {
          const rights = { mine: !!(mask & 1), review: !!(mask & 2), manage: !!(mask & 4) };
          const actions = taskActions(position, planned, rights);
          const expected = [];
          const working = status === 'open' && step === 0 || status === 'active' && step > 0 && step < planned;
          const reviewing = status === 'review' && step === planned;
          if (working && rights.mine) expected.push(planned ? 'run' : 'submit');
          if (reviewing && rights.review && !rights.mine) expected.push('approve', 'return');
          if (rights.manage && (working || reviewing)) expected.push('assign', 'cancel');
          if (rights.manage && working) expected.push('replan');
          assert.deepEqual([...actions.keys()].sort(), expected.sort());
          for (const [action, next] of actions) {
            assert.ok(validPosition(next, planned));
            if (action === 'run') {
              assert.deepEqual(next, { status: 'running', step });
              assert.deepEqual(transition(next, planned, 'failed'), position);
              assert.deepEqual(transition(next, planned, 'ready'), step + 1 === planned ? { status: 'review', step: planned } : null);
              assert.deepEqual(transition(next, planned, 'advance'), step + 1 < planned ? { status: 'active', step: step + 1 } : null);
            }
            if (action === 'return' || action === 'replan') assert.deepEqual(next, { status: 'open', step: 0 });
            if (action === 'assign') assert.deepEqual(next, position);
          }
        }
      }
    }
  }
  for (const steps of [null, -1, 5, 1.5]) assert.equal(validPosition({ status: 'open', step: 0 }, steps), false);
  for (const step of [-1, 3, 1.5]) assert.equal(validPosition({ status: 'running', step }, 2), false);
  assert.equal(validPosition({ status: 'unknown', step: 0 }, 0), false);
});

test('步骤输入和已存计划共用约束，解析后只保留固定字段，异常状态不能执行', () => {
  const step = { agent_id: 'agent', version: 1, task: '提取规定', q: '政策' };
  assert.deepEqual(parseTaskPlan([{ ...step, extra: 'discard', task: ' 提取规定 ' }]), [step]);
  assert.deepEqual(parseTaskPlan([{ ...step, q: undefined }]), [{ ...step, q: '' }]);
  for (const invalid of [null, {}, Array(5).fill(step), [null], [false], [{ ...step, agent_id: ' ' }],
    [{ ...step, version: '1' }], [{ ...step, version: 0 }], [{ ...step, version: 1.2 }], [{ ...step, q: false }],
    [{ ...step, task: 'x'.repeat(501) }], [{ ...step, q: 'x'.repeat(81) }], [{ ...step, q: 'a\0b' }]]) {
    assert.throws(() => parseTaskPlan(invalid));
  }
  const valid = { steps: JSON.stringify([step]), step: 0, status: 'running', running_id: 'run' };
  assert.deepEqual(storedPlan(valid), [step]);
  for (const change of [{ running_id: null }, { status: 'open' }, { steps: '{}' }, { steps: '{' }, { step: 1 }]) {
    assert.equal(storedPlan({ ...valid, ...change }), null);
  }
});

test('从创建逐步重算执行记录，核实运行关联、退回依据、重编排后的新步骤和当前进度', () => {
  const rows = [
    ['create',0,2,10], ['start',0,2,10,'a'], ['advance',1,2,11,'a'],
    ['start',1,2,11,'b'], ['failed',1,2,11,'b'], ['assign',1,2,11],
    ['start',1,2,11,'c'], ['ready',2,2,12,'c'], ['return',0,2,12],
    ['replan',0,0,10], ['submit',0,0,13], ['approve',0,0,13],
  ].map(([kind,step,planned,message_id,run_id = null], i) => ({ kind,step,planned,message_id,run_id,version: i + 1 }));
  const task = { version: rows.length, status: 'done', step: 0, planned: 0, source_id: 10, latest_id: 13, running_id: null };
  assert.equal(consistentHistory(task, rows), true);
  assert.equal(consistentHistory({ ...task, status: 'running', planned: 2, version: 2, latest_id: 10, running_id: 'a' }, rows.slice(0, 2)), true);
  for (const [i, change] of [[0, { kind: 'assign' }], [1, { run_id: null }], [2, { step: 2 }], [3, { kind: 'ready' }],
    [4, { run_id: 'a' }], [5, { planned: 3 }], [8, { message_id: 10 }], [9, { version: 11 }], [10, { message_id: 10 }],
    [11, { kind: 'return' }], [11, { run_id: 'a' }]]) {
    assert.equal(consistentHistory(task, rows.with(i, { ...rows[i], ...change })), false);
  }
});
