import { checkVersion, fail } from './core.js';
import { agentConfig, executionScope, resolveSource } from './agent-config.js';
import { chatFor, checkAgent, space } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { requireResource } from './resource-access.js';

// A chat member may have narrower access than the person making an assignment.
// Keep these checks inside one transaction. Never persist a permission snapshot
// or return a different member's grants, agent names or evidence to the caller.
const denied = error => [403, 404, 409, 424].includes(error.status);

function recipient(req, id) {
  const user = { id, tenant_id: req.user.tenant_id };
  const actor = { user, params: req.params };
  const path = space(actor, true);
  chatFor(actor);
  const reader = messagesFor(actor);
  const checked = new Map();
  function inspect({ agent_id, version }, execute) {
    const key = JSON.stringify([agent_id, version, execute]);
    if (checked.has(key)) return checked.get(key);
    const resource = requireResource(user, path, agent_id);
    const config = agentConfig(user, agent_id, version);
    if (!config?.sources.length) fail(409, '步骤不可用');
    if (execute) {
      checkAgent(actor, agent_id);
      checkVersion(resource, version);
      if (!resource.can_run) fail(403, '无运行权限');
      executionScope(user, path, resource, config);
    } else {
      // Review requires reading the answer, not calling its Agent. A successful
      // step needs at least one reference. Check actual matches again at delivery.
      const possible = config.sources.some(ref => {
        try { return !!resolveSource(user, path, ref); }
        catch (error) { if (!denied(error)) throw error; return false; }
      });
      if (!possible) fail(403, '步骤来源不可见');
    }
    checked.set(key, config.engine);
    return config.engine;
  }
  return (task, steps, execute) => {
    let model = false;
    for (const step of steps) {
      if (inspect(step, execute) === 'model' && execute) model = true;
    }
    reader.requireMessage(task.source_id, model);
    if (task.source_id !== task.latest_id) reader.requireMessage(task.latest_id, model);
  };
}

export function deliveryFor(req) {
  const people = new Map();
  function eligible(id, task, steps, execute) {
    try {
      if (!people.has(id)) people.set(id, recipient(req, id));
      people.get(id)(task, steps, execute);
      return true;
    } catch (error) {
      if (!denied(error)) throw error;
      return false;
    }
  }
  function issue(task, steps) {
    const review = task.status === 'review';
    const pending = review ? [] : steps.slice(task.step);
    if (!review && !eligible(task.assignee_id, task, pending, true)) {
      return '负责人无法查看任务依据或执行剩余步骤，请核对权限、分工和编排';
    }
    if (!eligible(task.reviewer_id, task, pending, false)) {
      return '验收人无法查看任务依据或结果，请核对权限或调整分工';
    }
    return null;
  }
  function ensure(task, steps) {
    const problem = issue(task, steps);
    if (problem) fail(409, problem);
  }
  return { issue, ensure };
}
