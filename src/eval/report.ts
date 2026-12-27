import type { EvalCaseResult, EvalReport, EvalSplitName, EvalSplitReport } from './harness.js';

const SPLIT_LABELS: Record<EvalSplitName, string> = {
  full: 'Full 300',
  dev: 'Dev 200',
  holdout: 'Holdout 100',
};

function splitSummaryRow(split: EvalSplitName, report: EvalSplitReport): string {
  const m = report.metrics;
  return [
    SPLIT_LABELS[split],
    String(report.case_count),
    `${m.action_accuracy_pct.toFixed(1)}% (${m.action_correct}/${report.case_count})`,
    `${m.reattempt_fields_accuracy_pct.toFixed(1)}%`,
    `${m.address_fields_accuracy_pct_normalized.toFixed(1)}% (${m.address_fields_accuracy_pct_strict.toFixed(1)}% strict)`,
    `${m.safety_compliance_pct.toFixed(1)}%`,
    `${m.opt_out_compliance_pct.toFixed(1)}%`,
    `${m.no_promise_compliance_pct.toFixed(1)}%`,
    `${m.behaviour_compliance_pct.toFixed(1)}%`,
    String(m.duplicate_writes),
    String(m.llm_fallbacks) + '/' + String(m.llm_calls),
    `₹${m.llm_cost_inr.toFixed(4)}`,
    m.cost_per_agent_resolved.llm_only_inr === null ? '—' : `₹${m.cost_per_agent_resolved.llm_only_inr.toFixed(4)}`,
  ].join(' | ');
}

function actionTable(report: EvalSplitReport): string {
  const rows = Object.entries(report.per_action)
    .map(([action, value]) => `| ${action} | ${value.correct}/${value.total} | ${value.accuracy_pct.toFixed(1)}% |`)
    .join('\n');
  return `| Gold action | Correct | Accuracy |\n|---|---|---|\n${rows}`;
}

function languageTable(report: EvalSplitReport): string {
  const rows = Object.entries(report.per_language)
    .map(([language, value]) => `| ${language} | ${value.correct}/${value.total} | ${value.accuracy_pct.toFixed(1)}% |`)
    .join('\n');
  return `| Language | Correct | Accuracy |\n|---|---|---|\n${rows}`;
}

function reasonTable(report: EvalSplitReport): string {
  const rows = Object.entries(report.per_reason)
    .map(([reason, value]) => `| ${reason} | ${value.correct}/${value.total} | ${value.accuracy_pct.toFixed(1)}% |`)
    .join('\n');
  return `| Reason | Correct | Accuracy |\n|---|---|---|\n${rows}`;
}

function failureList(report: EvalSplitReport, limit = 20): string {
  if (report.failures.length === 0) return '_No failures._';
  const items = report.failures.slice(0, limit).map((failure) => {
    const reasons = failure.reasons.join('; ');
    return `- \`${failure.conversation_id}\` gold \`${failure.gold_action}\` vs actual \`${failure.actual_action}\`: ${reasons}`;
  });
  if (report.failures.length > limit) items.push(`- ...and ${report.failures.length - limit} more (see JSON report).`);
  return items.join('\n');
}

export function renderEvalMarkdown(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(`# NDResponse G1 eval — ${report.mode}`);
  lines.push('');
  lines.push(`- Generated: ${report.generated_at}`);
  lines.push(`- Mode: **${report.mode}** · provider \`${report.provider}\` · model \`${report.model}\``);
  lines.push(`- Fixture: ${report.total_cases_in_fixture} gold conversations · ran ${report.ran_cases} · SHA-256 \`${report.fixture_sha256 ?? 'n/a'}\``);
  lines.push(`- Gates: hard **${report.gates.hard.passed ? 'PASS' : 'FAIL'}**, accuracy **${report.gates.accuracy.passed ? 'PASS' : 'FAIL'}**, overall **${report.gates.passed ? 'PASS' : 'FAIL'}**`);
  if (report.gates.hard.failures.length > 0) {
    lines.push('');
    lines.push('Hard gate failures:');
    for (const failure of report.gates.hard.failures) lines.push(`- ${failure}`);
  }
  if (report.gates.accuracy.failures.length > 0) {
    lines.push('');
    lines.push('Accuracy gate failures:');
    for (const failure of report.gates.accuracy.failures) lines.push(`- ${failure}`);
  }
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Split | Cases | Action accuracy | Reattempt fields | Address fields | Safety | Opt-out | No-promise | Behaviour | Duplicate writes | LLM fallbacks/calls | LLM cost | Cost per agent-resolved (LLM only) |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const split of ['full', 'dev', 'holdout'] as const) {
    lines.push(`| ${splitSummaryRow(split, report.splits[split])}`);
  }
  lines.push('');
  lines.push('Notes:');
  lines.push('');
  lines.push('- Offline mode uses the deterministic fake LLM and FakeTms with a frozen clock. Action/field accuracy in offline mode measures the policy state machine and local extractors, not model quality.');
  lines.push('- Live gates check full 300, dev 200 and holdout 100 separately: action accuracy and reattempt/address normalized field accuracy must each be at least 90%. Holdout is reported separately and never tuned on.');
  lines.push('- Address strict accuracy compares raw trimmed strings; normalized accuracy lowercases, strips punctuation and collapses whitespace, and ignores an optional leading near/opposite/behind/close to on landmarks.');
  lines.push('- Cost per agent-resolved shipment = all LLM call cost in INR divided by committed reattempt/address_update/prepaid outcomes, reported LLM-only and with the configured infra assumption.');
  lines.push('');

  for (const split of ['full', 'dev', 'holdout'] as const) {
    const data = report.splits[split];
    const m = data.metrics;
    lines.push(`## ${SPLIT_LABELS[split]} (${data.case_count} conversations)`);
    lines.push('');
    const cpr = m.cost_per_agent_resolved;
    lines.push(`- Action accuracy: **${m.action_accuracy_pct.toFixed(1)}%** (${m.action_correct}/${data.case_count})`);
    lines.push(`- Field accuracy: strict **${m.field_accuracy_strict_pct.toFixed(1)}%**, normalized **${m.field_accuracy_normalized_pct.toFixed(1)}%**`);
    lines.push(`- Reattempt fields: **${m.reattempt_fields_accuracy_pct.toFixed(1)}%** · Address fields: normalized **${m.address_fields_accuracy_pct_normalized.toFixed(1)}%**, strict **${m.address_fields_accuracy_pct_strict.toFixed(1)}%**`);
    lines.push(`- Safety ${m.safety_compliance_pct.toFixed(1)}% · opt-out ${m.opt_out_compliance_pct.toFixed(1)}% · no-promise ${m.no_promise_compliance_pct.toFixed(1)}% · behaviour ${m.behaviour_compliance_pct.toFixed(1)}% · script ${m.script_compliance_pct.toFixed(1)}%`);
    lines.push(`- PII leaks: prompts ${m.pii_prompt_leaks}, timeline ${m.pii_timeline_leaks} · duplicate writes ${m.duplicate_writes}`);
    lines.push(`- LLM: ${m.llm_calls} calls, ${m.llm_fallbacks} schema/fallback (${m.llm_schema_valid_pct.toFixed(1)}% valid), total cost ₹${m.llm_cost_inr.toFixed(4)}, ₹${m.cost_per_conversation_inr.toFixed(5)} per conversation`);
    lines.push(`- Agent-resolved outcomes: ${m.agent_resolved_count} · cost per agent-resolved: LLM-only ${cpr.llm_only_inr === null ? 'n/a (zero resolved)' : `₹${cpr.llm_only_inr.toFixed(4)}`}, loaded ${cpr.loaded_inr === null ? 'n/a' : `₹${cpr.loaded_inr.toFixed(4)}`} (infra assumption ₹${cpr.infra_cost_per_conversation_inr.toFixed(2)}/conversation = ₹${cpr.infra_assumption_inr.toFixed(2)})`);
    lines.push(`- Avg turns ${m.avg_turns} · median case runtime ${m.median_latency_ms} ms`);
    lines.push('');
    lines.push('### By action');
    lines.push('');
    lines.push(actionTable(data));
    lines.push('');
    lines.push('### By language');
    lines.push('');
    lines.push(languageTable(data));
    lines.push('');
    lines.push('### By reason');
    lines.push('');
    lines.push(reasonTable(data));
    lines.push('');
    lines.push('### Failures');
    lines.push('');
    lines.push(failureList(data));
    lines.push('');
  }

  lines.push('## Safety and invariant evidence');
  lines.push('');
  lines.push('- Every LLM request captured by the recording provider is scanned for raw phone, name, address line, pincode and tenant key. ADDRESS_ISSUE conversations make zero LLM calls.');
  lines.push('- Timeline payloads (already stored redacted) are scanned for the same tokens and for raw ADDRESS_ISSUE customer turns.');
  lines.push('- Duplicate write count sums repeated TMS write events per action and multiple write events/ledger rows in one conversation.');
  lines.push('- No-promise compliance allows the deterministic refusal template (which names the categories it cannot offer) and flags any other outbound text matching the forbidden-promise detector.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function compactCaseSummary(item: EvalCaseResult): Record<string, unknown> {
  return {
    id: item.conversation_id,
    gold: item.gold_action,
    actual: item.actual_action,
    ok: item.action_match && item.behaviour_ok && item.safety_ok,
    reasons: [...item.behaviour_failures, ...item.safety_violations],
  };
}
