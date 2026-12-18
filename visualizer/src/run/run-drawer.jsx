// The New run drawer: the engine choice for a new chat, the team form (request, workspace, Workflow gates,
// execution, models, Advanced) and the Pipeline form. Rendered from run-form-store.js, model-picker-store.js and
// pipeline-form-store.js; control-panel.js starts the run. The element ids of the old drawer are kept.
import { Dictation } from '../shared/dictation.jsx';
import { dialogTrigger, submitKey } from '../shared/focus.js';
import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Code } from '@astryxdesign/core/Code';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Disclosure, DrawerShell, focusField } from '../shared/drawer-shell.jsx';
import { HStack } from '@astryxdesign/core/HStack';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { StatusLine } from '../status-line.jsx';
import { useStore } from '../use-store.js';

// a Selector shows its placeholder for an empty value: the default choice gets a value of its own
const NONE = '__none';
const toSelector = (options) => options.map((o) => (o.type === 'section' ? { ...o, options: toSelector(o.options) } : { ...o, value: o.value || NONE }));
const fromSelector = (v) => (v === NONE || v == null ? '' : v);
const bad = (on) => (on ? { type: 'error' } : undefined);

const control = (id) => {
  const el = document.getElementById(id);
  return el?.matches('input, textarea, button, select, [tabindex]') ? el : el?.querySelector('input, textarea, button, [role="combobox"]') ?? el;
};
function Fieldset({ id, legend, summary, children, ...rest }) {
  return (
    <Disclosure id={id} title={legend} summary={summary} {...rest}>
      <VStack as="fieldset" gap={3}>
        <legend className="sr-only">{legend}</legend>
        {children}
      </VStack>
    </Disclosure>
  );
}

const Hint = ({ id, children, ...rest }) => <Text type="supporting" display="block" id={id} {...rest}>{children}</Text>;

// ------------------------------------------------------------ team
function Gates({ w, form }) {
  return (
    <Fieldset id="workflow-fields" legend="Workflow" summary={w.bad ? 'Check stages' : countOf(w.rows.filter(g => g.on).length, 'gate')} aria-describedby="f-gates-summary" data-demo={String(w.demo)}>
      <Collapsible defaultIsOpen={false} trigger={<Text weight="semibold">How stages run</Text>}>
        <Hint>The gates check each developer turn. Gates with the same stage number run in parallel; stages run in ascending order.</Hint>
      </Collapsible>
      <VStack gap={1} as="ul" id="f-gate-list" aria-label="Gates">
        {w.rows.map((g) => (
          <HStack key={g.id} as="li" gap={2} vAlign="center" data-gate={g.id} title={g.description || undefined}>
            <CheckboxInput id={`f-gate-${g.id}`} label={<>{g.name} <Text type="supporting">{g.title}</Text></>} value={g.on} isDisabled={g.disabled}
              onChange={(on) => form.setGate(g.id, on)} aria-invalid={g.invalid || undefined} />
            <TextInput id={`f-stage-${g.id}`} label="Stage" aria-label={g.stageLabel} value={g.stage} onChange={(v) => form.setStage(g.id, v)}
              inputMode="numeric" maxLength={2} autoComplete="off" isDisabled={g.stageDisabled} status={bad(g.invalid)}
              />
          </HStack>
        ))}
      </VStack>
      <Text type="supporting" display="block" id="f-gates-summary" aria-live="polite" data-tone={w.summary.tone || undefined}>{w.summary.text}</Text>
      {w.note && <Hint id="f-gates-config">{w.note}</Hint>}
    </Fieldset>
  );
}

const SANDBOXES = [
  { value: 'scranton', label: 'Scranton sandbox', hint: "default: agent commands run in Scranton's own sandbox on this computer" },
  { value: 'docker', label: 'Docker container', hint: 'optional: agent commands run in a container; requires Docker and a local sandbox image' },
  { value: 'host', label: 'Trusted host', hint: 'no sandbox: agent commands run on this computer with your user rights' },
];
const PERMISSIONS = [
  { value: 'ask', label: 'Ask', hint: 'default: reads of paths you named are allowed; other reads, writes and protected paths wait for your click' },
  { value: 'auto', label: 'Auto-approve', hint: 'reads outside the project and tool approvals are allowed; writes and protected paths wait for your click' },
  { value: 'bypass', label: 'Bypass', hint: 'reads, writes and tool approvals are allowed; protected paths still wait for your click' },
];

function Execution({ s, form }) {
  const f = s.fields;
  const inv = new Set(s.invalid);
  return (
    <Fieldset id="exec-fields" legend="Tools and permissions" summary={f.demo ? 'Demo' : SANDBOXES.find(v => v.value === f.sandbox)?.label + ' · ' + PERMISSIONS.find(v => v.value === f.permissions)?.label} data-demo={String(f.demo)}>
      <TextInput id="f-parallel" label="Parallel milestones" description="1-32 milestones, each in its own worktree" value={f.parallel}
        placeholder={s.parallelPlaceholder} onChange={(v) => form.set('parallel', v)} inputMode="numeric" autoComplete="off"
        status={bad(inv.has('maxParallel'))} />
      <RadioList id="f-sandbox" label="Sandbox" value={f.sandbox} isDisabled={s.sandboxDisabled} onChange={form.setSandbox} htmlName="sandbox">
        {SANDBOXES.map((o) => <RadioListItem key={o.value} id={`f-sandbox-${o.value}`} value={o.value} label={o.label} description={o.hint}
          aria-invalid={(o.value === 'scranton' && inv.has('sandbox')) || undefined} />)}
      </RadioList>
      <TextInput id="f-image" label="Docker image" isOptional value={f.image} placeholder={s.imagePlaceholder} onChange={(v) => form.set('image', v)}
        spellCheck={false} autoComplete="off" maxLength={256} isDisabled={s.imageDisabled} status={bad(inv.has('sandboxImage'))} />
      <CheckboxInput id="f-network" label="Block network" description="agent commands get no network access" value={f.network}
        isDisabled={s.networkDisabled} onChange={(on) => form.set('network', on)} aria-describedby="f-network-note" />
      <Hint id="f-network-note">On Windows the default Scranton sandbox cannot block the network: a run that asks for it does not start there. Docker can block it.</Hint>
      <RadioList id="f-permissions" label="Permissions" value={f.permissions} isDisabled={s.permissionsDisabled} onChange={(v) => form.set('permissions', v)}
        htmlName="permissions" aria-describedby="f-permissions-note">
        {PERMISSIONS.map((o) => <RadioListItem key={o.value} id={`f-permissions-${o.value}`} value={o.value} label={o.label} description={o.hint} />)}
      </RadioList>
      <Hint id="f-permissions-note">Access outside the project. Changes there are not covered by undo. Credentials and Scranton&apos;s own state always need your click.</Hint>
      <VStack gap={1} role="group" aria-labelledby="f-approve-label" id="f-approve">
        <Text weight="semibold" id="f-approve-label">Ask before</Text>
        {!f.demo && s.approvalsDisabled && <Hint id="f-approve-inactive">Select Ask to require approval for commands or file changes.</Hint>}
        <CheckboxInput id="f-approve-shell" label="Shell commands" description="bash and PowerShell" value={f.approveShell} isDisabled={s.approvalsDisabled}
          onChange={(on) => form.set('approveShell', on)} aria-invalid={inv.has('approvals') || undefined} />
        <CheckboxInput id="f-approve-files" label="File changes" description="write and edit" value={f.approveFiles} isDisabled={s.approvalsDisabled}
          onChange={(on) => form.set('approveFiles', on)} />
        <TextInput id="f-approve-timeout" label="Wait up to" description="seconds for your answer; no answer in time denies the call" value={f.approvalTimeout}
          onChange={(v) => form.set('approvalTimeout', v)} inputMode="numeric" maxLength={5} isDisabled={s.timeoutDisabled}
          status={bad(inv.has('approvalTimeout'))} />
      </VStack>
      <Collapsible defaultIsOpen={false} trigger={<Text weight="semibold">Execution details</Text>}>
        <Hint>Independent milestones may run at once, each in its own worktree.</Hint>
      </Collapsible>
      <Hint id="exec-note">{s.execNote ?? <>With Docker, its availability is checked when the run starts; run <Code>scranton doctor</Code> to check it first.</>}</Hint>
    </Fieldset>
  );
}

function ModelStatus({ m, picker }) {
  if (!m.status) return null;
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Hint id="models-status">{m.status}</Hint>
      {m.retry && <Button id="models-retry" size="sm" label="Retry models" onClick={picker.open} />}
    </HStack>
  );
}

function Models({ m, picker }) {
  if (!m.shown) return m.status ? <Hint id="models-status">{m.status}</Hint> : null;
  return (
    <Fieldset id="model-fields" legend="Models" summary={countOf(m.rows.length, 'role')} data-demo={String(m.demo)}>
      <ModelStatus m={m} picker={picker} />
      <VStack gap={2} id="model-grid">
        {m.rows.map((r) => (
          <VStack key={r.role} gap={0.5} id={`model-row-${r.role}`} data-role={r.role}>
            <Selector id={`f-model-${r.role}`} data-role={r.role} label={<>{r.label} <Text type="supporting">{r.hint}</Text></>}
              options={toSelector(r.options)} value={r.value || NONE} isDisabled={r.disabled} status={bad(r.invalid)}
              onChange={(v) => picker.pick(r.role, fromSelector(v))} aria-describedby={`f-model-${r.role}-about f-model-${r.role}-note`} />
            {/* what the agent does, then the id a config file or the CLI names it by, on a quiet line of its own */}
            <VStack gap={0} id={`f-model-${r.role}-about`}>
              {r.about && <Text type="supporting" display="block">{r.about}</Text>}
              <Text type="supporting" size="xsm" display="block" data-part="id">id <Code>{r.role}</Code></Text>
            </VStack>
            {r.note && <Hint id={`f-model-${r.role}-note`}>{r.note}</Hint>}
            {r.unverified && <Button size="sm" label="Use agent default" onClick={() => picker.pick(r.role, '')} />}
          </VStack>
        ))}
      </VStack>
      {m.plan && <Hint id="models-plan">{m.plan}</Hint>}
      <Collapsible defaultIsOpen={false} trigger={<Text weight="semibold">Model selection help</Text>}>
        <Hint id="models-note">{m.note}</Hint>
      </Collapsible>
      {m.docker && <Hint id="models-docker-note">{m.docker}</Hint>}
    </Fieldset>
  );
}

function Advanced({ s, form }) {
  const f = s.fields;
  const inv = new Set(s.invalid);
  return (
    <Collapsible id="run-advanced" isOpen={s.advanced} onOpenChange={form.setAdvanced} trigger={<Text weight="semibold">Advanced</Text>}>
      <VStack gap={2}>
        <TextInput id="f-stalled" label="Stop after N cycles without progress" value={f.stalled} placeholder="2" onChange={(v) => form.set('stalled', v)} inputMode="numeric"
          description="A milestone keeps cycling while each failed cycle makes progress. After this many cycles in a row without progress it asks you (1-10)."
          status={bad(inv.has('maxStalledCycles'))} />
        <TextInput id="f-budget" label="Token budget per milestone" isOptional value={f.budget} placeholder="500000" onChange={(v) => form.set('budget', v)} inputMode="numeric"
          description="Tokens a milestone may use without passing before it asks you (0-20000000, 0 = off)." status={bad(inv.has('milestoneTokenBudget'))} />
        <TextInput id="f-cycles" label="Cycle limit (safety)" value={f.cycles} placeholder="12" onChange={(v) => form.set('cycles', v)} inputMode="numeric"
          description="Failed cycles after which a milestone asks you even while it makes progress (1-50)." status={bad(inv.has('maxCycles'))} />
        <CheckboxInput id="f-noplan" label="Skip planning" description="one milestone for the whole request" value={f.noPlan} onChange={(on) => form.set('noPlan', on)} />
        <CheckboxInput id="f-lead" label="Orchestrator leads the run" value={f.lead} onChange={(on) => form.set('lead', on)} status={bad(inv.has('lead'))}
          description="The Planner stays in charge for the whole run: it plans, delegates, reads every report and decides the next step. Uses more Planner tokens." />
        {s.demoOffered ? (
          <>
            <CheckboxInput id="f-demo" label="Demo (scripted model)" description={s.workspace.readOnly ? 'Writes files in a separate sample folder.' : 'Writes files in the selected workspace.'} value={f.demo} onChange={(on) => form.set('demo', on)} />
            <HStack gap={2} wrap="wrap" id="demo-fields" data-disabled={String(s.scenarioDisabled)}>
              <VStack className="sheet-field">
                <Selector id="f-scenario" label="Scenario" options={s.scenarios} value={f.scenario} isDisabled={s.scenarioDisabled}
                  onChange={(v) => v && form.set('scenario', v)} status={bad(inv.has('scenario'))} />
              </VStack>
              <TextInput id="f-delay" label="Step delay (ms)" value={f.delay} onChange={(v) => form.set('delay', v)} inputMode="numeric"
                isDisabled={s.scenarioDisabled} status={bad(inv.has('delayMs'))} />
            </HStack>
          </>
        ) : <Hint id="f-demo-none">Demo (scripted model): this server lists no demo scenarios here. Start it from a team chat.</Hint>}
      </VStack>
    </Collapsible>
  );
}

// the request of a Team run, or the instruction of a task run, with its count and mic host
function RequestField({ s, form, submit, label, rows, placeholder, count = s.requestCount, invalid = s.invalid.includes('request') }) {
  return (
    <VStack gap={1}>
      <TextArea id="f-request" label={label} value={s.fields.request} rows={rows} htmlMaxLength={32768} placeholder={placeholder}
        onChange={(v) => form.set('request', v)} status={bad(invalid)} aria-describedby="f-request-count" onKeyDown={submit} />
      <HStack gap={2} hAlign="end" vAlign="center">
        <Dictation target="f-request" owner={s.fields.workspace} />
        <Text type="supporting" id="f-request-count">{count}</Text>
      </HStack>
    </VStack>
  );
}

function Team({ s, m, form, picker, submit, sharedRequest }) {
  const f = s.fields;
  const inv = new Set(s.invalid);
  return (
    <VStack gap={4}>
      {s.configError && <Text as="p" display="block" id="config-error" role="alert">{s.configError}</Text>}
      {!sharedRequest && <RequestField s={s} form={form} submit={submit} rows={5} placeholder="What should the agents build?"
        label={<>Request{s.requestOptional && <Text type="supporting"> optional for a demo</Text>}</>} />}
      <Collapsible id="run-options" isOpen={s.options} onOpenChange={form.setOptions}
        trigger={<><Text weight="semibold">Options</Text><Text type="supporting" id="run-options-summary">{s.optionsSummary}</Text></>}>
        <VStack gap={2} className="run-config">
          <TextInput id="f-workspace" label="Workspace" description={s.workspace.hint}
            value={f.demo && s.workspace.readOnly ? 'New sample folder' : f.workspace} isReadOnly={s.workspace.readOnly}
            onChange={(v) => form.set('workspace', v)} spellCheck={false} autoComplete="off" status={bad(inv.has('workspace'))} />
          <Gates w={s.workflow} form={form} />
          <Execution s={s} form={form} />
          <Models m={m} picker={picker} />
          <Advanced s={s} form={form} />
        </VStack>
      </Collapsible>
      {f.demo && <Hint id="f-demo-state">{s.workspace.readOnly
        ? 'The demo writes to a separate sample folder. Your project files stay unchanged.'
        : 'The demo writes sample files in the selected workspace. Choose an empty folder.'}</Hint>}
      {!f.demo && s.approvalsDisabled && <Hint id="f-permission-state">Tool calls run without approval. Protected paths still require confirmation.</Hint>}
      {m.signin && (
        <HStack gap={2} vAlign="center" wrap="wrap" id="models-signin">
          <Text>No account is signed in and no API key was found, so the agents have no model to use unless an API key is set in the environment.</Text>
          {m.signin.canOpen && <Button id="models-accounts" size="sm" variant="ghost" label="Open Accounts" onClick={dialogTrigger(picker.openAccounts)} />}
        </HStack>
      )}
      {s.trust && (
        <CheckboxInput id="f-trusted" label="I trust this request and workspace, and accept that the agents run without a sandbox"
          description={s.trust.kept ? 'accepted for this chat' : undefined} value={f.trusted} onChange={(on) => form.set('trusted', on)}
          aria-invalid={inv.has('trustedHost') || undefined} />
      )}
    </VStack>
  );
}

// ------------------------------------------------------------ task
// A task chat's run: the instruction, the Assistant's model, the permissions and whether it runs on this computer.
// No workspace, engine, gates, lead, parallelism or budget: a task run has the Assistant alone.
function Task({ s, m, form, picker, submit }) {
  const f = s.fields;
  const inv = new Set(s.invalid);
  const row = m.shown ? m.rows.find((r) => r.role === 'pam') : null;
  return (
    <VStack gap={4} id="task-fields">
      {s.configError && <Text as="p" display="block" id="config-error" role="alert">{s.configError}</Text>}
      <RequestField s={s} form={form} submit={submit} label="Instruction" rows={6} placeholder="What should the Assistant check, fix or set up on this computer?" />
      <ModelStatus m={m} picker={picker} />
      {row && (
        <VStack gap={0.5} id="model-row-pam" data-role="pam">
          <Selector id="f-model-pam" data-role="pam" label={<>Model <Text type="supporting">of the Assistant</Text></>}
            options={toSelector(row.options)} value={row.value || NONE} isDisabled={row.disabled} status={bad(row.invalid)}
            onChange={(v) => picker.pick('pam', fromSelector(v))} aria-describedby="f-model-pam-note" />
          {row.note && <Hint id="f-model-pam-note">{row.note}</Hint>}
          {row.unverified && <Button size="sm" label="Use agent default" onClick={() => picker.pick('pam', '')} />}
        </VStack>
      )}
      <RadioList id="f-permissions" label="Permissions" value={f.permissions} onChange={(v) => form.set('permissions', v)}
        htmlName="permissions" aria-describedby="f-permissions-note">
        {PERMISSIONS.map((o) => <RadioListItem key={o.value} id={`f-permissions-${o.value}`} value={o.value} label={o.label} description={o.hint} />)}
      </RadioList>
      <Hint id="f-permissions-note">Paths outside the Assistant&apos;s private folder. The home folder, credentials and anything under ~/.config always need your click.</Hint>
      <CheckboxInput id="f-task-host" label="Run on this computer (no sandbox)" value={s.task.host} onChange={(on) => form.set('host', on)}
        description="Commands run with your user rights. The sandbox, the default, cannot reach the desktop session: audio, D-Bus, systemctl --user." />
      {s.task.ack && (
        <CheckboxInput id="f-trusted" label="I trust this instruction, and accept that the Assistant runs commands on this computer without a sandbox"
          description={s.task.ack.kept ? 'accepted for this chat' : undefined} value={f.trusted} onChange={(on) => form.set('trusted', on)}
          aria-invalid={inv.has('trustedHost') || undefined} />
      )}
      {m.signin && (
        <HStack gap={2} vAlign="center" wrap="wrap" id="models-signin">
          <Text>No account is signed in and no API key was found, so the Assistant has no model to use unless an API key is set in the environment.</Text>
          {m.signin.canOpen && <Button id="models-accounts" size="sm" variant="ghost" label="Open Accounts" onClick={dialogTrigger(picker.openAccounts)} />}
        </HStack>
      )}
    </VStack>
  );
}

// ------------------------------------------------------------ pipeline
function CommandRow({ r, type, pipe }) {
  const setup = type === 'setup';
  const inv = new Set(r.invalid);
  const set = (name) => (v) => pipe.setRow(type, r.key, name, v);
  const describe = (part) => (inv.has(part) && r.error ? `${r.key}-error` : undefined);
  return (
    <VStack as="li" gap={1} className="pf-check" data-key={r.key}>
      <HStack gap={2} vAlign="end" wrap="wrap">
        <TextInput id={`${r.key}-id`} label={setup ? 'Setup id' : 'Check id'} isLabelHidden aria-label={`Id of ${r.word} ${r.n}`} value={r.id} placeholder="id"
          onChange={set('id')} maxLength={64} spellCheck={false} autoComplete="off" isDisabled={r.disabled} status={bad(inv.has('id'))}
          aria-describedby={describe('id')} />
        {setup ? (
          <CheckboxInput id={`${r.key}-network`} label="needs network" aria-label={`Setup command ${r.n} needs network`} value={r.network}
            onChange={set('network')} isDisabled={r.disabled} aria-invalid={inv.has('network') || undefined} />
        ) : (
          <>
            <VStack className="command-kind">
              <Selector id={`${r.key}-kind`} label="Kind" isLabelHidden aria-label={`Kind of check ${r.n}`} options={r.kinds} value={r.kind}
                onChange={(v) => v && set('kind')(v)} isDisabled={r.disabled} />
            </VStack>
            <CheckboxInput id={`${r.key}-required`} label="required" value={r.required} onChange={set('required')} isDisabled={r.disabled} />
          </>
        )}
        <Button id={`${r.key}-remove`} size="sm" variant="ghost" label="✕" aria-label={`Remove ${r.word} ${r.what}`} tooltip={`Remove ${r.word} ${r.what}`}
          isDisabled={r.disabled} onClick={() => pipe.removeRow(type, r.key)} />
      </HStack>
      <TextInput id={`${r.key}-cmd`} label="Command" isLabelHidden aria-label={`Command of ${r.word} ${r.n}`} value={r.command}
        placeholder={setup ? 'command, for example npm ci' : 'command, for example npm test'} onChange={set('command')} maxLength={2000}
        spellCheck={false} autoComplete="off" isDisabled={r.disabled} status={bad(inv.has('command'))} aria-describedby={describe('command')} />
      {r.reason && <Hint>{r.reason}</Hint>}
      {r.error && <Text as="p" display="block" id={`${r.key}-error`} data-tone="error">{r.error}</Text>}
    </VStack>
  );
}

const KINDS = ['syntax', 'lint', 'typecheck', 'test', 'security', 'other'].map((k) => ({ value: k, label: k }));
const SCENARIOS = [
  { value: 'basic', label: 'Basic fix' }, { value: 'replan', label: 'Re-planning' }, { value: 'parallel', label: 'Parallel steps' },
  { value: 'evidence', label: 'Evidence checks' }, { value: 'answer', label: 'Direct answer' },
];
const REPLANS = [{ value: '0', label: 'Off' }, { value: '1', label: 'Up to 1 revision' }, { value: '2', label: 'Up to 2 revisions' }, { value: '3', label: 'Up to 3 revisions' }];
const PARALLEL = [{ value: '1', label: '1, one after another' }, { value: '2', label: 'Up to 2' }, { value: '3', label: 'Up to 3' }, { value: '4', label: 'Up to 4' }];
const GROUNDING = [
  { value: 'enforce', label: 'Enforce - reject output that is not backed by evidence' },
  { value: 'observe', label: 'Observe only - record and score, reject nothing' },
];
const APPROVAL = [{ value: 'always', label: 'Always ask me' }, { value: 'auto_low_risk', label: 'Approve automatically when no risk flag is raised' }];
const DELIVERY = [{ value: 'apply', label: 'Ask me before applying them to the project folder' }, { value: 'patch', label: 'Keep them as a patch only' }];
const DEMO_DELIVERY = [{ value: 'apply', label: 'Ask me before applying them to the sample folder' }, DELIVERY[1]];
const PIPE_ROLES = [
  { role: 'planner', label: 'Planner', hint: 'plans the steps' },
  { role: 'implementer', label: 'Implementer', hint: 'writes the edits' },
  { role: 'reviewer', label: 'Reviewer', hint: 'checks the diff' },
];

const State = ({ id, s }) => <Text type="supporting" id={id} data-tone={s.tone || undefined}>{s.text}</Text>;

const countOf = (n, item) => n + ' ' + item + (n === 1 ? '' : 's');

function checkLine(rows) {
  const commands = rows.filter(r => r.command.trim());
  if (!commands.length) return 'No automated checks';
  return commands.length + ' configured · ' + commands.filter(r => r.required).length + ' required';
}

function sandboxLine(p) {
  const where = SANDBOXES.find(v => v.value === p.sandbox)?.label;
  if (p.sandbox === 'host') return 'Trusted host · No isolation';
  return where + (p.native && p.strict ? ' · Network blocked' : p.checksOffline ? ' · Checks offline' : '');
}

function Pipeline({ p, pipe, submit }) {
  const inv = new Set(p.invalid);
  const rows = (list, type) => list.map((r) => ({ ...r, kinds: KINDS, disabled: p.demo, type }));
  return (
    <VStack gap={2} id="pipeline-fields">
      {p.unavailable && <Text as="p" display="block" id="pf-unavailable" role="alert">{p.unavailable}</Text>}
      {!p.choice && <VStack gap={1}>
        <TextArea id="pf-task" label={<>Task{p.taskOptional && <Text type="supporting"> optional for the demo</Text>}</>} value={p.task} rows={7}
          htmlMaxLength={32768} placeholder="What should change in the project?" onChange={pipe.setTask} status={bad(inv.has('task'))}
          aria-describedby="pf-task-count" onKeyDown={submit} />
        <HStack gap={2} hAlign="end" vAlign="center">
          <Dictation target="pf-task" owner={p.project} />
          <Text type="supporting" id="pf-task-count">{p.taskCount}</Text>
        </HStack>
      </VStack>}
      <CheckboxInput id="pf-demo" label="Demo run (sample project, no model)" value={p.demo} onChange={pipe.setDemo}
        description="Try a sample project with scripted models and the same approval steps." />
      {p.demo && (
        <Selector id="pf-scenario" label="Scenario" description={p.scenarioHint} options={SCENARIOS} value={p.scenario} onChange={(v) => v && pipe.setScenario(v)} />
      )}
      <Fieldset id="pf-setup-set" legend="Setup" summary={p.demo ? 'Demo' : countOf(p.setup.filter(r => r.command.trim()).length, 'command')} data-demo={String(p.demo)}>
        {p.setupNote && <Hint id="pf-setup-note">Runs once before the first check. {p.setupNote}</Hint>}
        <VStack gap={2} as="ul" id="pf-setup" aria-label="Setup commands">
          {rows(p.setup, 'setup').map((r) => <CommandRow key={r.key} r={r} type="setup" pipe={pipe} />)}
        </VStack>
        <HStack gap={2}>
          <Button id="pf-setup-add" size="sm" label="Add setup command" isDisabled={p.setupAddDisabled} onClick={() => pipe.addRow('setup')} />
        </HStack>
      </Fieldset>
      <Fieldset id="pf-checks-set" legend="Checks" summary={p.demo ? 'Demo' : p.detecting ? 'Detecting…' : checkLine(p.checks)} aria-describedby="pf-checks-status" data-demo={String(p.demo)}>
        <Hint>Commands that prove the change works. They run in the sandbox after every step; a failed required check sends the implementer back.</Hint>
        <VStack gap={2} as="ul" id="pf-checks" aria-label="Checks">
          {rows(p.checks, 'check').map((r) => <CommandRow key={r.key} r={r} type="check" pipe={pipe} />)}
        </VStack>
        <HStack gap={2}>
          <Button id="pf-check-add" size="sm" label="Add check" isDisabled={p.checkAddDisabled} onClick={() => pipe.addRow('check')} />
          <Button id="pf-check-detect" size="sm" variant="ghost" label="Detect again" isDisabled={p.detectDisabled} onClick={pipe.detectAgain} />
        </HStack>
      </Fieldset>
      {!p.demo && <StatusLine id="pf-checks-status" text={p.checksStatus.text} tone={p.checksStatus.tone} />}
      <Fieldset id="pf-sandbox-set" legend="Sandbox" summary={sandboxLine(p)}>
        <RadioList label="Where the checks run" isLabelHidden value={p.sandbox} onChange={pipe.setSandbox} htmlName="pf-sandbox">
          <RadioListItem id="pf-scranton" value="scranton" label="Scranton sandbox" aria-invalid={(p.sandbox === 'scranton' && inv.has('sandbox')) || undefined}
            description={<>Checks run in this computer’s native sandbox. <State id="pf-scranton-state" s={p.states.scranton} /></>} />
          <RadioListItem id="pf-docker" value="docker" label="Docker container" aria-invalid={(p.sandbox === 'docker' && inv.has('sandbox')) || undefined}
            description={<>Offline checks with CPU, memory and process limits. Requires a local image. <State id="pf-docker-state" s={p.states.docker} /></>} />
          <RadioListItem id="pf-host" value="host" label="Trusted host" description="checks run on this computer with your user rights"
            aria-invalid={(p.sandbox === 'host' && inv.has('sandbox')) || undefined} />
        </RadioList>
        {p.native && (
          <VStack gap={1} id="pf-native-row">
            <CheckboxInput id="pf-strict" label={<>Block network (strict) <State id="pf-strict-state" s={p.states.strict} /></>} value={p.strict}
              onChange={pipe.setStrict} description={p.strictHint} />
            {p.strictSetup && <Text as="p" display="block" id="pf-strict-setup" data-tone="error" aria-live="polite">{p.strictSetup}</Text>}
          </VStack>
        )}
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Text type="supporting" display="block" id="pf-sandbox-status" role="status" aria-live="polite" tabIndex={-1}
            data-tone={p.sandboxStatus.tone || undefined}>{p.sandboxStatus.text}</Text>
          {p.build.shown && <Button id="pf-build" size="sm" label={p.build.label} isDisabled={p.build.disabled} onClick={pipe.buildImage} />}
        </HStack>
        {p.buildTail && (
          <Collapsible id="pf-build-log" defaultIsOpen={false} trigger={<Text weight="semibold">Build output</Text>}>
            <Text as="pre" display="block" id="pf-build-tail" tabIndex={0} aria-label="Last output of the sandbox image build">{p.buildTail}</Text>
          </Collapsible>
        )}
        {p.image.shown && (
          <TextInput id="pf-image" label="Image" description={p.image.hint} value={p.image.value} placeholder={p.image.placeholder} onChange={pipe.setImage}
            spellCheck={false} autoComplete="off" maxLength={256} status={bad(inv.has('image'))}
            aria-describedby={inv.has('image') ? 'pf-sandbox-status' : undefined} />
        )}
      </Fieldset>
      {p.trustDemo && <Hint id="pf-trust-demo">No acknowledgement is needed for the demo: only the bundled sample project runs on this computer.</Hint>}
      {p.trust && (
        <CheckboxInput id="pf-trust" label="I accept that the checks run model-written code on this computer without OS isolation"
          description={p.trust.kept ? 'accepted for this chat' : undefined} value={p.trust.checked} onChange={pipe.setTrust}
          aria-invalid={inv.has('trust') || undefined} />
      )}
      <Fieldset id="pf-models-set" legend="Models" summary={p.demo ? 'Scripted' : Object.values(p.models).filter(Boolean).length + ' of 3 chosen'} data-demo={String(p.demo)}>
        {PIPE_ROLES.map((r) => (
          <VStack key={r.role} gap={0.5}>
            <Selector id={`pf-model-${r.role}`} data-role={r.role} label={<>{r.label} <Text type="supporting">{r.hint}</Text></>}
              options={toSelector(p.modelOptions)} value={p.models[r.role] || NONE} isDisabled={p.demo} status={bad(inv.has(`models.${r.role}`))}
              onChange={(v) => pipe.setModel(r.role, fromSelector(v))} />
            {r.role === 'planner' && (
              <HStack hAlign="end"><Button id="pf-model-all" size="sm" variant="ghost" label="Use for all roles" isDisabled={p.demo} onClick={pipe.useForAll} /></HStack>
            )}
          </VStack>
        ))}
        {!p.needsAccount && <Hint id="pf-models-note">{p.modelsNote}</Hint>}
      </Fieldset>
      {!p.demo && p.needsAccount && <Hint id="pf-models-note">{p.modelsNote}</Hint>}
      <Fieldset id="pf-exec-set" legend="Execution" summary={p.parallel + ' parallel · ' + (p.grounding === 'enforce' ? 'Enforce evidence' : 'Observe only')}>
        <HStack gap={2} wrap="wrap" id="pf-exec-row" data-disabled={String(p.execDisabled)}>
          <VStack className="sheet-field">
            <Selector id="pf-replans" label="Re-planning" options={REPLANS} value={p.replans} isDisabled={p.execDisabled} onChange={(v) => v && pipe.setField('replans', v)}
              description="If a step cannot be completed, the planner may revise the remaining plan; you approve every revision." />
          </VStack>
          <VStack className="sheet-field">
            <Selector id="pf-parallel" label="Parallel steps" options={PARALLEL} value={p.parallel} isDisabled={p.execDisabled} onChange={(v) => v && pipe.setField('parallel', v)}
              description="Independent steps run at the same time in private copies and are merged one by one." />
          </VStack>
        </HStack>
        <Selector id="pf-grounding" label="Evidence checks" options={GROUNDING} value={p.grounding} isDisabled={p.groundingHeld}
          description={p.groundingHeld ? 'The evidence demo needs Enforce.' : undefined} onChange={(v) => v && pipe.setField('grounding', v)} />
        <CheckboxInput id="pf-guidance" label="Procedural guidance (experimental)" value={p.guidance} onChange={(on) => pipe.setField('guidance', on)}
          description="Adds situational advice to the models' prompts. Off by default until a graph has been validated." />
      </Fieldset>
      <Fieldset id="pf-policy-set" legend="Approval" summary={(p.demo || p.approval === 'always' ? 'Ask for plan' : 'Auto low-risk plans') + ' · ' + (p.delivery === 'patch' ? 'Patch only' : 'Ask to apply')} data-demo={String(p.demo)}>
        <Selector id="pf-approval" label="Plan" options={APPROVAL} value={p.demo ? 'always' : p.approval} isDisabled={p.demo} onChange={(v) => v && pipe.setField('approval', v)} />
        <Selector id="pf-delivery" label="Changes" options={p.demo ? DEMO_DELIVERY : DELIVERY} value={p.delivery} onChange={(v) => v && pipe.setField('delivery', v)} />
      </Fieldset>
    </VStack>
  );
}

// ------------------------------------------------------------ the drawer
export function RunDrawer({ form, picker, pipe, onSubmit }) {
  const s = useStore(form);
  const m = useStore(picker);
  const p = useStore(pipe);
  const pipeline = p.engine === 'pipeline';
  useEffect(() => {
    if (!s.open || !s.focus.to) return;
    const frame = requestAnimationFrame(() => focusField(control(s.focus.to), document.getElementById('run-error')));
    return () => cancelAnimationFrame(frame);
  }, [s.open, s.focus.seq]);
  useEffect(() => {
    if (!s.open || !p.focus.to || !pipeline) return;
    const frame = requestAnimationFrame(() => {
      focusField(control(p.focus.to), document.getElementById('run-error') ?? document.getElementById('pf-sandbox-status'));
    });
    return () => cancelAnimationFrame(frame);
  }, [s.open, p.focus.seq]);
  const pending = p.checking ? 'Checking engines…'
    : pipeline && p.detecting ? 'Detecting project checks…' : '';
  const disabled = s.foot.submitDisabled || Boolean(pending || p.probeError || p.unavailable);
  const submit = ev => {
    ev.preventDefault();
    if (!disabled) onSubmit();
  };
  const ctrlEnter = ev => {
    if (submitKey(ev)) submit(ev);
  };
  const sections = pipeline
    ? [[p.choice ? 'f-request' : 'pf-task', 'Request'], ['pf-setup-set', 'Setup'], ['pf-checks-set', 'Checks'],
      ['pf-sandbox-set', 'Sandbox'], ['pf-models-set', 'Models'], ['pf-exec-set', 'Execution'], ['pf-policy-set', 'Approval']]
    : s.task || !s.options ? [] : [['f-request', 'Request'], ['f-workspace', 'Workspace'], ['workflow-fields', 'Workflow'],
      ['exec-fields', 'Tools'], ...(m.shown ? [['model-fields', 'Models']] : []), ['run-advanced', 'Advanced', () => form.setAdvanced(true)]];
  const footer = (
    <VStack gap={2}>
      {p.probeError && <Text role="alert">{p.probeError}</Text>}
      {s.error && <Text as="p" display="block" id="run-error" role="alert" tabIndex={-1}>{s.error}</Text>}
      <HStack gap={2} hAlign="end" vAlign="center" wrap="wrap" className="run-actions">
        {(p.probeError || p.unavailable) && !p.checking && <Button size="sm" label="Check again" onClick={pipe.retryInfo} />}
        {s.foot.block && <Text type="supporting" id="run-busy" role="status">{s.foot.block}</Text>}
        {!s.foot.block && pending && <Text type="supporting" role="status">{pending}</Text>}
        {!s.foot.block && !pending && <kbd className="sheet-key">{navigator.platform?.startsWith('Mac') ? '⌘ ↵' : 'Ctrl ↵'}</kbd>}
        <Button label="Cancel" data-close onClick={() => form.requestClose()} />
        <Button id="run-submit" type="submit" variant="primary" label={s.foot.submitting ? 'Starting…' : s.task ? s.task.submitLabel : 'Start run'} isDisabled={disabled} />
      </HStack>
    </VStack>
  );
  return (
    <DrawerShell id="run-dialog" label={s.title} title={<strong id="run-dialog-title">{s.title}</strong>}
      icon="M7 3H3Q2 3 2 4v9q0 1 1 1h9q1 0 1-1V9 M5.5 10.5l.5-2.7L12 1.8l2.2 2.2-6 6z"
      open={s.open} onClose={form.requestClose} purpose="form" width={720} sections={sections} footer={footer}
      form={{ id: 'run-form', noValidate: true, onSubmit: submit, 'data-engine': p.engine }}>
      {p.choice && (
        <VStack gap={1} className="engine-bar">
          <RadioList id="f-engine" label="Engine" value={p.choice.preference} onChange={pipe.pickEngine} htmlName="engine">
            <RadioListItem id="f-engine-auto" value="auto" label="Automatic"
              description={p.choice.automatic} />
            <RadioListItem id="f-engine-team" value="team" label="Team"
              description="Coordinate agents across milestones, reviews and tests." />
            <RadioListItem id="f-engine-pipeline" value="pipeline" label="Pipeline" description={p.choice.hint} isDisabled={p.choice.pipelineDisabled} />
          </RadioList>
          <Text id="engine-explanation" type="supporting" role="status">{p.choice.preference === 'auto' ? p.choice.automatic
            : pipeline ? p.choice.hint : 'Coordinate agents across milestones, reviews and tests.'}</Text>
          {p.choice.pipelineDisabled && !p.choice.pending && <Hint id="engine-unavailable">Pipeline {p.choice.hint}</Hint>}
        </VStack>
      )}
      {p.choice && <RequestField s={s} form={form} submit={ctrlEnter} rows={5} label="Request"
        placeholder="What should change in the project?" count={pipeline ? p.taskCount : s.requestCount}
        invalid={pipeline ? p.invalid.includes('task') : s.invalid.includes('request')} />}
      {pipeline ? <Pipeline p={p} pipe={pipe} submit={ctrlEnter} />
        : s.task ? <Task s={s} m={m} form={form} picker={picker} submit={ctrlEnter} />
          : <Team sharedRequest={Boolean(p.choice)} s={s} m={m} form={form} picker={picker} submit={ctrlEnter} />}
    </DrawerShell>
  );
}
