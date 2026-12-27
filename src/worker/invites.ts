import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { SupportedLanguage } from '../config/brands.js';

export interface InviteRequest {
  channel: string;
  conversationId: string;
  publicToken: string;
  brand: string;
  language: SupportedLanguage;
  appBaseUrl: string;
}

export interface InviteSendResult {
  channel: string;
  messageId: string;
  /** Chat link that the channel would deliver to the customer (never logged with PII). */
  link: string;
}

export interface InviteAdapter {
  readonly channel: string;
  send(request: InviteRequest): Promise<InviteSendResult>;
}

/**
 * Mock outreach adapter for the pilot. It records that an invite was "sent" with a
 * synthetic message id and the chat link, without calling any external WhatsApp/SMS provider.
 */
export class MockInviteAdapter implements InviteAdapter {
  readonly channel = 'mock';

  constructor(private readonly logger?: Logger) {}

  async send(request: InviteRequest): Promise<InviteSendResult> {
    const messageId = `mock-invite-${randomUUID()}`;
    const link = `${request.appBaseUrl.replace(/\/+$/, '')}/c/${request.publicToken}`;
    this.logger?.info(
      {
        conversation_id: request.conversationId,
        brand: request.brand,
        language: request.language,
        channel: this.channel,
        mock_message_id: messageId,
      },
      'mock invite sent',
    );
    return { channel: this.channel, messageId, link };
  }
}

export class InviteChannelError extends Error {
  constructor(channel: string) {
    super(`Unsupported INVITE_CHANNEL "${channel}"; available channels: mock`);
    this.name = 'InviteChannelError';
  }
}

export function createInviteAdapter(channel: string, logger?: Logger): InviteAdapter {
  if (channel === 'mock') return new MockInviteAdapter(logger);
  throw new InviteChannelError(channel);
}
