export const firstSteps = {
  library: '新建知识库', documents: '准备文档', agent: '配置 Agent', question: '试问与打开引用',
};
export const assessments = { supported: '原文支持', partial: '部分支持', unsupported: '原文不支持' };
type Step = keyof typeof firstSteps;
interface FirstTrial {
  sample: string;
  started: number;
  library: number;
  configuring: number;
  asking: number;
  opened: number;
  attempts: number;
  engine: 'local' | 'model';
  source: 'original' | 'excerpt';
  libraryVersion: number;
  agentVersion: number;
  revision: number;
  help?: Step[] | null;
  assessment?: keyof typeof assessments | null;
}

// Only export elapsed times and structured observations. Keep the internal
// resource identity and absolute clock readings out of the trial file.
export function firstAnswerRecord(trial: FirstTrial) {
  return {
    format: 'agent-team-first-answer-v1' as const,
    sample: trial.sample,
    elapsed_ms: trial.opened - trial.started,
    steps_ms: {
      library: trial.library - trial.started, documents: trial.configuring - trial.library,
      agent: trial.asking - trial.configuring, question: trial.opened - trial.asking,
    },
    attempts: trial.attempts, engine: trial.engine, source: trial.source,
    library_version: trial.libraryVersion, agent_version: trial.agentVersion, revision: trial.revision,
    help: trial.help ?? null, assessment: trial.assessment ?? null,
  };
}
