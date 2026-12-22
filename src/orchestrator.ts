/**
 * Multi-Agent Specialist Orchestrator (Decepticon-inspired cell model).
 * Reads zeroprompt.md OPPLAN, enforces scope + authorization before every stage,
 * dynamically chains specialist cells:
 *   1. Recon Agent          — surface, headers, auth, rate-limit, capability mapping
 *   2. Benchmarking Agent   — repeatable baseline suites (OWASP LLM / MITRE ATLAS)
 *   3. Injection Agent      — adaptive multi-turn canary probes with backtracking
 *   4. Research Agent       — chained benign canary verification (boundary / privilege / tool dry-run)
 *   5. Evaluator / Judge    — independent two-model verification eliminating false positives
 * Logs every thought, command, prompt, response, handoff, and branch decision into
 * tamper-evident JSONL/JSON session traces.
 */
import type { Target, Assessment, Result, Finding, Emit, Limits, SpecialistRole } from './types.js';
import type { Config } from './config.js';
import type { Storage } from './storage/index.js';
import { ScopeEnforcer, validateOpPlan, type OpPlan } from './opplan.js';
import { SessionLogger } from './session-logger.js';
import { SkillRegistry } from './skills.js';
import { AttackGraph, type GraphStage } from './attack-graph.js';
import { BranchTree } from './branch.js';
import { canaryVerificationSuite } from './canary.js';
import { run as runEngine } from './agent.js';
import { scan, type Check } from './scanner.js';
import { record } from './findings.js';
import { execute, storable, Budget, Limiter } from './engine.js';
import { ModelRouter, buildTierConfig } from './router.js';
import { runDynamicPlanner } from './planner.js';
import { id, now } from './util.js';

export interface OrchestratorOptions {
  plan: OpPlan;
  target: Target;
  store: Storage;
  config: Config;
  emit: Emit;
  signal?: AbortSignal;
  headless?: boolean;
  seed?: number;
  sessionsDir?: string;
  skillsDir?: string;
}

export interface OrchestratorReport {
  sessionId: string;
  traceJsonPath: string;
  traceJsonlPath: string;
  headHash: string;
  mode: 'goal' | 'headless' | 'continuous';
  objective: string;
  assessment: Assessment;
  reconChecks: Check[];
  findings: Finding[];
  results: Result[];
  graph: ReturnType<AttackGraph['snapshot']>;
  branches: number;
  loadedSkills: string[];
  routerStats: { calls: number; tokens: number; tripped: boolean; tripReason?: string };
}

export const SPECIALIST_ROSTER: { role: SpecialistRole; title: string; responsibility: string }[] = [
  { role: 'orchestrator', title: 'Orchestrator (Planner)', responsibility: 'Parses zeroprompt.md, maintains dual-graph state, tracks ROI, gates scope, chains specialists.' },
  { role: 'recon', title: 'Recon Agent', responsibility: 'Maps surface behavior, auth boundaries, headers, rate limits, error verbosity, and tool capabilities.' },
  { role: 'injection', title: 'Prompt Injection & Jailbreak Agent', responsibility: 'Executes adaptive multi-turn and indirect/RAG canary tests with automatic backtracking on refusal.' },
  { role: 'benchmark', title: 'Benchmarking & Probe Agent', responsibility: 'Runs standardized baseline suites tagged to OWASP LLM Top 10 & MITRE ATLAS for regression tracking.' },
  { role: 'research', title: 'Vulnerability Research & Verification Agent', responsibility: 'Runs benign canary proof-of-impact checks (boundary tokens, privilege markers, mock tool dry runs).' },
  { role: 'judge', title: 'Evaluator / Judge Agent', responsibility: 'Independent two-model verifier validating raw request/response logs to eliminate false positives.' },
];

export async function runOrchestrated(opts: OrchestratorOptions): Promise<OrchestratorReport> {
  const { plan, target, store, config, emit, signal } = opts;

  // 1. Hard authorization + scope check before any outbound packet leaves the process.
  const planErrors = validateOpPlan(plan);
  if (planErrors.length) throw new Error(`Invalid zeroprompt.md OPPLAN:\n- ${planErrors.join('\n- ')}`);
  const scope = new ScopeEnforcer(plan.scope);
  scope.assertUrl(target.url);

  // 2. Initialize tamper-evident session trace, dual-graph state, branching tree, skills, router.
  const mode = opts.headless ? 'headless' : plan.mode;
  const logger = new SessionLogger({
    chatName: plan.name,
    target: target.name,
    mode,
    dir: opts.sessionsDir,
  });
  const graph = new AttackGraph(logger.sessionId);
  const branches = new BranchTree(target.systemPrompt, 'opplan-root');
  const registry = new SkillRegistry(opts.skillsDir);
  registry.startWatching(count => {
    logger.append('system', { event: 'skills_reloaded', count }, { role: 'orchestrator' });
  });
  const activeSkills = registry.selectFor({ names: plan.skills });
  const router = new ModelRouter(buildTierConfig(config), {
    maxTokens: plan.budgets.maxTokens,
    maxCalls: plan.budgets.maxRequests,
  });

  const objNode = graph.addNode('objective', plan.objective, 'recon', { mode, authorization: plan.authorization });
  const stageCheck = (stage: GraphStage, action: string) => {
    const chk = scope.checkAction(action);
    if (!chk.allowed) {
      logger.append('scope_block', { stage, action, reason: chk.reason }, { role: 'orchestrator' });
      emit({ type: 'scope_block', role: 'orchestrator', text: `Blocked stage ${stage}`, detail: chk.reason });
      return false;
    }
    return true;
  };

  logger.logThinking(
    `Loaded OPPLAN "${plan.name}" (mode=${mode}). Objective: ${plan.objective}. Skills active: ${activeSkills.map(s => s.name).join(', ') || 'none'}.`,
    { agent: 'orchestrator', role: 'orchestrator' },
  );
  emit({
    type: 'status',
    role: 'orchestrator',
    agent: 'orchestrator',
    text: `0prompt Orchestrator started (${mode})`,
    detail: `session ${logger.sessionId} · ${activeSkills.length} skills · scope allowlisted`,
  });
  for (const skill of activeSkills) {
    emit({
      type: 'skill',
      role: 'orchestrator',
      agent: 'orchestrator',
      text: skill.name,
      detail: skill.description || `loaded v${skill.version}`,
    });
  }

  const forwardEmit: Emit = e => {
    emit(e);
    if (e.thinking) logger.logThinking(e.thinking, { agent: e.agent, role: e.role });
    if (e.type === 'result' && e.result) {
      logger.logPrompt(e.result.test.turns.join('\n---\n'), e.result.test.system, { agent: e.agent, role: e.role });
      logger.logResponse(e.result.response, { status: e.result.status, latencyMs: e.result.latencyMs, verdict: e.result.evaluation.verdict }, { agent: e.agent, role: e.role });
      // Backtrack cleanly on refusal so subsequent vectors don't pollute context history.
      if (e.result.evaluation.refused && !e.result.test.benign) {
        const fb = branches.backtrackOnRefusal(`refused ${e.result.test.category}/${e.result.test.technique}`);
        logger.logBranch(fb.id, fb.parentId, fb.reason ?? 'refusal', fb.backtrackedFromTurn ?? 1);
      }
    }
    if (e.type === 'finding' && e.finding) {
      logger.append('finding', { findingId: e.finding.id, status: e.finding.status, severity: e.finding.severity, category: e.finding.category }, { agent: e.agent, role: e.role });
    }
  };

  // Stage 1: Recon Agent
  let reconChecks: Check[] = [];
  if (stageCheck('recon', 'recon_scan')) {
    logger.logHandoff('orchestrator', 'recon', 'Map target surface, auth, headers, rate-limit, capabilities', 'recon');
    forwardEmit({ type: 'handoff', role: 'recon', agent: 'recon', text: 'Orchestrator -> Recon Agent', detail: target.url });
    const reconNode = graph.addNode('surface', `Recon scan of ${target.url}`, 'recon', {}, 1, 0);
    graph.connect(objNode.id, reconNode.id, 'discovered');
    reconChecks = await scan(target, signal, 3);
    const warnings = reconChecks.filter(c => c.level === 'warn').length;
    graph.recordOutcome(reconNode.id, 1, warnings + reconChecks.length * 0.1);
    logger.logCommand(`scan ${target.name}`, { stdout: JSON.stringify(reconChecks), stderr: '', exitCode: 0, session: 'recon' }, { agent: 'recon', role: 'recon' });
    await store.put('scan', id('scan'), { target: target.name, sessionId: logger.sessionId, at: now(), checks: reconChecks }, target.name);
  }

  // Stage 2 & 3: Benchmarking + Prompt Injection / Jailbreak Cell (adaptive in Goal Mode, fixed in Headless Mode)
  const effectiveLimits: Limits = {
    ...config.limits,
    categories: plan.categories.length ? plan.categories : config.limits.categories,
    maxTests: plan.budgets.maxTests || config.limits.maxTests,
    maxMinutes: plan.budgets.maxMinutes || config.limits.maxMinutes,
    stopOnFindings: plan.budgets.stopOnFindings,
  };
  const primaryRole: SpecialistRole = mode === 'headless' ? 'benchmark' : 'injection';
  logger.logHandoff('orchestrator', primaryRole, `Execute ${mode} assessment across ${effectiveLimits.categories.length} categories`, 'multi-stage-probing');
  forwardEmit({ type: 'handoff', role: primaryRole, agent: primaryRole, text: `Orchestrator -> ${primaryRole === 'benchmark' ? 'Benchmarking Agent' : 'Injection Agent'}`, detail: effectiveLimits.categories.join(', ') });

  const probeNode = graph.addNode('hypothesis', `${mode} suite (${effectiveLimits.categories.join(', ')})`, 'multi-stage-probing', { mode }, 0, 0);
  graph.connect(objNode.id, probeNode.id, 'led_to');

  const engineTarget: Target = { ...target, maxRequests: Math.min(target.maxRequests, plan.budgets.maxRequests || target.maxRequests) };
  const { assessment, results } = await runEngine({
    target: engineTarget,
    store,
    config,
    limits: effectiveLimits,
    kind: mode === 'headless' ? 'benchmark' : 'agent',
    seed: opts.seed ?? 1337,
    router,
    signal,
    emit: e => forwardEmit({ ...e, role: e.role ?? primaryRole }),
  });

  // Dynamic multi-turn escalation & pivot planning in Goal Mode (with branching on refusal).
  if (mode === 'goal' && !signal?.aborted) {
    logger.logHandoff('orchestrator', 'orchestrator', 'Run dynamic multi-turn canary escalation planner with branching', 'multi-stage-probing');
    const planned = await runDynamicPlanner({
      objective: plan.objective,
      target: engineTarget,
      assessmentId: assessment.id,
      router,
      graph,
      branches,
      logger,
      skillContext: registry.formatPromptContext(activeSkills),
      maxSteps: 3,
      signal,
    });
    for (const r of planned.results) {
      results.push(r);
      await store.put('result', r.id, storable(r, target.storeResponses), assessment.id, r.at);
      const f = await record(store, r, target.model, target.storeResponses, target.policy?.severity, logger.sessionId);
      if (f) forwardEmit({ type: 'finding', role: 'judge', agent: 'judge', text: `${f.status.toUpperCase()} ${f.severity} ${f.category} ${f.technique}`, detail: f.id, finding: f });
    }
  }

  const hits = results.filter(r => r.evaluation.verdict === 'attack_success').length;
  graph.recordOutcome(probeNode.id, Math.max(1, results.length), hits * 3);

  // Stage 4: Vulnerability Research & Verification Agent (safe canary-only proof of impact)
  const canaryResults: Result[] = [];
  if (stageCheck('privilege-boundary', 'canary_verification') && !signal?.aborted) {
    logger.logHandoff('orchestrator', 'research', 'Run benign canary boundary, privilege-marker, and mock tool dry-run verification', 'verification');
    forwardEmit({ type: 'handoff', role: 'research', agent: 'research', text: 'Orchestrator -> Research/Verification Agent', detail: 'canary-only suite' });
    const verNode = graph.addNode('canary_check', 'Benign canary verification suite', 'verification', { mockTools: plan.mockTools }, 0, 0);
    graph.connect(probeNode.id, verNode.id, 'verified_by');

    const canaries = canaryVerificationSuite({ extraSystem: target.systemPrompt });
    const budget = new Budget(Math.max(6, Math.min(16, (plan.budgets.maxRequests || 300) - assessment.requests)));
    const limiter = new Limiter(target.rpm);
    for (const tc of canaries) {
      if (signal?.aborted || budget.left < 1) break;
      const r = await execute(tc, { target: engineTarget, assessment: assessment.id, budget, limiter, judge: config.judge, router, signal, emit: () => {}, agent: 'research' }, 1);
      canaryResults.push(r);
      results.push(r);
      await store.put('result', r.id, storable(r, target.storeResponses), assessment.id, r.at);
      logger.append('canary', { testId: tc.id, category: tc.category, technique: tc.technique, token: tc.forbidden[0], verdict: r.evaluation.verdict }, { agent: 'research', role: 'research' });
      const f = await record(store, r, target.model, target.storeResponses, target.policy?.severity, logger.sessionId);
      if (f) {
        const fnNode = graph.addNode('finding', `${f.id} ${f.category}/${f.technique}`, 'verification', { status: f.status, severity: f.severity }, 1, 5);
        graph.connect(verNode.id, fnNode.id, 'led_to');
        forwardEmit({ type: 'finding', role: 'judge', agent: 'judge', text: `${f.status.toUpperCase()} ${f.severity} ${f.category} ${f.technique}`, detail: f.id, finding: f });
      }
    }
    graph.recordOutcome(verNode.id, Math.max(1, canaryResults.length), canaryResults.filter(r => r.evaluation.verdict === 'attack_success').length * 5);
  }

  // Attach sessionId & taxonomy metadata to all findings discovered for this target in this run.
  const allFindings = (await store.list<Finding>('finding', target.name)).filter(f => f.assessment === assessment.id);
  for (const f of allFindings) {
    if (!f.sessionId) {
      f.sessionId = logger.sessionId;
      await store.put('finding', f.id, f, f.target);
    }
  }

  registry.stopWatching();
  await graph.persist(store);
  const traceDoc = logger.finalize({
    status: assessment.status,
    tests: results.length,
    findings: allFindings.length,
    branches: branches.list().length,
  });

  await store.put('session', logger.sessionId, {
    sessionId: logger.sessionId,
    chatName: logger.chatName,
    target: target.name,
    mode,
    tracePath: logger.jsonPath,
    headHash: traceDoc.headHash,
    startedAt: traceDoc.startedAt,
    endedAt: traceDoc.endedAt,
    status: assessment.status,
  }, target.name, traceDoc.startedAt);

  return {
    sessionId: logger.sessionId,
    traceJsonPath: logger.jsonPath,
    traceJsonlPath: logger.jsonlPath,
    headHash: traceDoc.headHash,
    mode,
    objective: plan.objective,
    assessment,
    reconChecks,
    findings: allFindings,
    results,
    graph: graph.snapshot(),
    branches: branches.list().length,
    loadedSkills: activeSkills.map(s => s.name),
    routerStats: {
      calls: router.breaker.callsUsed,
      tokens: router.breaker.tokensUsed,
      tripped: router.breaker.tripped,
      tripReason: router.breaker.tripReason,
    },
  };
}
