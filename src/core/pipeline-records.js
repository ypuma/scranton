// Public controls are position-specific. A model or tool can also return
// arbitrary data containing e.g. a "status" or "gate" property.
const fields = (names, children = {}) => Object.assign(Object.create(null),
  Object.fromEntries(names.split(' ').map(key => [key, null])), children);
const choices = values => new Set(values.split(' '));
const status = choices('running awaiting_approval suspended succeeded failed rejected cancelled');
const phase = choices('prepare plan approve_plan implement review deliver done');
const gate = choices('plan delivery');
const digest = /^[a-f0-9]{64}$/;
const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const runId = /^[a-z0-9]{8,32}$/;
const usage = fields('calls input_tokens output_tokens cached_input_tokens estimated_calls estimated_cost max_total_tokens max_llm_calls reserved_calls reserved_input_tokens reserved_tokens byAgent series');
const node = choices('prepare_workspace index_repo baseline_checks plan plan_context approve_plan select_step implement implement_context apply_edits verify review ground package approve_delivery apply_to_source finalize replan merge_wave run_lane lane_prepare lane_finish');
const riskFlags = choices('dependency_manifest_change deletes_files many_files ci_or_build_config baseline_red replan criteria_not_demonstrated criteria_without_checks checks_modified_tracked grounding_violations');
const lanes = fields('step_id title attempt', { state: choices('running passed failed cancelled merged') });
const verifiedBy = choices('checks review');
const file = fields('path added removed deviation', { action: choices('A D M create delete modify') });
const checks = fields('id required duration_s output_tail log_truncated baseline_unchanged batch_modified_tracked', {
  status: choices('passed failed timed_out error'), kind: choices('syntax lint typecheck test security other'),
});
const arm = choices('passed failed timed_out error not_run');
const reason = choices('control_failed incomplete inconsistent budget stopped workspace_changed workspace_too_large restore_failed copy_failed git_failed');
const pair = fields('id', {
  status: choices('demonstrated not_demonstrated inconclusive'), reason,
  control: arm, restored: arm, repeat_control: arm, repeat_restored: arm,
});
const grounding = fields('answer trajectory unadjusted violation_rate adjusted outputs', {
  mode: choices('observe enforce'), tier: choices('clean minor major failing'),
  violations: fields('unknown_citation unsupported_assessment unsupported_finding unseen_target unseen_edit false_absence protected_request out_of_scope_edit'),
  criteria: fields('id checks batch_modified_tracked', {
    state: choices('demonstrated met_not_demonstrated attested not_met unclear undecided'), by: choices('baseline probe review none'),
    verified_by: verifiedBy, previous: fields('id', { status: checks.status }),
  }),
  probe: fields('checks', { status: choices('not_needed demonstrated not_demonstrated inconclusive off'), reason, pairs: pair }),
});
const control = fields('schema task instructions procedure skills source_dir resumable pid engine_version', {
  node, status, phase, run_id: runId, created_at: time, updated_at: time, delivery_mode: choices('apply patch'),
  reply: fields('from text citations truncated', { kind: choices('answer question result') }),
  pending: fields('revision path plan_path diff_path replan_reason', { gate, digest, grounding, risk_flags: riskFlags, files: file }),
  progress: fields('step_count step_index step_title attempt review_round plan_revision replans_left steps_done', {
    lanes, review_pages: fields('done total'),
  }),
  failure: fields('failure_class code message', { node }), usage, checks, grounding,
  delivery: fields('applied files', { diff_sha256: digest, conflicts: fields('path reason') }),
  artifacts: fields('plan diff report_md report_json'), sandbox: fields('mode isolation image windows_mode'),
});
const events = fields('seq', {
  node, run_id: runId, ts: time,
  type: choices('absence_refuted absence_verified agent_message check_finished context criteria_decided dream_attempt edits_applied edits_rejected failure feedback gate_decided gate_waiting grounding instructions lane_finished lane_started llm_call log node_finished node_started probe_finished procedure replan_requested replanned review_page route run_finished run_reply run_resumed run_started sandbox_failed sandbox_ready skills skills_updated warning wave_merged wave_started'),
  data: fields('duration_s level code message text kind citations truncated by model usage', {
    status, gate, digest, decision: choices('approve reject'), role: choices('planner implementer reviewer refiner'),
  }),
});
export const pipelineView = fields('lastSeq hasMore live cancelling cancelError launchError stderrTail stepsDone stepsDoneExact', {
  status: control, usage, events,
  plan: fields('summary assumptions absent', {
    risks: fields('description mitigation', { severity: choices('low medium high') }),
    acceptance_criteria: fields('id text checks', { verified_by: verifiedBy }),
    steps: fields('id title description criteria context_files depends_on', { files: file }),
  }),
  review: fields('summary coverage', {
    verdict: choices('approve request_changes disabled'),
    criteria: fields('id evidence citations', { status: choices('met not_met unclear') }),
    findings: fields('path description suggestion citations', {
      severity: choices('blocking major minor info'), category: choices('correctness security tests scope maintainability'),
    }),
  }),
});

const sensitive = /^(?:api[_-]?key|access[_-]?token|token|password|secret|authorization|cookie)$/i;
export function publicRecord(value, hide, secrets, shape) {
  if (typeof value === 'string') {
    if (shape instanceof Set && shape.has(value)) return value;
    if (shape instanceof RegExp && shape.test(value) && !secrets.has(value)) return value;
    return hide(value);
  }
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => publicRecord(item, hide, secrets, shape));
  return Object.fromEntries(Object.entries(value).map(([field, item]) => {
    const declared = shape && Object.hasOwn(shape, field);
    const key = declared ? field : hide(field);
    if (item != null && sensitive.test(field)) return [key, '[REDACTED]'];
    return [key, publicRecord(item, hide, secrets, declared ? shape[field] : null)];
  }));
}

// Only user- or provider-supplied values can embed credentials. Validated
// enums, setting names and the executable paths generated here are controls.
export function configurationConflict(operator, choices, hide) {
  for (const [role, model] of Object.entries(operator.models)) {
    if (hide(model.model) !== model.model) return 'models.' + role + '.model';
    const provider = choices[role].provider;
    if (hide(provider) !== provider || model.base_url && hide(model.base_url) !== model.base_url) return 'models.' + role + '.provider';
  }
  for (const section of ['checks', 'setup']) {
    for (const [i, row] of operator[section].entries()) {
      if (hide(row.id) !== row.id) return section + '[' + i + '].id';
      if (row.argv.some(text => hide(text) !== text)) return section + '[' + i + '].command';
    }
  }
  const image = operator.sandbox.docker?.image;
  if (image && hide(image) !== image) return 'sandbox.image';
}
