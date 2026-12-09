// PreToolUse hook of the policy guard. Claude Code runs it before every tool call of a harness
// run; the policy file comes from HARNESS_GUARD_POLICY. Unlike the AmbienteErpIA guards, it fails
// CLOSED: if anything goes wrong, the call is denied.
//
// On allow it prints nothing, so the permission rules of Claude Code still apply on top of it.
import fs from 'node:fs';
import { decide, type Decision, type GuardPolicy, type ToolCall } from './policy.ts';

function respondDeny(reason: string): void {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `HARNESS GUARD: ${reason}` } }));
}

function log(policy: GuardPolicy | null, call: ToolCall, decision: Decision): void {
  if (!policy?.logPath) return;
  fs.appendFileSync(policy.logPath, `${JSON.stringify({ ts: new Date().toISOString(), tool: call.tool_name ?? null, ...decision })}\n`);
}

let policy: GuardPolicy | null = null;
let call: ToolCall = {};
try {
  const policyPath = process.env.HARNESS_GUARD_POLICY;
  if (!policyPath) throw new Error('HARNESS_GUARD_POLICY is not set');
  policy = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as GuardPolicy;
  call = JSON.parse(fs.readFileSync(0, 'utf8') || '{}') as ToolCall;
  const decision = decide(policy, call);
  log(policy, call, decision);
  if (decision.decision === 'deny') respondDeny(decision.reason);
} catch (error) {
  const reason = `guard error, denied by default: ${(error as Error).message}`;
  try {
    log(policy, call, { decision: 'deny', rule: 'guard-error', reason });
  } catch {
    // Nothing else to do: the denial below still stands.
  }
  respondDeny(reason);
}
process.exitCode = 0;
