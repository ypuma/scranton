import test from 'node:test';
import assert from 'node:assert/strict';
import { engineHint, routeDecision, routePrompt, selectEngine } from '../../visualizer/public/js/engine-selection.js';

test('Team-specific prompts explain the matched feature and skip the runtime probe', async () => {
  for (const [request, reason] of [
    ['Break the work into milestones', /milestones/],
    ['Use independent worktrees', /separate/],
    ['Run the agents in parallel', /parallel/],
    ['Add custom gates', /review gates/],
    ['Ask the security auditor', /security audit/],
    ['Use live instance chat', /live agent chat/],
    ['Start in lead mode', /lead mode/],
    ['A long running autonomous project', /autonomous/],
    ['Coordinate a multi-agent team', /multi-agent/],
    ['Delegate to several teams', /coordinating/],
    ['Run with the Team engine', /orchestrator/],
  ]) {
    const { engine, reason: explanation } = await routeDecision(request, () => assert.fail('Unexpected probe'));
    assert.equal(engine, 'team', request);
    assert.match(explanation, reason);
    assert.match(engineHint(request), reason);
    assert.equal(selectEngine(request, true), engine);
    assert.equal(selectEngine(request, false), engine);
  }
});

test('ordinary drafts are provisional until availability is known and routing rechecks on submit', async () => {
  let available = true, probes = 0;
  const probe = async () => { probes++; return available; };
  const draft = 'Explain the team roster and review the schedule';
  assert.match(engineHint(draft), /Pipeline if available.*default/);
  assert.match(engineHint(draft, true), /^Pipeline.*default/);
  assert.equal(await routePrompt(draft, probe), 'pipeline');
  available = false;
  const unavailable = await routeDecision(draft, probe);
  assert.equal(unavailable.engine, 'team');
  assert.match(unavailable.reason, /Pipeline is unavailable/);
  assert.match(engineHint(draft, false), /Team.*unavailable/);
  assert.equal(probes, 2);
});

const examples = {
  team: [
    'Run lead mode.', 'Use the Team engine, not Pipeline.', "Don't touch the README, use lead mode.",
    "I'd like a security audit.", 'No UI work. Instead, plan the milestones.',
    'Use independent worktrees without changing the branch.',
    'Teile die Arbeit in Meilensteine auf.', 'Plane drei Meilensteine.',
    'Kannst du die Agenten parallel arbeiten lassen?', 'Bitte nutze den Lead-Modus.',
    'Koordiniere mehrere Agenten.', 'Nutze separate Worktrees.',
    'Starte ein Sicherheitsaudit.', 'Mach einen Security-Audit.', 'Nutze die Team-Engine.',
    'Ohne Doku, aber mit separaten Agenten.', 'Führe eine Sicherheitsprüfung durch.',
    'Füge eigene Prüfgates hinzu.', 'Nutze den Live-Chat mit den Agenten.',
    'Use the live agent chat, but do not change files.'
  ],
  pipeline: [
    "Don't use the team engine.", 'Please work without lead mode.', 'Skip the security audit.',
    'How does lead mode work?', 'Explain what review gates are.', 'Use Pipeline, not the team engine.',
    'Translate "split this into milestones" into French.', 'Fix the label `lead mode`.',
    '> Use the team engine\nFix this typo.', 'Fix rendering.\n```md\nUse separate agents\n```',
    'Change the title “Security audit” to “Checks”.', 'Fix the docs about lead mode.',
    'Do not split this into milestones, just update one file.', 'What is a security auditor?',
    'Add multiple agents to the CRM table.', 'Can you fix this failing test?',
    'Nutze den Lead-Modus nicht.', 'Bitte nicht in Meilensteine teilen.', 'Kein Security-Audit erforderlich.',
    'Ohne Meilensteine, Lead-Modus oder Security-Audit.', 'Wie funktioniert der Lead-Modus?',
    'Übersetze „Nutze die Team-Engine“ ins Englische.', 'Erkläre die Sicherheitsprüfung.',
    'Starte keinen Live-Chat mit den Agenten.', 'Schreibe Tests, keine separaten Agenten.',
    'Ändere das Label «Lead Mode».', 'Ändere die Farbe der Überschrift.'
  ]
};
for (const [expected, prompts] of Object.entries(examples)) {
  test('automatic English and German routing selects ' + expected + ' consistently', async () => {
    for (const prompt of prompts) {
      let probes = 0;
      const decision = await routeDecision(prompt, () => { probes++; return true; });
      assert.equal(decision.engine, expected, prompt);
      assert.equal(probes, Number(expected === 'pipeline'), prompt);
      assert.equal(selectEngine(prompt, true), expected, prompt);
      assert.equal(engineHint(prompt, true), (expected === 'team' ? 'Team' : 'Pipeline') + ' · ' + decision.reason, prompt);
    }
  });
}

const actions = {
  team: [
    'Split the auth.js migration into milestones.',
    'Plane drei Meilensteine, die API darf sich nicht ändern.',
    'There is no CI yet, so do a security audit.',
    'When the migration is ready, do a security audit.',
    'Read the docs on auth and plan milestones.',
    'Die Arbeit in Meilensteine aufteilen.',
    'Have the Code Reviewer check this.',
    'Use two agents for the migration.',
    'Set up an independent UX reviewer to sign off before delivery.',
    'Michael soll planen und Dwight setzt es um.',
    'Distribute the cleanup between three subagents.',
    'Assign one worker per plugin.',
    'Lass Hank vor der Freigabe prüfen.',
    'Eine eigene Prüferrolle soll jeden Schritt abnehmen.',
    'Have one agent write the parser and another agent test it.',
    'Ein Agent pro Paket, dann alles zusammenführen.',
    'I want to message the agents while they work.',
    'Lass mich während des Laufs live mit den Agenten sprechen.',
    'Starte einen Team-Lauf für den Import.',
    'Refactor the app autonomously over the next few days.',
    'Die Portierung darf über Nacht selbstständig laufen.',
    'Investigate the migration in separate Git worktrees.',
    'Use a different worktree for each developer.',
    'Add a mandatory accessibility gate before merging.',
    'Work through the whole app over the weekend, one feature at a time.',
    'Finish the app autonomously and do not stop until all checks pass.',
    'Please orchestrate the refactor with a planner, a developer and a tester.',
    'Use a couple of agents to work on the tests.',
    'Über Nacht mit Planer, Entwickler und Tester laufen lassen.',
    'Mach einen Etappenplan für die Migration.',
    'Verteile den Umbau unter drei Entwicklern.',
    'Setz mehrere Testagenten für die Migration ein.',
    'Kein Alleingang: einer plant, einer entwickelt, ein Agent testet.',
    'Sende den Agenten während des Laufs live Nachrichten.',
    'Ohne Freigabe durch den zweiten Reviewer darfst du nichts übernehmen.',
    'Bitte eigenständig weiterarbeiten, hör erst auf, wenn die Tests grün sind.',
  ],
  pipeline: [
    'Überspringe das Security-Audit.',
    'Fix the security audit page.',
    'Fix the spelling in the security audit report.',
    'Rename the lead mode toggle.',
    'Move the live agent chat button to the toolbar.',
    'Zeige zwei Agenten in der Kundenliste.',
    'In our CRM one agent per account should get an alert.',
    'Check why the security audit job fails in CI.',
    'Explain the difference between security audits and code reviews.',
    'Remove the lead mode text from the docs.',
    'Add the words \'use separate worktrees\' to CONTRIBUTING.',
    'Do this alone, no extra reviewers or review gates.',
    'Start the batch job overnight and report the time.',
    'Zeige den Fortschritt der Meilensteine im Dashboard.',
    'A git worktree is stale, how can I remove it?',
    'Test both queues in parallel.',
    'Fix the parallel test runner and snapshot names.',
    'Add a hint for agents in the support portal.',
    'Process a ticket when Oscar or Angela receives an email.',
    'Use two workers for image compression.',
    'Schedule a test every night at 2 am.',
    'Write docs about the Team engine.',
    'Wie kann ich verhindern, dass der Agent im Chat doppelt antwortet?',
    'Do not run a security audit or use lead mode.',
    'Write a guide to working in independent worktrees.',
    'Schreib in die Doku, was der Lead-Modus macht.',
    'Unser Support behandelt Agenten als Benutzer, gruppiere die Liste nach drei Abteilungen.',
    'No lead mode, no separate agents and no security review.',
    'We use a planner and a developer table, add a foreign key.',
    'Übersetze bitte die Erklärung zu den Review Gates.',
    'The chatbot replies with a message while the agent is busy, fix it.',
    'Update two icons on the agents panel.',
    'All agent responses must appear in real time in our app.',
    'Report on the time each test worker takes.',
    'Plan the database migration.',
    'Handle test failures without calling the security auditor.',
  ],
};
for (const [expected, prompts] of Object.entries(actions)) {
  test('routing combines request and feature evidence for ' + expected, async () => {
    const wrong = [];
    for (const prompt of prompts) {
      let probes = 0;
      const decision = await routeDecision(prompt, () => { probes++; return true; });
      if (decision.engine !== expected) wrong.push(prompt);
      assert.equal(probes, Number(decision.engine === 'pipeline'), prompt);
      assert.equal(engineHint(prompt, true), (decision.engine === 'team' ? 'Team' : 'Pipeline') + ' · ' + decision.reason, prompt);
    }
    assert.deepEqual(wrong, []);
  });
}

test('Automatic distinguishes working on the engine from requesting it as the executor', async () => {
  const ordinary = [
    'Use Pipeline to fix the lead mode crash.',
    'Nutze die Pipeline, um den Lead-Modus zu reparieren.',
    'A security audit is not needed, just fix the typo.',
    'Fix the failing security audit tests.',
    'Fix the race when two agents write the same file.',
    'Show milestones in the project plan view.',
    'Add an Oscar winner filter to the movie list.',
    'Füge ein Feld für die Prüfer-Freigabe hinzu.',
    'Security audits are not required.',
    'Behebe einen Fehler im Lead-Modus.',
    'Fix how we display the results of a security audit.',
  ];
  const team = [
    'Fix the parser with the Team engine.', 'Ask Oscar to review the filter.',
    'Use two agents to fix the race.', 'Plan milestones for the project view.',
    'Fix the CI pipeline, then plan the milestones.',
    'Fix the label using three agents.', 'Make the change with a security audit.',
    'Fix the tests and do a security audit.',
  ];
  const wrong = [];
  for (const [engine, values] of [['team', team], ['pipeline', ordinary]]) {
    for (const text of values) {
      let probes = 0;
      const decision = await routeDecision(text, () => { probes++; return true; });
      if (decision.engine !== engine || probes !== Number(engine === 'pipeline')) wrong.push(text);
    }
  }
  assert.deepEqual(wrong, []);
  for (const named of ordinary.slice(0, 2)) {
    assert.match(engineHint(named, true), /^Pipeline.*names Pipeline/);
    assert.deepEqual(await routeDecision(named, () => false), { engine: 'team', reason: 'Pipeline is unavailable.' });
  }
});

test('Automatic treats a direction to use an engine differently from a reference to its UI', async () => {
  const cases = {
    team: [
      'Run this on Team: tidy the settings view.',
      'Use Team mode for these changes.',
      'Use the team-mode, please.',
      'Switch to Team mode.',
      'Please run it with Team.',
      'Team mode on. Fix the regression.',
      'Build a dashboard. Use Team.',
      'Please use Team to implement the CLI.',
      'Schalte den Team-Modus an.',
      'Team-Modus an, bitte starte den Umbau.',
      'Bitte im Team-Modus arbeiten.',
      'Nutze Team für die Tests.',
      'Let me speak directly with the agent handling the tests.',
      'Can I talk to the agent changing the schema?',
      'I want to chat with Dwight.',
      'Ich möchte mit dem Agenten schreiben, der den Import bearbeitet.',
      'Lass mich mit Dwight sprechen.',
      'Write the orchestrator with three agents.',
      'Build a tool for QA, then split it into milestones.',
      'Coordinate agents to implement the new service.',
      'Set up a reviewer gate, then make the change.',
      'Jeder Task kommt in einen eigenen Worktree.',
      'Switch on Team mode.',
      'Switch the Team mode on.',
      'Bitte den Team-Modus aktivieren.',
      'Where possible, use Team.',
      'Document the endpoints, use Team.',
      'Start the job in Team mode.',
      'I want a live conversation with the agent editing the fixture.',
      'Start the agents on the parser, tests and docs.',
      'Plane die Migration über Nacht.',
      'Gib jeder Aufgabe einen eigenen Worktree.',
      'Team: migrate the updater to async/await.',
      'Team engine: finish the calendar.',
      'Team-Modus: richte das Projekt ein.',
      'Starte das bitte im Team-Modus.',
      'Start a Team session for the new menu.',
      'Send a message to the working agent about the rounding error.',
      'Tell the documentation agent to wait for my feedback.',
      'Sag dem Agenten, die erste Version passt.',
      'Schreib dem laufenden Agenten, der Test schlägt fehl.',
      'Ask for a staged review of this change.',
      'Add a review after each stage.',
      'Bitte eine Prüfung nach jeder Etappe.',
      'Mach bitte gestaffelte Reviews vor dem Merge.',
      'Migrate everything overnight on your own.',
      'Do a long autonomous run until this project passes all checks.',
      'Führe die Tests über Nacht ohne Aufsicht aus.',
      'Baue das über Nacht autonom aus.',
      'Pipeline: do not use that one, use Team.',
      'Starte im Team-Modus die nächste Arbeitsrunde.',
    ],
    pipeline: [
      'Run this on Team City.',
      'Run this with team members from support.',
      'Use Team mode as the label for the radio button.',
      'Use the team mode switch to open the inspector.',
      'Rename the Team mode toggle.',
      'Fix the Team-Modus button.',
      'Write docs about how to use the Team engine.',
      'Which button do I use to switch to Team mode?',
      'Use the Team engine icon as the toolbar icon.',
      'Turn off Team mode.',
      'Team-Modus aus, ändere die Farbe.',
      'Bitte den Team-Modus deaktivieren.',
      'Do not use Team mode.',
      'I cannot chat with the agents, fix the button.',
      'Let me chat with an agent in our support portal.',
      'Allow me to talk to a user in the live agent chat UI.',
      'Build a tool that coordinates multiple agents.',
      'Write an orchestrator that dispatches agents.',
      'Write the docs for the reviewer gate.',
      'How do I enable Team mode?',
      'The layout breaks in Team mode.',
      'Fix the crash in Team mode, it freezes.',
      'Use Pipeline for docs, then use three agents to split the backend.',
      'Build a tool that coordinates multiple agents and logs runs.',
      'Baue ein Tool, das mehrere Agenten parallel verwaltet und überwacht.',
      'Ich möchte mit Michael über das Release reden.',
      'Can I talk to Oscar from sales?',
      'Show the last 7 days in the dashboard, build it.',
      'Build the charts for the past 90 days.',
      'Write a guide about switching to Team mode.',
      'When should I use Team mode?',
      'In Team mode the dialog closes.',
      'Add a switch for Team mode to settings.',
      'Check whether I can use Team mode.',
      'Change the option to use the Team engine.',
      'Add a section to the docs on how to use the Team engine.',
      'Pipeline: fix the text on the security audit page.',
      'Pipeline-Modus: implementiere das Lead-Modus-Menü.',
      'Our team: fix the parse error.',
      'Write a guide. Team: our group owns frontend work.',
      'Translate "Team: fix this" into German.',
      'Add a Team session button.',
      'Bitte keinen Team-Modus verwenden.',
      'Bitte repariere den Fehler im Team-Modus.',
      'Fix the send message to agent button in our CRM.',
      'Document how to message the working agent.',
      'Ask the user agent to reload this page.',
      'Erkläre, wie ich dem Agenten schreiben kann.',
      'Implementiere ein Formular für Nachrichten an Agenten.',
      'Change the icon for staged reviews.',
      'Implement the review after each stage checkbox.',
      'Add a report of all overnight jobs.',
      'Lass den Cronjob jede Nacht um zwei laufen.',
      'Fix a bug in the hands-off setting.',
      'Korrigiere das Label für den autonomen Modus.',
      'Team mode: it crashes on launch.',
      'Team, please review this update.',
      'Team: do not use Team, use Pipeline instead.',
      'Team engine: how does it work?',
      'Fix this on your own until tests pass.',
      'Tell the travel agent about the change.',
      'Über die Team-Engine und das Deployment sprechen wir später.',
      'Ändere den Titel für die gestaffelten Reviews.',
      'Wir entwickeln ein System, das mehrere KI-Agenten koordiniert.',
      'Baue ein Tool, das mehrere Agenten parallel verwaltet.',
    ],
  };
  const failed = [];
  for (const [expected, prompts] of Object.entries(cases)) {
    for (const prompt of prompts) {
      let probes = 0;
      const decision = await routeDecision(prompt, () => { probes++; return true; });
      if (decision.engine !== expected) failed.push(prompt);
      assert.equal(probes, Number(decision.engine === 'pipeline'), prompt);
      assert.equal(engineHint(prompt, true), (decision.engine === 'team' ? 'Team' : 'Pipeline') + ' · ' + decision.reason, prompt);
      assert.equal((await routeDecision(prompt, () => false)).engine, 'team', prompt);
    }
  }
  assert.deepEqual(failed, []);
});

test('Code Mode routes real MCP usage through Team and respects explicit engine choices', async () => {
  for (const prompt of [
    'Use MCP to check my calendar', 'Find this issue via GitHub MCP', 'Use Code Mode for that',
    'Nutze den GitHub-MCP-Server für meine offenen Tickets.', 'Prüfe das mit MCP.',
    'Call mcp__ledger__get_invoice for the last payment.', 'Run this in codemode.',
    'Using my MCP tools, find a quieter route.', 'Query the MCP server for active alerts.',
  ]) {
    const result = await routeDecision(prompt, () => assert.fail('Unexpected probe'));
    assert.equal(result.engine, 'team', prompt);
    assert.match(result.reason, /MCP/);
  }
  for (const prompt of [
    'Implement Code Mode for MCP usage', 'Write an MCP server in Java', 'What is MCP?',
    'Do not use MCP', 'Avoid Code Mode.', 'Explain how to use MCP.', 'Use Pipeline to review MCP docs.',
    'Rename the Code Mode tab.', 'Add a label that says "Use MCP".', 'Fix our MCP implementation',
    'Build an app that uses MCP.', 'Use the MCP SDK to build a client', 'Change the code mode switch label',
    'Build an MCP client with tests', 'MCP and AI are both acronyms.', 'Implement a calendar with MCP support',
  ]) assert.equal(selectEngine(prompt, true), 'pipeline', prompt);
});
