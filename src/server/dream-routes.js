import { getAuthService } from '../core/auth.js';
import { resolveReflectionModel } from '../core/dreaming-reflection-sources.js';
import { json, readBody } from './control.js';

const fail = (status, message) => Object.assign(Error(message), { status });
const fields = ['enabled', 'intervalMinutes', 'applyPolicy', 'reflectionEnabled', 'reflectionModel', 'reflectionMaxOutputTokens', 'reflectionTimeoutSeconds'];

function precondition(req) {
  const match = req.headers['if-match'];
  if (match === undefined) return undefined;
  const revision = /^"dreams-([a-f0-9]{64})"$/.exec(match)?.[1];
  if (!revision) throw fail(400, 'Invalid Dreams revision');
  return revision;
}

function checkBody(action, body) {
  const review = action === 'proposal/apply' || action === 'proposal/reject';
  const allowed = action === 'settings' ? fields : action === 'propose' ? ['provider', 'model'] : review ? ['proposalId'] : [];
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw fail(400, 'Unexpected request field');
  if (review && (typeof body.proposalId !== 'string' || !body.proposalId || body.proposalId.length > 128)) throw fail(400, 'Proposal ID required');
  if (body.provider !== undefined && (typeof body.provider !== 'string' || typeof body.model !== 'string')) throw fail(400, 'Provider requires a model');
}

export async function projectDreams(req, res, [, projectId, action], { dreaming, jobs, auth, lastSweep }) {
  const dream = dreaming(projectId);
  if ((!action || action === 'proposal') && req.method === 'GET') {
    const status = dream.status();
    json(res, 200, action ? status.reflection : status);
    return true;
  }
  if (!action || req.method !== 'POST') throw fail(404, 'Not found');
  const expected = precondition(req), body = await readBody(req);
  jobs.current(projectId);
  checkBody(action, body);
  if (action === 'propose') {
    // Even older clients must not spend against a different budget after login.
    const snapshot = dream.schedule(expected);
    const selected = body.provider === undefined ? body.model ?? snapshot.reflectionModel : body.provider + '/' + body.model;
    const model = await resolveReflectionModel(auth ?? getAuthService(), selected);
    jobs.current(projectId);
    if (res.destroyed) return true;
    const job = dream.propose({ model }, snapshot.revision);
    void job.catch(() => {});
    json(res, 202, dream.status());
    return true;
  }
  const result = action === 'settings' ? dream.configure(body, expected)
    : action === 'proposal/apply' ? dream.applyProposal(body.proposalId, expected)
    : action === 'proposal/reject' ? dream.rejectProposal(body.proposalId, expected)
    : action === 'cancel' ? dream.cancelReflection(expected) : dream[action](expected);
  if (action === 'sweep') lastSweep.set(projectId, Date.now());
  if (action === 'settings' || action === 'rollback') lastSweep.delete(projectId);
  json(res, 200, result);
  return true;
}

export function startDreamTimer({ registry, auth, lastSweep, dreaming, current }) {
  const timer = setInterval(() => {
    let projects;
    try { projects = registry.listProjects(); } catch { return; }
    for (const { id } of projects) {
      try {
        const dream = dreaming(id), status = dream.schedule(), now = Date.now();
        if (!status.enabled) { lastSweep.delete(id); continue; }
        const last = Math.max(lastSweep.get(id) ?? 0, Date.parse(status.lastSweepAt) || 0);
        if (last && now < last + status.intervalMinutes * 60000) continue;
        const saved = dream.sweep(status.revision);
        lastSweep.set(id, now);
        if (!saved.enabled || !saved.reflectionEnabled || !saved.reflectionModel || saved.reflectionFull || saved.reflection.proposal) continue;
        void resolveReflectionModel(auth ?? getAuthService(), saved.reflectionModel).then((model) => {
          if (current(id, dream)) return dream.propose({ model }, saved.revision, true);
        }).catch(() => {});
      } catch { /* Skip busy or unavailable projects until the next tick. */ }
    }
  }, 60000);
  timer.unref();
  return timer;
}
