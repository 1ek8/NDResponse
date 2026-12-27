import type { ReactNode, SelectHTMLAttributes, SVGProps } from 'react';
import { SPRING } from './lib/spring';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function DuoIcon({
  size = 18,
  children,
  className,
  ...props
}: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...props}
    >
      <g strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" opacity="0.22">
        {children}
      </g>
      <g strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </g>
    </svg>
  );
}

export function SendIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M15.4 2.6 2.4 8.1l4.3 2 2 4.9 6.7-12.4Z" />
      <path d="M6.7 10.1 15.4 2.6" />
    </DuoIcon>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M14.5 9H3.8" />
      <path d="M8.2 4.4 3.6 9l4.6 4.6" />
    </DuoIcon>
  );
}

export function ArrowUpRightIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M5.5 12.5 12.5 5.5" />
      <path d="M6.8 5.5h5.7v5.7" />
    </DuoIcon>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M14.6 9a5.6 5.6 0 1 1-1.6-3.9" />
      <path d="M14.8 3.2v4.1h-4.1" />
    </DuoIcon>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <rect x="4.2" y="8.2" width="9.6" height="7" rx="2" />
      <path d="M6.3 8.2V6.1a2.7 2.7 0 0 1 5.4 0v2.1" />
    </DuoIcon>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M9 2.2 14.4 4.5v4.3c0 3.2-2.2 5.7-5.4 7-3.2-1.3-5.4-3.8-5.4-7V4.5L9 2.2Z" />
      <path d="m6.6 8.9 1.7 1.7 3.2-3.4" />
    </DuoIcon>
  );
}

export function AlertIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <circle cx="9" cy="9" r="6.5" />
      <path d="M9 5.6v4" />
      <path d="M9 12.2h.01" />
    </DuoIcon>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M10.8 4.6 6.4 9l4.4 4.4" />
    </DuoIcon>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M7.2 4.6 11.6 9l-4.4 4.4" />
    </DuoIcon>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="M4.6 7.2 9 11.6l4.4-4.4" />
    </DuoIcon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <DuoIcon {...props}>
      <path d="m4.4 9.3 3 3 6.2-6.6" />
    </DuoIcon>
  );
}

const TONE_DOT: Record<Tone, string> = {
  neutral: 'bg-ink4',
  good: 'bg-hue-green',
  warn: 'bg-hue-orange',
  danger: 'bg-hue-red',
  accent: 'bg-accent',
};

export type Tone = 'neutral' | 'good' | 'warn' | 'danger' | 'accent';

export function StatusMark({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-ink2">
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE_DOT[tone]}`} aria-hidden="true" />
      {children}
    </span>
  );
}

const PILL_TONE: Record<Tone, string> = {
  neutral: 'bg-well text-ink2',
  good: 'bg-good-soft text-ink',
  warn: 'bg-warn-soft text-ink',
  danger: 'bg-danger-soft text-ink',
  accent: 'bg-accent-soft text-ink',
};

export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] font-medium leading-5 ${PILL_TONE[tone]}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${TONE_DOT[tone]}`} aria-hidden="true" />
      {children}
    </span>
  );
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={`inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-hairline-strong border-t-ink2 motion-reduce:animate-none ${className}`}
    />
  );
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="card-flat enter-soft flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-[13px] text-ink2"
    >
      <span className="flex items-start gap-2">
        <AlertIcon className="mt-px shrink-0 text-hue-red" size={16} />
        <span>{message}</span>
      </span>
      {onRetry !== undefined && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-[6px] text-[13px] font-medium text-ink underline decoration-hairline-strong underline-offset-4 hover:decoration-ink"
        >
          Try again
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
      <p className="text-[14px] font-medium text-ink">{title}</p>
      <p className="mt-1.5 max-w-sm text-[13px] leading-[1.5] text-ink3">{description}</p>
      {action !== undefined && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2" aria-hidden="true">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="h-12 animate-pulse rounded-[10px] bg-well motion-reduce:animate-none" />
      ))}
    </div>
  );
}

export function SegmentedControl({
  name,
  value,
  options,
  onChange,
  ariaLabel,
}: {
  name: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  const index = Math.max(0, options.findIndex((option) => option.value === value));
  const count = Math.max(1, options.length);
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="well relative grid rounded-[12px] p-1"
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      <span
        aria-hidden="true"
        className="ink-knob pointer-events-none absolute inset-y-1 left-1 rounded-[9px]"
        style={{
          width: `calc((100% - 8px) / ${count})`,
          transform: `translateX(${index * 100}%)`,
          transitionProperty: 'transform',
          transitionDuration: '480ms',
          transitionTimingFunction: SPRING,
        }}
      />
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <label
            key={option.value}
            className="seg-label relative z-10 flex h-8 cursor-pointer items-center justify-center rounded-[9px] px-2 text-[13px] transition-colors duration-150"
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={checked}
              onChange={() => onChange(option.value)}
              className="sr-only"
            />
            <span className={checked ? 'text-on-graphite' : 'text-ink3 hover:text-ink2'}>{option.label}</span>
          </label>
        );
      })}
    </div>
  );
}

export function SelectInput({
  className = '',
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={`relative block ${className}`}>
      <select {...props} className="field w-full">
        {children}
      </select>
      <ChevronDownIcon
        size={14}
        className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-ink3"
      />
    </span>
  );
}

export const buttonGraphite =
  'btn-graphite inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[10px] px-3.5 text-[13px] font-medium';
export const buttonQuiet =
  'inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[10px] px-2.5 text-[13px] font-medium text-ink2 transition-colors hover:bg-well hover:text-ink disabled:cursor-not-allowed disabled:opacity-40';
export const cardClass = 'card';
