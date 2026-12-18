import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { createProjectRegistry, defaultDataDir } from './projects.js';
import { probePipeline, resolvePipelineCommand, execPipeline } from './pipeline-command.js';
import { skillLibrary } from './pipeline-supervisor.js';

export class SkillsUsageError extends Error {}
export const SKILL_ACTIONS = ['status', 'on', 'off', 'learn', 'journal', 'rollback', 'approve', 'reject', 'disable', 'lock', 'unlock'];
const BY_ID = ['approve', 'reject', 'disable', 'lock', 'unlock'];
const MODES = ['auto', 'propose', 'observe'];
const clean = (v) => stripVTControlCharacters(String(v ?? '')).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

export function engineArgs(action, library, values) {
  const only = (name, allowed) => { if (values[name] !== undefined && !allowed) throw new SkillsUsageError(`--${name} is not valid for skills ${action}`); };
  only('id', BY_ID.includes(action)); only('mode', action === 'on'); only('to', action === 'rollback'); only('limit', action === 'journal');
  if (BY_ID.includes(action) && !values.id) throw new SkillsUsageError(`skills ${action} needs --id SKILL`);
  if (values.mode !== undefined && !MODES.includes(values.mode)) throw new SkillsUsageError(`--mode must be one of: ${MODES.join(', ')}`);
  for (const [name, min] of [['to', 0], ['limit', 1]]) {
    if (values[name] !== undefined && (!/^\d{1,9}$/.test(values[name]) || Number(values[name]) < min)) throw new SkillsUsageError(`--${name} must be an integer of at least ${min}`);
  }
  const base = ['--library', library];
  if (action === 'on' || action === 'off') return ['configure', ...base, '--mode', action === 'off' ? 'off' : values.mode ?? 'auto'];
  if (BY_ID.includes(action)) return [action, ...base, '--id', values.id];
  if (action === 'journal') return ['journal', ...base, ...(values.limit ? ['--limit', values.limit] : [])];
  if (action === 'rollback') return ['rollback', ...base, ...(values.to !== undefined ? ['--to', values.to] : [])];
  return [action, ...base];
}

function evidence(e) {
  const t = e?.treatment, c = e?.control;
  if (!t || !c || !(t.n + c.n)) return 'no evidence yet';
  // P against an arm without runs is only the prior, not a measurement.
  return `clean ${t.clean}/${t.n} vs ${c.clean}/${c.n}${t.n && c.n ? `, P=${Math.round(e.p_better * 1000) / 1000}` : ', no comparison yet'}`;
}

function statusSummary(project, value) {
  const counts = value.counts ?? {};
  // Mode off is the explicit "off" state: the engine ignores the library, so nothing new is recorded.
  const state = value.mode === 'off' ? 'off, nothing is recorded or shown' : `mode ${clean(value.mode)}`;
  const lines = [`Skills for ${clean(project.name)} (${project.id}): ${state}, revision ${value.revision}, ${value.experience ?? 0} recorded runs`,
    `  ${['proposed', 'trial', 'active', 'retired'].map((k) => `${k} ${counts[k] ?? 0}`).join(', ')}`];
  for (const s of (value.skills ?? []).filter((s) => s.status !== 'retired')) {
    lines.push(`  ${clean(s.id)} [${clean(s.status)}${s.locked ? ', locked' : ''}] ${clean(s.situation)} / ${clean(s.signal)}: ${evidence(s.evidence)}`);
  }
  gapLines(lines, value.gaps ?? []);
  return lines.join('\n') + '\n';
}

function gapLines(lines, gaps) {
  lines.push(gaps.length ? 'Open gaps:' : 'Open gaps: none');
  for (const g of gaps) lines.push(`  ${clean(g.kind)} ${clean(g.situation)}${g.signal ? ` / ${clean(g.signal)}` : ''}: ${g.hits} of ${g.runs} runs${g.skill ? ` (skill ${clean(g.skill)})` : ''}${g.skills ? ` (skills ${g.skills.map(clean).join(', ')})` : ''}`);
}

function recordingSummary(project, value) {
  const lines = [`Skills for ${clean(project.name)} (${project.id}): recording run outcomes, ${value.experience ?? 0} recorded runs; learning is off`];
  gapLines(lines, value.gaps ?? []);
  lines.push(`Turn learning on: scranton skills on --project ${project.id}`, `Stop recording: scranton skills off --project ${project.id}`);
  return lines.join('\n') + '\n';
}

function summary(action, project, value, recording) {
  if (action === 'journal') {
    const rows = value.journal ?? [];
    if (!rows.length) return 'Journal is empty\n';
    return rows.map((r) => {
      const rest = Object.entries(r).filter(([k]) => !['ts', 'revision', 'action', 'by'].includes(k)).map(([k, v]) => `${k}=${clean(typeof v === 'string' ? v : JSON.stringify(v))}`);
      return `r${r.revision} ${clean(r.ts)} ${clean(r.action)} by ${clean(r.by)}${rest.length ? ' ' + rest.join(' ') : ''}`;
    }).join('\n') + '\n';
  }
  if (action === 'learn') {
    const list = (v) => Array.isArray(v) && v.length ? v.map((x) => clean(typeof x === 'string' ? x : x?.id ?? JSON.stringify(x))).join(', ') : 'none';
    return `Learning cycle: ${recording ? 'recording only' : `mode ${clean(value.mode)}`}, revision ${value.revision}, ${value.ingested ?? 0} runs ingested\n  promoted: ${list(value.promoted)}; retired: ${list(value.retired)}; open gaps: ${(value.gaps ?? []).length}${value.skipped ? `\n  No new proposal: ${clean(value.skipped)}` : ''}\n`;
  }
  return statusSummary(project, value);
}

export async function cmdSkills(args, values, { stdout, stderr, env = process.env, cwd = process.cwd() }) {
  const usage = `skills requires ${SKILL_ACTIONS.join('|')} --project ID [--data DIR]`;
  if (args.length !== 1 || !SKILL_ACTIONS.includes(args[0]) || !values.project || values['single-hive']) throw new SkillsUsageError(usage);
  const action = args[0];
  const registry = createProjectRegistry({ dataDir: path.resolve(cwd, values.data || env.SCRANTON_DATA || defaultDataDir(env)) });
  let project;
  try { project = registry.getProject(values.project); }
  catch (err) { if (err.status === 404 || err.status === 400) throw new SkillsUsageError(`Unknown project: ${clean(values.project)} (scranton projects list shows IDs)`); throw err; }
  const { library, enabled } = skillLibrary(registry.dataDir, project.id);
  const argv = engineArgs(action, library, values);
  // Without library.json the project only records outcomes; on and off create it, status and learn read without creating it.
  if (!enabled && !['status', 'on', 'off', 'learn'].includes(action)) throw new SkillsUsageError(`Skill learning is not on for project ${project.id} (it only records run outcomes); turn it on first: scranton skills on --project ${project.id}`);
  const probe = await probePipeline({ env });
  if (!probe.available) { stderr.write(`scranton: Pipeline engine is not available: ${clean(probe.reason)}\n`); return 1; }
  const r = await execPipeline(resolvePipelineCommand({ env }), ['skills', ...argv], { env, timeoutMs: 60000 });
  if (r.code !== 0 || r.error || !r.value || r.value.status === 'error') {
    stderr.write(`scranton: Skill ${action} failed: ${clean(r.value?.failure?.message ?? r.error ?? `engine exited ${r.code}`)}\n`);
    return r.code === 2 ? 2 : 1;
  }
  const after = skillLibrary(registry.dataDir, project.id);
  const value = action === 'journal' || action === 'learn' ? r.value : { ...r.value, library, enabled: after.enabled, recording: after.recording };
  if (!values.json && value.warning) stderr.write(clean(value.warning) + '\n');
  stdout.write(values.json ? JSON.stringify(value) + '\n' : action === 'status' && after.recording ? recordingSummary(project, value) : summary(action, project, value, after.recording));
  return 0;
}
