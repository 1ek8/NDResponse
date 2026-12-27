const IST_TIME_ZONE = 'Asia/Kolkata';

export function formatDateTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const formatted = new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: IST_TIME_ZONE,
  }).format(date);
  return `${formatted} IST`;
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: IST_TIME_ZONE,
  }).format(date);
}

export function formatDayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: IST_TIME_ZONE,
  }).format(date);
}

export function formatRelative(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diffSeconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (diffSeconds < 45) return 'just now';
  if (diffSeconds < 3600) return `${Math.max(1, Math.round(diffSeconds / 60))}m ago`;
  if (diffSeconds < 86_400) return `${Math.round(diffSeconds / 3600)}h ago`;
  if (diffSeconds < 7 * 86_400) return `${Math.round(diffSeconds / 86_400)}d ago`;
  return formatDateTime(iso);
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const remainder = total % 60;
    return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

export function formatInr(value: number | null | undefined, options: { compactSmall?: boolean } = {}): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const maximumFractionDigits = options.compactSmall === true && value < 1 ? 4 : 2;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: value > 0 && value < 1 && options.compactSmall === true ? 2 : undefined,
    maximumFractionDigits,
  }).format(value);
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-IN').format(value);
}

export function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

const WORD_LABELS: Record<string, string> = {
  awb: 'AWB',
  cod: 'COD',
  rto: 'RTO',
  tms: 'TMS',
  llm: 'LLM',
  id: 'ID',
  csrf: 'CSRF',
};

export function humanize(value: string): string {
  const words = value.replace(/_/g, ' ').trim().split(/\s+/);
  const mapped = words.map((word) => WORD_LABELS[word.toLowerCase()] ?? word.toLowerCase());
  const joined = mapped.join(' ');
  return joined.length > 0 ? joined.charAt(0).toUpperCase() + joined.slice(1) : joined;
}

export function languageLabel(language: string): string {
  switch (language) {
    case 'en':
      return 'English';
    case 'hinglish':
      return 'Hinglish';
    case 'hi':
      return 'हिंदी';
    case 'ta':
      return 'தமிழ்';
    default:
      return language;
  }
}

export function reasonLabel(reason: string): string {
  switch (reason) {
    case 'CUSTOMER_NOT_REACHABLE':
      return 'Not reachable';
    case 'COD_NOT_READY':
      return 'Cash not ready';
    case 'CUSTOMER_REFUSED':
      return 'Refused delivery';
    case 'FUTURE_DELIVERY_REQUESTED':
      return 'Future delivery';
    case 'ADDRESS_ISSUE':
      return 'Address issue';
    default:
      return humanize(reason);
  }
}

export function statusLabel(status: string): string {
  switch (status) {
    case 'open':
      return 'Open';
    case 'awaiting_customer':
      return 'Awaiting reply';
    case 'awaiting_confirm':
      return 'Awaiting confirmation';
    case 'committed':
      return 'Committed';
    case 'closed':
      return 'Closed';
    case 'handoff':
      return 'Needs desk';
    case 'write_failed':
      return 'Write failed';
    case 'opted_out':
      return 'Opted out';
    case 'rto_closed':
      return 'RTO confirmed';
    case 'closed_polite':
      return 'Closed politely';
    default:
      return humanize(status);
  }
}

export type Tone = 'neutral' | 'good' | 'warn' | 'danger' | 'accent';

export function statusTone(status: string): Tone {
  switch (status) {
    case 'closed':
    case 'rto_closed':
      return 'good';
    case 'awaiting_confirm':
      return 'accent';
    case 'handoff':
    case 'write_failed':
    case 'closed_polite':
      return 'warn';
    case 'opted_out':
      return 'neutral';
    default:
      return 'neutral';
  }
}

export function outcomeLabel(action: string | null): string {
  switch (action) {
    case null:
    case '':
      return 'No outcome yet';
    case 'reattempt':
      return 'Reattempt booked';
    case 'address_update':
      return 'Address updated';
    case 'prepaid':
      return 'Prepaid link sent';
    case 'rto':
      return 'Return to origin';
    case 'opt_out':
      return 'Opted out';
    case 'close_politely':
      return 'Closed politely';
    case 'redirect':
      return 'Steered back to delivery';
    case 'no_promise':
      return 'No-promise reply';
    case 'no_reply':
      return 'No reply';
    case 'write_failed':
      return 'Write failed';
    default:
      return humanize(action);
  }
}

export function slotLabel(slot: unknown): string {
  switch (slot) {
    case 'morning':
      return 'Morning';
    case 'afternoon':
      return 'Afternoon';
    case 'evening':
      return 'Evening';
    default:
      return typeof slot === 'string' ? humanize(slot) : 'Slot';
  }
}

export function formatOutcomePayload(action: string | null, payload: Record<string, unknown> | null): string[] {
  if (action === null || payload === null) return [];
  switch (action) {
    case 'reattempt': {
      const lines: string[] = [];
      if (typeof payload.date === 'string') lines.push(`Date: ${payload.date}`);
      if (payload.slot !== undefined) lines.push(`Slot: ${slotLabel(payload.slot)}`);
      if (typeof payload.note === 'string') lines.push(`Note: ${payload.note}`);
      return lines;
    }
    case 'address_update': {
      const lines: string[] = [];
      if (typeof payload.line1 === 'string') lines.push(payload.line1);
      if (typeof payload.landmark === 'string') lines.push(`Landmark: ${payload.landmark}`);
      const cityPin = [payload.city, payload.pincode].filter((value): value is string => typeof value === 'string').join(' ');
      if (cityPin.length > 0) lines.push(cityPin);
      return lines;
    }
    case 'prepaid':
      return ['Payment mode: prepaid'];
    case 'rto':
      return typeof payload.reason === 'string' ? [payload.reason] : [];
    default:
      return [];
  }
}

export function shortId(value: string, length = 8): string {
  return value.length > length ? value.slice(0, length) : value;
}
