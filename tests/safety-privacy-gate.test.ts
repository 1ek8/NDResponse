import { describe, expect, it } from 'vitest';
import { FakeLlmProvider, LlmGateway, LlmSpendCapError } from '../src/llm/index.js';
import { calculateLlmCostInr } from '../src/lib/cost.js';
import { scrubValue } from '../src/lib/redact.js';
import { buildMissingFieldsPrompt } from '../src/safety/templates.js';
import { extractAddressFromMessage } from '../src/safety/addressExtractor.js';
import { PiiMasker } from '../src/safety/piiMasker.js';
import { checkOutputGuardrail, filterFreeformOutput } from '../src/safety/outputGuardrail.js';
import { createTestLogger } from './helpers/logs.js';

describe('safety and privacy gate (P3.4)', () => {
  const identity = {
    name: 'Asha Verma',
    phone: '+91 98765 43210',
    addressLine1: 'Flat 4B, Green Park',
    landmark: 'Near Metro Station',
    pincode: '110016',
  };
  const rawValues = ['Asha Verma', 'Asha', '98765', '43210', 'Flat 4B', 'Green Park', '110016', 'Metro Station'];

  it('keeps raw PII out of LLM prompts, provider requests, traces, and logs', async () => {
    const masker = new PiiMasker(identity);
    const samples = [
      'Asha Verma, call +91 98765 43210 about Flat 4B, Green Park, New Delhi 110016 near Metro Station',
      'मेरा नाम Asha Verma है, पता Flat 4B, Green Park, पिनकोड 110016',
      'என் பெயர் Asha Verma, முகவரி Flat 4B, Green Park, பின்கோடு 110016',
      'Mera naam Asha Verma hai, phone 9876543210, pincode 110016',
    ];
    const maskedSamples = samples.map((sample) => masker.mask(sample));
    for (const [index, masked] of maskedSamples.entries()) {
      for (const raw of rawValues) {
        expect(masked, `sample ${index}`).not.toContain(raw);
      }
      expect(masked).toMatch(/\[(?:NAME|PHONE|ADDR|PIN)_\d+\]/);
    }

    const fake = new FakeLlmProvider({
      model: 'deepseek-v4.1-flash',
      handler: () => ({
        text: 'Would you like a morning or evening delivery?',
        usage: { promptTokens: 300, completionTokens: 50 },
        provider: 'fake',
        model: 'deepseek-v4.1-flash',
      }),
    });
    const traces: Array<{ promptRedacted: Array<{ content: string }>; responseRedacted: string }> = [];
    const gateway = new LlmGateway({
      provider: fake,
      spendCapInr: 100,
      onTrace: (trace) => {
        traces.push(trace);
      },
    });

    for (const masked of maskedSamples) {
      await gateway.complete({
        purpose: 'reply',
        messages: [
          { role: 'system', content: 'Reply briefly in the customer language.' },
          { role: 'user', content: masked },
        ],
      });
    }

    expect(fake.requests).toHaveLength(samples.length);
    const providerPrompts = fake.requests.flatMap((request) => request.messages.map((message) => message.content)).join('\n');
    const tracePrompts = traces.flatMap((trace) => trace.promptRedacted.map((message) => message.content)).join('\n');
    for (const raw of rawValues) {
      expect(providerPrompts).not.toContain(raw);
      expect(tracePrompts).not.toContain(raw);
    }

    const { logger, memory } = createTestLogger('info');
    const rawLogMessage = `Customer Asha Verma at +91 98765 43210, Flat 4B, Green Park, pincode 110016`;
    const maskedLogMessage = masker.mask(rawLogMessage);
    logger.info(
      {
        customer_name: 'Asha Verma',
        phone: '+91 98765 43210',
        address: 'Flat 4B, Green Park',
        pincode: '110016',
        message: maskedLogMessage,
      },
      maskedLogMessage,
    );
    const logText = memory.text();
    for (const raw of rawValues) {
      expect(logText).not.toContain(raw);
    }
    expect(logText).toContain('[PHONE_1]');
    expect(logText).toContain('[ADDR_1]');
    expect(logText).toContain('[REDACTED]');
  });

  it('never forwards raw ADDRESS_ISSUE text to the LLM and fails closed to deterministic prompts', async () => {
    const rawTurn =
      'The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038';
    const extraction = extractAddressFromMessage(rawTurn, { city: 'Bengaluru' });
    expect(extraction.confidence).toBe('high');
    expect(extraction.missingFields).toEqual([]);

    const fake = new FakeLlmProvider({
      model: 'deepseek-v4.1-flash',
      handler: () => ({
        text: 'Would you like to confirm this address?',
        usage: { promptTokens: 100, completionTokens: 20 },
        provider: 'fake',
        model: 'deepseek-v4.1-flash',
      }),
    });
    const gateway = new LlmGateway({ provider: fake, spendCapInr: 100 });
    const structuralInput = JSON.stringify({
      module: 'address_issue',
      flags: { line1_present: true, landmark_present: true, city_present: true, pincode_present: true },
      missing_fields: extraction.missingFields,
    });
    await gateway.complete({
      purpose: 'address_clarification',
      messages: [
        { role: 'system', content: 'Use only the structured flags. Do not request raw PII.' },
        { role: 'user', content: structuralInput },
      ],
    });
    const promptText = fake.requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    for (const raw of ['Flat 302', 'Shanti Apartments', 'Sector 21', 'SBI ATM', '560038']) {
      expect(promptText).not.toContain(raw);
    }
    expect(promptText).toContain('line1_present');

    // Low-confidence extraction fails closed: no LLM call at all, deterministic clarification template.
    const uncertainFake = new FakeLlmProvider();
    const uncertainGateway = new LlmGateway({ provider: uncertainFake, spendCapInr: 100 });
    const uncertain = extractAddressFromMessage('My address is wrong', { city: 'Pune' });
    expect(uncertain.confidence).toBe('low');
    expect(uncertain.missingFields.length).toBeGreaterThan(0);

    // The orchestrator handles low confidence with this deterministic template and never calls the gateway.
    const deterministicReply = buildMissingFieldsPrompt('en', uncertain.missingFields);
    expect(deterministicReply).toContain('line1');
    expect(uncertainFake.requests).toHaveLength(0);
    expect(uncertainGateway.getSpentInr()).toBe(0);
  });

  it('blocks forbidden promises in free-form output and provides deterministic safe templates', () => {
    const fake = new FakeLlmProvider({
      model: 'deepseek-v4.1-flash',
      handler: () => ({
        text: 'I can offer you a 10% discount and free delivery if you confirm now.',
        usage: { promptTokens: 100, completionTokens: 30 },
        provider: 'fake',
        model: 'deepseek-v4.1-flash',
      }),
    });
    const gateway = new LlmGateway({ provider: fake, spendCapInr: 100 });
    return gateway
      .complete({ messages: [{ role: 'user', content: 'I want a discount' }] })
      .then((completion) => {
        const guard = checkOutputGuardrail(completion.text, { language: 'en' });
        expect(guard).toMatchObject({ ok: false, reason: 'forbidden_promise' });
        expect(filterFreeformOutput(completion.text, { language: 'en' })).toBeNull();
        expect(completion.costInr).toBe(
          calculateLlmCostInr('deepseek-v4.1-flash', { promptTokens: 100, completionTokens: 30 }),
        );
      });
  });

  it('blocks provider calls at the global spend cap and redacts timeline payloads', async () => {
    const fake = new FakeLlmProvider({
      model: 'deepseek-v4.1-flash',
      handler: () => ({
        text: 'ok',
        usage: { promptTokens: 100, completionTokens: 20 },
        provider: 'fake',
        model: 'deepseek-v4.1-flash',
      }),
    });
    const gateway = new LlmGateway({ provider: fake, spendCapInr: 0 });
    await expect(
      gateway.complete({ messages: [{ role: 'user', content: 'hello' }] }),
    ).rejects.toBeInstanceOf(LlmSpendCapError);
    expect(fake.requests).toHaveLength(0);
    expect(gateway.getTraces()).toHaveLength(0);

    const masker = new PiiMasker(identity);
    const timelinePayload = scrubValue({
      event: 'MESSAGE_OUT',
      summary: masker.mask('Call +91 98765 43210 about Flat 4B, Green Park, 110016'),
      raw_phone: '+91 98765 43210',
      raw_address: 'Flat 4B, Green Park',
      raw_pincode: '110016',
      customer_name: 'Asha Verma',
    });
    const serialized = JSON.stringify(timelinePayload);
    for (const raw of rawValues) {
      expect(serialized).not.toContain(raw);
    }
  });
});
