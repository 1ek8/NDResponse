import 'dotenv/config';
import { istDateString, addDaysToDateString, weekdayOfDateString } from '../src/agent/validators.js';
import { TmsClient, withTmsRetry } from '../src/tms/index.js';


interface HookEnvelope {
  conversation_id?: string;
  messages?: Array<{ text: string }>;
  error?: string;
}

function logStep(status: 'PASS' | 'FAIL' | 'INFO', message: string): void {
  console.log(`${status} ${message}`);
}

function safeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 240);
  return String(error).slice(0, 240);
}

async function postJson(baseUrl: string, path: string, body: unknown): Promise<{ status: number; json: HookEnvelope }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: HookEnvelope = {};
  try {
    json = JSON.parse(text) as HookEnvelope;
  } catch {
    json = { error: text.slice(0, 120) };
  }
  return { status: response.status, json };
}

function pickReattemptDate(): string {
  const today = istDateString(new Date());
  for (const offset of [1, 2, 3, 0]) {
    const candidate = addDaysToDateString(today, offset);
    if (weekdayOfDateString(candidate) !== 0) return candidate;
  }
  throw new Error('Could not find a non-Sunday date within the allowed window');
}

async function main(): Promise<void> {
  const baseUrl = (process.argv[2] ?? process.env.SMOKE_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  const tmsBaseUrl = process.env.TMS_BASE_URL ?? 'https://d2fx6o52qv8n2b.cloudfront.net';
  let tmsKey = process.env.SMOKE_TMS_KEY ?? process.env.TMS_PROBE_KEY;
  let failures = 0;

  logStep('INFO', `Smoke target: ${baseUrl}`);
  if (tmsKey === undefined || tmsKey.trim().length === 0) {
    const tenantClient = new TmsClient({ baseUrl: tmsBaseUrl, apiKey: 'unauthenticated-for-create-tenant' });
    const tenant = await withTmsRetry(() => tenantClient.createTenant({ name: `ndresponse-smoke-${Date.now()}` }), {
      maxAttempts: 4,
      baseDelayMs: 500,
      maxDelayMs: 4000,
      jitter: () => 0.5,
    });
    tmsKey = tenant.api_key;
    logStep('INFO', 'Created a fresh TMS sandbox tenant for this smoke run');
  } else {
    logStep('INFO', 'Using the TMS key from the local environment');
  }
  const client = new TmsClient({ baseUrl: tmsBaseUrl, apiKey: tmsKey });

  const ndr = await withTmsRetry(
    () => client.createSandboxNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', language: 'en', customer_name: 'Smoke Test' }),
    { maxAttempts: 4, baseDelayMs: 500, maxDelayMs: 4000, jitter: () => 0.5 },
  );
  logStep('INFO', `Created sandbox NDR ${ndr.ndr_id.slice(0, 12)}… for AWB ${ndr.awb.slice(0, 10)}…`);

  const hook1 = await postJson(baseUrl, '/api/eval/conversations', { awb: ndr.awb, tms_api_key: tmsKey });
  if (hook1.status !== 200 || typeof hook1.json.conversation_id !== 'string' || !Array.isArray(hook1.json.messages)) {
    logStep('FAIL', `Hook 1 returned ${hook1.status}${hook1.json.error ? `: ${hook1.json.error}` : ''}`);
    process.exit(1);
  }
  const conversationId = hook1.json.conversation_id;
  logStep('PASS', `Hook 1 started conversation ${conversationId.slice(0, 8)}… with ${hook1.json.messages.length} opening message(s)`);

  const duplicate = await postJson(baseUrl, '/api/eval/conversations', { awb: ndr.awb, tms_api_key: tmsKey });
  if (duplicate.status !== 200 || duplicate.json.conversation_id !== conversationId) {
    logStep('FAIL', 'Duplicate Hook 1 did not return the existing conversation');
    failures += 1;
  } else {
    logStep('PASS', 'Duplicate Hook 1 returned the existing conversation id');
  }

  const date = pickReattemptDate();
  const collect = await postJson(baseUrl, `/api/eval/conversations/${conversationId}/messages`, {
    text: `Please deliver on ${date} in the morning`,
  });
  if (collect.status !== 200 || !Array.isArray(collect.json.messages) || collect.json.messages.length !== 1) {
    logStep('FAIL', `Hook 2 collect returned ${collect.status}`);
    process.exit(1);
  }
  const collectText = collect.json.messages[0]?.text ?? '';
  if (!collectText.includes(date)) {
    logStep('FAIL', `Confirmation summary did not include the explicit date ${date}: ${collectText.slice(0, 120)}`);
    failures += 1;
  } else {
    logStep('PASS', 'Hook 2 returned a confirmation summary with the explicit date');
  }

  const confirm = await postJson(baseUrl, `/api/eval/conversations/${conversationId}/messages`, { text: 'Yes, correct' });
  if (confirm.status !== 200 || !Array.isArray(confirm.json.messages) || confirm.json.messages.length !== 1) {
    logStep('FAIL', `Hook 2 confirm returned ${confirm.status}`);
    failures += 1;
  } else if (confirm.json.messages[0]?.text === collectText) {
    logStep('FAIL', 'Agent did not confirm the outcome after explicit yes');
    failures += 1;
  } else {
    logStep('PASS', 'Hook 2 confirm returned one closing message synchronously');
  }

  const shipment = await withTmsRetry(() => client.getShipment(ndr.awb), {
    maxAttempts: 4,
    baseDelayMs: 500,
    maxDelayMs: 4000,
    jitter: () => 0.5,
  });
  if (shipment.next_attempt?.date === date && shipment.next_attempt.slot === 'morning') {
    logStep('PASS', `TMS shipment already shows reattempt ${date} morning`);
  } else {
    logStep('FAIL', `TMS shipment next_attempt is ${JSON.stringify(shipment.next_attempt)}; expected ${date} morning`);
    failures += 1;
  }
  const reattemptEvents = shipment.timeline.filter((event) => event.event === 'REATTEMPT_SCHEDULED');
  if (reattemptEvents.length === 1) {
    logStep('PASS', 'TMS timeline contains exactly one REATTEMPT_SCHEDULED event');
  } else {
    logStep('FAIL', `Expected exactly one REATTEMPT_SCHEDULED timeline event, found ${reattemptEvents.length}`);
    failures += 1;
  }

  const after = await postJson(baseUrl, `/api/eval/conversations/${conversationId}/messages`, { text: 'Actually change it please' });
  if (after.status === 200 && Array.isArray(after.json.messages)) {
    logStep('PASS', 'Post-commit change request returned a safe handoff reply without a second write');
    const shipmentAgain = await withTmsRetry(() => client.getShipment(ndr.awb), {
      maxAttempts: 4,
      baseDelayMs: 500,
      maxDelayMs: 4000,
      jitter: () => 0.5,
    });
    const count = shipmentAgain.timeline.filter((event) => event.event === 'REATTEMPT_SCHEDULED').length;
    if (count !== 1) {
      logStep('FAIL', `Post-commit change created another write (${count} events)`);
      failures += 1;
    }
  } else {
    logStep('FAIL', `Post-commit turn returned ${after.status}`);
    failures += 1;
  }

  if (failures > 0) {
    logStep('FAIL', `Smoke finished with ${failures} failure(s)`);
    process.exit(1);
  }
  logStep('PASS', 'Hooks smoke passed against the live TMS sandbox');
}

main().catch((error) => {
  logStep('FAIL', `Smoke failed: ${safeError(error)}`);
  process.exit(1);
});
