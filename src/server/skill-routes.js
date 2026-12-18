import { skillLibrary } from '../core/pipeline-supervisor.js';
import { engineArgs, SkillsUsageError } from '../core/skills-cli.js';
import { json, readBody } from './control.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const SKILL_POSTS = ['on', 'off', 'learn', 'rollback', 'approve', 'reject', 'disable', 'lock', 'unlock'];

function precondition(req, action) {
  const match = req.headers['if-match'];
  if (match === undefined) return null;
  const revision = /^"skills-(0|[1-9][0-9]{0,15})"$/.exec(match)?.[1];
  if (!revision || !Number.isSafeInteger(Number(revision)) || action === 'learn') {
    throw fail(400, 'Invalid skill library revision for this action');
  }
  return revision;
}

export async function projectSkills(req, res, skillsPath, { dataDir, pipeline, jobs }) {
  const project = jobs.current(skillsPath[1]), journal = Boolean(skillsPath[2]);
  // No library.json means recording only; "on" and "off" create it, status and learn read without creating it.
  const { library, enabled } = skillLibrary(dataDir, project.id);
  if (req.method === 'GET') {
    const query = new URL(req.url, 'http://localhost').searchParams;
    if ([...query.keys()].some((k) => !journal || k !== 'limit') || query.getAll('limit').length > 1) throw fail(400, 'Unexpected query parameter');
    if (!journal) {
      // Only a first on/off changes the library's existence. If it raced
      // this read, pair the mode with a fresh view of that same library.
      let expected = enabled;
      for (let attempt = 0; attempt < 2; attempt++) {
        const status = await pipeline.skillsCommand(['status', '--library', library]);
        jobs.current(project.id);
        const info = skillLibrary(dataDir, project.id);
        if (info.enabled === expected) {
          const { learning, lastLearn } = pipeline.skills(project.id);
          json(res, 200, { ...info, learning, lastLearn, status });
          return true;
        }
        expected = info.enabled;
      }
      throw fail(409, 'Skill library changed while reading. Refresh Skills.');
    }
    const limit = query.get('limit') ?? '50';
    if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200) throw fail(400, 'limit must be an integer from 1 to 200');
    if (!enabled) throw fail(409, 'Skill learning is not on for this project');
    const history = await pipeline.skillsCommand(engineArgs('journal', library, { limit: String(Number(limit)) }));
    jobs.current(project.id);
    json(res, 200, history);
    return true;
  }
  if (journal || req.method !== 'POST') throw fail(404, 'Not found');
  const body = await readBody(req);
  if (Object.keys(body).some((key) => !['action', 'id', 'mode', 'to'].includes(key))) throw fail(400, 'Unexpected request field');
  if (!SKILL_POSTS.includes(body.action)) throw fail(400, `action must be one of: ${SKILL_POSTS.join(', ')}`);
  if (body.id !== undefined && (typeof body.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(body.id))) throw fail(400, 'Invalid skill ID');
  if (body.mode !== undefined && typeof body.mode !== 'string') throw fail(400, 'Invalid mode');
  if (body.to !== undefined && (!Number.isSafeInteger(body.to) || body.to < 0)) throw fail(400, 'to must be an integer of at least 0');
  let argv;
  try { argv = engineArgs(body.action, library, { id: body.id, mode: body.mode, to: body.to === undefined ? undefined : String(body.to) }); }
  catch (err) { if (err instanceof SkillsUsageError) throw fail(400, err.message); throw err; }
  if (!enabled && !['on', 'off', 'learn'].includes(body.action)) throw fail(409, 'Skill learning is not on for this project');
  const expected = precondition(req, body.action);
  if (expected !== null) argv.push('--expected-revision', expected);
  const result = await jobs.run(project.id, async () => {
    // Older unconditional clients stop the running job immediately. A
    // conditional request must win the revision check before it can cancel.
    if (body.action === 'off' && expected === null) await pipeline.cancelLearning(project.id);
    const value = await pipeline.skillsCommand(argv);
    if (body.action === 'off') await pipeline.cancelLearning(project.id);
    return { ...value, ...skillLibrary(dataDir, project.id) };
  });
  json(res, 200, result);
  return true;
}
