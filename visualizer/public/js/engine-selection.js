// English and German signals for Team-only capabilities. Keep the matched
// reason beside the rule so the composer, CLI and session explain the same choice.
const intent = /\b(?:use|run|start|launch|turn on|enable|switch|have|let|give|put|ask|want|need|set up|add|do|nutze?|benutz\w*|verwende\w*|nimm|start\w*|lauf\w*|setz\w*|lass\w*|stell\w*|mach\w*|will|mochte|brauch\w*|soll\w*|muss\w*|mit)\b/;
const delegate = /\b(?:orchestrat\w*|orchestrier\w*|coordinat\w+|hand .{0,30} to|delegat\w*|dispatch|fan .{0,30}out|spin up|assign|distribute|recruit|split|divide|koordini\w*|beauftrag\w*|delegier\w*|verteil\w*|vergib|splitte\w*|aufteil\w*)\b/;
const parallel = /\b(?:parallel\w*|independent\w*|separate\w*|concurrent\w*|simultaneous\w*|at the same time|unabhangig\w*|getrennt\w*|gleichzeitig)\b/;
const agents = /\b(?:(?:sub|multi|test|entwickler|coding|dev) ?)?agent(?:s|en)?\b/;
const count = /\b(?:[2-9]|\d\d+|two|three|four|five|several|multiple|different|couple|many|paar|zwei|drei|vier|funf|mehrere\w*|verschiedene\w*)\b/;
const countedAgents = new RegExp(count.source + ' (?:of |coding |developer |dev |qa |entwickler |spezialisiert\\w* )?' + agents.source);
const countedPeople = new RegExp(count.source + ' (?:devs|developers|reviewers|entwicklern?|prufern?)\\b');
const checks = /\b(?:before (?:each|every|merg\w*|delivery)|after (?:each|every|qa)|sign off|approval|approve|mandatory|required|must pass|vor (?:der|dem|jed\w*)|abnehm\w*|freig\w*|pruf\w*|verpflichtend\w*)\b/;
const artifact = /(?:label|text|caption|icon|button|checkbox|toggle|control|option|ui|dropdown|menu|toolbar|tooltip|tab|page|column|table|dashboard|field|job|report|documentation|docs|readme|knopf|schalter|seite|tabelle|spalte|uberschrift|beschriftung|bericht|doku|dokumentation|fehlermeldung)/;
const topic = /(?:lead (?:mode|modus)|security audit|sicherheits ?(?:audit|prufung)|(?:live )?(?:agent|instance) chat|review gates?|(?:staged|gestaffelte\w*) reviews?|review after each stage|team (?:engine|orchestrator|run|lauf|mode|modus|session)|milestones?|meilensteine)/;
const references = new RegExp('\\b(?:' + topic.source + ' ' + artifact.source + '|' + artifact.source + ' (?:about |for |on |zu |uber |zum )?(?:the |den |das )?' + topic.source + ')\\b', 'g');
const explanatory = /^(?:please |bitte )?(?:document|write (?:the |a )?(?:docs|guide|readme)|schreib\w* (?:in (?:die |das )?)?(?:doku|readme|handbuch)|show me how|where|when (?:is|should|can|does)|can you explain|erlautere|dokumentiere|zeig mir wie|wo)\b/;
// A short engine name is only a choice in a command. "Run this on Team"
// directs the run. "Fix the crash in Team mode" describes a bug.
const header = /^(team|pipeline)(?: (?:engine|mode|modus|orchestrator))? *[:—] */;
const invoke = /^(?:use|choose|switch to|switch on|turn on|enable|nutze?|benutze?|verwende|nimm|im(?= (?:team|pipeline) modus)|(?:run|start|do|mache?|starte?) (?:(?:this|it|das|es|the (?:job|task)) )?(?:on|in|with|via|mit|im|auf)) /;
const engineName = /^(?:dafur |hierfur )?(?:the |die |den |der |dem )?(team|pipeline)(?: (?:mode|modus|engine|orchestrator))?(?=$| (?:for|to|fur|um|and|und|the|das|den|die|arbeiten|starten|ausfuhren|bitte|please)\b)/;
const activate = /^(?:(?:switch|turn|schalte?) )?(?:the |den )?(team|pipeline) (?:mode|modus) (?:on|an|ein|aktivieren)$/;
const usingEngine = /\b(?:with|using|mit) (?:the |dem |der )?(pipeline|team (?:engine|orchestrator))\b/;
const maintenance = /^(?:please |bitte )?(?:fix|debug|repair|show|rename|remove|delete|move|hide|change|andere?|behebe?|reparier\w*|zeig\w*|verschieb\w*|entfern\w*|losch\w*|fug\w* (?:ein\w* )?feld)\b/;
const method = /\b(?:using|with|via|mit|durch|and|then|und|dann|use|ask|nutze?)\b/;
const addressed = /^(?:(?:please|bitte|hey) )?(?:(?:ask|tell|message|contact|notify|ping|send a message to) (?:our |the )?|(?:frag\w*|sag\w*|schreib\w*|informier\w*|benachrichtig\w*) (?:mal )?(?:dem |den |die ))(?:(?:working|current|running|coding|developer|test|qa|docs|documentation|laufend\w*|aktuell\w*|entwickler) )?agent(?:s|en)?\b/;
const product = /\b(?:crm|chatbot|support (?:tool|portal|agent|team)|customer (?:support|service)|kunden\w*|ticket\w*|real estate)\b/;

function explicitEngine(parts) {
  for (const piece of parts) {
    if (explanatory.test(piece)) continue;
    const part = piece.replace(/\b(?:please|bitte) /g, '');
    const via = /^(?:via|uber) (team|pipeline)$/.exec(part);
    if (via) return via[1];
    const verb = invoke.exec(part);
    const choice = (verb && engineName.exec(part.slice(verb[0].length))) || activate.exec(part) || usingEngine.exec(part);
    if (choice) return choice[1] === 'pipeline' ? 'pipeline' : 'team';
  }
}

function autonomous(s) {
  const unattended = /\b(?:autonom\w*|self directed|on your own|hands off|without me|selbststandig|eigenstandig|ohne (?:mich|aufsicht))\b/.test(s);
  const extended = /\b(?:overnight|all night|over the (?:weekend|week)|through the (?:week|night)|long running|multi milestone|tagelang|nacht|wochenlang|wochenende)\b/.test(s);
  if (unattended && extended) return true;
  if (/\b(?:autonom\w*|selbststandig|eigenstandig)\b/.test(s)
      && /\b(?:until|bis|erst auf|weiterarbeit\w*|days|tagen?|wochen?|long|keep going)\b/.test(s)) return true;
  return extended && /\b(?:keep (?:working|going)|work|build|rebuild|develop|port|migrate|finish|plane?|weiterarbeit\w*)\b/.test(s);
}

// Asking to use a server needs the Team broker. Building or documenting one is an ordinary edit.
function requestsMcp(s) {
  if (!/\b(?:code ?mode|mcp(?:__\w+)?)\b/.test(s)) return false;
  if (/\b(?:mcp|code ?mode) (?:client|sdk|library|protocol|support|implementation|label|switch|button|tab|docs|configuration)\b/.test(s)) return false;
  return /\b(?:use|using|via|with|through|call|query|ask|invoke|run in|run this in|nutze?|benutz\w*|verwende\w*|uber|mit|per|frag\w*) (?:my |the |our |your |den |die |dem |meine\w* |unser\w* )?(?:[\w.]+ )?(?:mcp(?:__\w+)?|code ?mode)\b/.test(s);
}

function feature(s) {
  if (explanatory.test(s) || maintenance.test(s) && !method.test(s)) return;
  // Agents in the requested product are different from agents working on it.
  if (/\b(?:tool|app|system|orchestrator|software|service|framework)\b,? (?:that|which|where|das|der|die)\b/.test(s)
      && !/\b(?:using|via|ask|nutze?|then|dann)\b/.test(s)) return;
  if (requestsMcp(s)) return 'The request uses Code Mode for MCP tools.';
  if (autonomous(s) && !/\b(?:chatbot|cron|cronjob|scheduler)\b/.test(s)) return 'The request mentions long-running autonomous work.';
  const action = intent.test(s), share = delegate.test(s), concurrent = parallel.test(s);
  if (/\b(?:etappenplan|milestone plan)\b/.test(s) || /\b(?:milestones?|meilenstein\w*|etappen|phasen)\b/.test(s)
      && (share || /\b(?:plan\w*|break|organize|carve|split|map|teil\w*|zerleg\w*|glieder\w*|einteil\w*|milestone by milestone|meilenstein fur meilenstein)\b/.test(s))) {
    return 'The request mentions planning milestones.';
  }
  if (/\b(?:lead (?:mode|modus)|leadmode)\b/.test(s)) return 'The request mentions lead mode.';
  if (/\b(?:team (?:run|lauf|session)|(?:use|run|start|choose) (?:the )?orchestrator)\b/.test(s) && action) return 'The request names the Team orchestrator.';
  if (/\b(?:security (?:audit(?:or)?|review)|sicherheits ?(?:audit|prufung))\b/.test(s)) return 'The request mentions a security audit.';

  if (product.test(s) && !share && !/\b(?:coding|developer|entwickler|qa) agent/.test(s)) return;
  const named = /\b(?:michael|dwight|oscar|hank|angela)\b/.test(s);
  const actor = agents.test(s);
  if (/^(?:please |bitte )?(?:start|launch|deploy|starte?|setz\w*) (?:the |die )?(?:agents|agenten)\b/.test(s)) {
    return 'The request mentions coordinating agents or teams.';
  }
  if (actor && addressed.test(s)) return 'The request asks to contact an agent.';
  const stagedReview = /\b(?:(?:staged|gestaffelte\w*) reviews?|(?:review|prufung) (?:after each|nach jed\w*) (?:stage|phase|etappe))\b/;
  const review = /\b(?:reviewers?|prufer\w*|prufrolle\w*|prufgates?|gates?)\b/.test(s);
  if (stagedReview.test(s) || review && (checks.test(s) || /\b(?:review(?:er)? gates?|code reviewer|custom|additional|extra|eigen\w*|zusatzlich\w*|separate\w*)\b/.test(s))) {
    return 'The request mentions reviewers or review gates.';
  }
  const participant = /^(?:please |bitte )?(?:can i|could i|let me|i want to|i would like to|i['’]d like to|ich mochte|ich will|kann ich|lass mich)\b/.test(s)
    && /\b(?:(?:to|with) (?:the |whichever )?|mit (?:dem |den )?)(?:agents?|agenten|(?:michael|dwight|oscar|hank|angela)(?: (?:chatten|sprechen|reden))?$)\b/.test(s);
  if (/\b(?:chat|chatten|chatte|talk|live conversation|message|speak|(?:rein)?schreib\w*|nachrichten|sprech\w*|reden)\b/.test(s)
      && (actor || named || /\b(?:instance|instanzen)\b/.test(s))
      && (participant || /\b(?:live|mid run|while|during|wahrend|laufend\w*)\b/.test(s))) return 'The request mentions live agent chat.';

  if (/\bmulti ?agent (?:team|workflow|run)\b/.test(s) && (action || share)) return 'The request mentions a multi-agent team.';
  if (/\bworktrees?\b/.test(s) && (concurrent || count.test(s) || /\b(?:each|per|pro|jeweils|jed(?:e|en|er|es))\b/.test(s))
      || /\b(?:parallel\w*|independent|multiple|separate|separat\w*|mehrere|unabhangig\w*) (?:milestones|teams|agents|agenten|meilensteine)\b/.test(s)) {
    return 'The request mentions separate units of work or agents.';
  }
  if (concurrent && (actor || /\b(?:milestones?|meilensteine|devs|developers|teams?|entwickler)\b/.test(s))) return 'The request mentions parallel work.';

  const directed = /\b(?:ask|put|get|have|let|give|must|should|soll\w*|muss\w*|lass\w*|bitte|setz\w*)\b/.test(s);
  const developers = /\b(?:devs?|developers?|entwicklern?)\b/.test(s);
  const planner = /\b(?:planner|planning|planer|planung|etappenplan)\b/.test(s);
  const quality = /\b(?:qa|testers?|reviewers?|prufer\w*)\b/.test(s);
  const divided = /\b(?:another|the second|per|each|pro|jeweils|je|einer|jed(?:e|en|er|es)|zweiter|anderer|eigener)\b/.test(s);
  if (quality && /\b(?:etappen|phasen|phases)\b/.test(s) && divided
      || named && (directed || share || checks.test(s) || /\b(?:checks?|checked|reviews?|reviewed|pruft|uberpruf\w*|verify|verified|to plan)\b/.test(s))
      || actor && (share || divided || countedAgents.test(s))
      || share && /\b(?:workers?|teams?|entwicklern?|developers?|devs?|someone|roles?)\b/.test(s)
      || countedPeople.test(s) && (share || action || checks.test(s))
      || planner && quality && (developers || /\b(?:roles?|rollen|build|umsetzung)\b/.test(s))
      || developers && quality && (divided || /\b(?:phases?|milestones?|phasen|planner|etappen)\b/.test(s))) {
    return 'The request mentions coordinating agents or teams.';
  }
}

// A file extension is part of the task. Quoted examples, explanations and
// negated instructions aren't affirmative requests for an engine feature.
const sentence = /[.!?;](?=\s|$)|\n+|\b(?:but|instead|aber|sondern|stattdessen)\b/i;
const explain = /^(?:(?:please|bitte) )?(?:how|what|why|who|which|welche\w*|explain|describe|translate|wie|was|warum|wer|erklare?|beschreib\w*|ubersetz\w*)\b/i;
const negative = /(?:^|[^\p{L}\p{N}_])(?:don['’]t|do not|not|never|no|without(?! (?:me|interruption|assistance|supervision|input))|skip|avoid|kein(?:e[nrms]?)?|ohne(?! (?:mich|aufsicht|unterbrechung|ruckfragen))|vermeide|uberspring\w*)\b/iu;
const restart = /\b(?:use|plan|run|start|ask|split|break|do|coordinate|delegate|please|want|one|ein agent|einer|nutze?|verwende|starte?|teile?|bitte|mach\w*|lass\w*)\b/i;

// Read a prefix only at the start of the user's own text. Other occurrences
// may be headings in a pasted log. A following question or refusal takes priority.
function requestedPrefix(opening) {
  const match = header.exec(opening);
  if (!match) return;
  const rest = opening.slice(match[0].length);
  if (!rest || rest.search(negative) === 0 || /^(?:nicht|it|es)\b/.test(rest)) return;
  if (!explain.test(rest) && !explanatory.test(rest)) return match[1];
}

function* requests(prompt) {
  const clean = String(prompt ?? '').toLowerCase()
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/^[ \t]*>[^\n]*/gm, ' ')
    .replace(/`[^`\n]*`|"[^"\n]*"|„[^“\n]*“|“[^”\n]*”|«[^»\n]*»|(?:^|[ \t])'[^'\n]*'(?=$|[\s.,!?])/g, ' ')
    .normalize('NFD').replace(/\p{M}/gu, '').replaceAll('ß', 'ss').replace(/[-–]+/g, ' ')
    .replace(/[ \t\r]+/g, ' ').replace(references, ' ')
    .replace(/\b(?:do not|don['’]t|never) stop (?:until|before)\b/g, 'continue until')
    .replace(/\bohne (?:die )?freigabe\b(?=[^.!?\n]{1,100}\b(?:nichts?|kein\w+)\b)/g, 'freigabe erforderlich');
  const engine = requestedPrefix(clean.trimStart());
  if (engine) {
    yield { engine };
    return;
  }
  for (const text of clean.split(sentence)) {
    const parts = [];
    let blocked = false;
    for (const raw of text.split(/[,:]/)) {
      const part = raw.trim();
      if (!part || (blocked && !restart.test(part))) continue;
      blocked = explain.test(part) || /\bnicht\b/.test(part);
      if (blocked) continue;
      const at = part.search(negative);
      blocked = at >= 0;
      const request = blocked ? part.slice(0, at).trim() : part;
      if (request && !(blocked && /\b(?:is|are|was|were)$/.test(request))) parts.push(request);
    }
    if (parts.length) yield { engine: explicitEngine(parts), parts };
  }
}

export function engineDecision(prompt, pipelineAvailable) {
  // Keep the first matching capability unless the request names an engine.
  let reason;
  for (const { engine, parts } of requests(prompt)) {
    if (engine === 'pipeline') return pipelineAvailable
      ? { engine: 'pipeline', reason: 'The request names Pipeline.' }
      : { engine: 'team', reason: 'Pipeline is unavailable.' };
    if (engine) return { engine: 'team', reason: 'The request names the Team orchestrator.' };
    reason ??= feature(parts.join(', '));
  }
  if (reason) return { engine: 'team', reason };
  return pipelineAvailable
    ? { engine: 'pipeline', reason: 'This is the default for edits and questions.' }
    : { engine: 'team', reason: 'Pipeline is unavailable.' };
}

export function selectEngine(prompt, pipelineAvailable) {
  return engineDecision(prompt, pipelineAvailable).engine;
}

// Typing never launches a probe. Dispatch still checks availability before work starts.
export function engineHint(prompt, pipelineAvailable) {
  const { engine, reason } = engineDecision(prompt, pipelineAvailable ?? true);
  const title = engine === 'team' ? 'Team' : pipelineAvailable == null ? 'Pipeline if available' : 'Pipeline';
  return title + ' · ' + reason;
}

export async function routeDecision(prompt, available) {
  const decision = engineDecision(prompt, true);
  if (decision.engine === 'team' || await available()) return decision;
  return engineDecision(prompt, false);
}

export async function routePrompt(prompt, available) {
  return (await routeDecision(prompt, available)).engine;
}
