// Called inside the caller's restart or offline restore transaction. No
// pending provider request or external write is safe to replay automatically.
export function interruptRuns(db) {
  db.exec(`INSERT INTO audit_events
      (tenant_id,user_id,executor,action,result,space_id,shared_id,resource_id,version,target_id,detail)
      SELECT tenant_id,user_id,'worker','agent.interrupted','denied',space_id,shared_id,agent_id,agent_version,id,
        '服务重启，未完成的任务已中断' FROM agent_runs WHERE status='running';
      UPDATE agent_runs SET status='failed', interrupted=1, finished_at=CURRENT_TIMESTAMP WHERE status='running';
      UPDATE tool_calls SET status=CASE WHEN mode='write' THEN 'uncertain' ELSE 'failed' END,
        arguments=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='running';`);
}
