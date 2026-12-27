import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  fetchBrands,
  updateBrandConfig,
  type BrandConfig,
  type BrandsResponse,
} from '../api';
import { formatDateTime, humanize } from '../format';
import {
  ErrorNote,
  ShieldIcon,
  Spinner,
  StatusBadge,
  buttonPrimary,
  cardClass,
  inputClass,
} from '../ui';

interface BrandsPageProps {
  csrf: string;
}

const TONE_LABELS: Record<string, string> = {
  friendly: 'Friendly',
  formal: 'Formal',
  playful: 'Playful',
  concise: 'Concise',
};

const GREETING_LABELS: Record<string, string> = {
  standard: 'Standard',
  warm: 'Warm',
  brief: 'Brief',
};

const ACTION_OPTIONS = [
  { value: 'reattempt', label: 'Offer a reattempt', help: 'Pick a new day and slot within three days.' },
  { value: 'address_update', label: 'Allow address updates', help: 'Fix house number, landmark, city or pincode after a serviceability check.' },
  { value: 'prepaid', label: 'Offer a prepaid link', help: 'Send a payment link for cash-on-delivery orders.' },
] as const;

const LANGUAGE_OPTIONS = [
  { value: 'en', label: 'English' },
  { value: 'hinglish', label: 'Hinglish' },
  { value: 'hi', label: 'हिंदी' },
  { value: 'ta', label: 'தமிழ்' },
] as const;

const SAFETY_LABELS: Record<string, string> = {
  stopOptOut: 'STOP and opt-out are always honored',
  noPromiseRules: 'No discount, refund or free-delivery promises',
  abuseClosure: 'Abuse closes with one polite reply',
  oneReminderPolicy: 'One reminder, then handoff',
  rtoOnInsistentRefusal: 'RTO on repeated refusal',
  confirmationGating: 'Explicit confirmation before any write',
  guardrailTemplatePrecedence: 'Guardrail templates always win',
};

interface Draft {
  tone: string;
  greeting_style: string;
  allowed_actions: string[];
  languages: string[];
}

function draftFromBrand(brand: BrandConfig): Draft {
  return {
    tone: brand.tone,
    greeting_style: brand.greeting_style,
    allowed_actions: [...brand.allowed_actions],
    languages: [...brand.languages],
  };
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

function isDirty(draft: Draft, brand: BrandConfig): boolean {
  return (
    draft.tone !== brand.tone ||
    draft.greeting_style !== brand.greeting_style ||
    !sameSet(draft.allowed_actions, brand.allowed_actions) ||
    !sameSet(draft.languages, brand.languages)
  );
}

export function BrandsPage({ csrf }: BrandsPageProps) {
  const [data, setData] = useState<BrandsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedBrand, setSelectedBrand] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetchBrands();
      setData(response);
      setError(null);
      const first = response.brands[0];
      if (first !== undefined) {
        setSelectedBrand((current) => {
          const resolved = response.brands.find((brand) => brand.brand === current) ?? first;
          setDraft(draftFromBrand(resolved));
          return resolved.brand;
        });
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load brand rules.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const currentBrand = data?.brands.find((brand) => brand.brand === selectedBrand) ?? null;

  function selectBrand(name: string) {
    const brand = data?.brands.find((item) => item.brand === name);
    if (brand === undefined) return;
    setSelectedBrand(brand.brand);
    setDraft(draftFromBrand(brand));
    setSaveError(null);
    setSavedMessage(null);
  }

  function toggleAction(action: string, checked: boolean) {
    setDraft((current) => {
      if (current === null) return current;
      const selected = new Set(current.allowed_actions);
      if (checked) selected.add(action);
      else selected.delete(action);
      return {
        ...current,
        allowed_actions: ACTION_OPTIONS.map((option) => option.value).filter((value) => selected.has(value)),
      };
    });
  }

  function toggleLanguage(language: string, checked: boolean) {
    setDraft((current) => {
      if (current === null) return current;
      const selected = new Set(current.languages);
      if (checked) selected.add(language);
      else selected.delete(language);
      return {
        ...current,
        languages: LANGUAGE_OPTIONS.map((option) => option.value).filter((value) => selected.has(value)),
      };
    });
  }

  async function handleSave() {
    if (currentBrand === null || draft === null || saving) return;
    if (!isDirty(draft, currentBrand) || draft.languages.length === 0) return;
    setSaving(true);
    setSaveError(null);
    setSavedMessage(null);
    try {
      const updated = await updateBrandConfig(currentBrand.brand, csrf, {
        tone: draft.tone,
        greeting_style: draft.greeting_style,
        allowed_actions: draft.allowed_actions,
        languages: draft.languages,
      });
      setData((current) =>
        current === null
          ? current
          : { ...current, brands: current.brands.map((brand) => (brand.brand === updated.brand ? updated : brand)) },
      );
      setDraft(draftFromBrand(updated));
      setSavedMessage(`Saved as version ${updated.version}. New conversations for ${updated.brand} will use these rules.`);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : 'Could not save brand rules.');
    } finally {
      setSaving(false);
    }
  }

  if (loading && data === null) {
    return (
      <div className="flex items-center gap-3 py-10 text-sm text-ink-muted">
        <Spinner />
        Loading brand rules
      </div>
    );
  }

  if (data === null) {
    return <ErrorNote message={error ?? 'Could not load brand rules.'} onRetry={() => void load()} />;
  }

  const dirty = currentBrand !== null && draft !== null && isDirty(draft, currentBrand);
  const noLanguages = draft !== null && draft.languages.length === 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">Brand rules</h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-6 text-ink-muted">
          Tune tone, languages and recovery options for each brand. Changes apply to new conversations only; existing conversations keep the rules they started with.
        </p>
      </div>

      <section className={`${cardClass} p-5`}>
        <div className="flex flex-wrap items-start gap-3.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent" aria-hidden="true">
            <ShieldIcon size={19} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-ink">Safety floor stays on</h2>
            <p className="mt-1 text-sm leading-6 text-ink-muted">
              These rules are enforced in code and cannot be changed by brand config.
            </p>
            <ul className="mt-3 grid gap-x-6 gap-y-1.5 text-sm text-ink sm:grid-cols-2">
              {Object.entries(data.safety_floor).map(([key, enabled]) => (
                <li key={key} className="flex items-start gap-2.5">
                  <span
                    aria-hidden="true"
                    className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${enabled ? 'bg-good' : 'bg-danger'}`}
                  />
                  <span>{SAFETY_LABELS[key] ?? humanize(key)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-ink-muted">
              Return to origin and opt-out are policy actions, not configurable brand options.
            </p>
          </div>
        </div>
      </section>

      <div className="grid items-start gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
        <section className={`${cardClass} overflow-hidden`} aria-label="Brands">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Brands</h2>
            <span className="text-xs text-ink-muted">{data.brands.length}</span>
          </div>
          <ul className="divide-y divide-line">
            {data.brands.map((brand) => {
              const active = brand.brand === selectedBrand;
              return (
                <li key={brand.brand}>
                  <button
                    type="button"
                    onClick={() => selectBrand(brand.brand)}
                    aria-current={active ? 'true' : undefined}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors ${
                      active ? 'bg-accent-soft/70' : 'hover:bg-surface-muted/70'
                    }`}
                  >
                    <span className="min-w-0">
                      <span className={`block truncate text-sm font-medium ${active ? 'text-ink' : 'text-ink-muted'}`}>
                        {brand.brand}
                      </span>
                      <span className="mt-0.5 block text-xs text-ink-muted">
                        {TONE_LABELS[brand.tone] ?? brand.tone} · v{brand.version}
                      </span>
                    </span>
                    {active && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        {currentBrand !== null && draft !== null && (
          <section className={cardClass}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-ink">{currentBrand.brand}</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  Updated {formatDateTime(currentBrand.updated_at)}
                </p>
              </div>
              <StatusBadge tone="neutral">Version {currentBrand.version}</StatusBadge>
            </div>

            <div className="space-y-6 p-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1.5 block text-sm font-medium text-ink">Tone</span>
                  <select
                    value={draft.tone}
                    onChange={(event) => setDraft({ ...draft, tone: event.target.value })}
                    className={inputClass}
                  >
                    {data.tones.map((tone) => (
                      <option key={tone} value={tone}>{TONE_LABELS[tone] ?? humanize(tone)}</option>
                    ))}
                  </select>
                  <span className="mt-1.5 block text-xs text-ink-muted">
                    Styling applies to non-critical wording only.
                  </span>
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-sm font-medium text-ink">Greeting style</span>
                  <select
                    value={draft.greeting_style}
                    onChange={(event) => setDraft({ ...draft, greeting_style: event.target.value })}
                    className={inputClass}
                  >
                    {data.greeting_styles.map((style) => (
                      <option key={style} value={style}>{GREETING_LABELS[style] ?? humanize(style)}</option>
                    ))}
                  </select>
                </label>
              </div>

              <fieldset>
                <legend className="text-sm font-medium text-ink">Recovery options</legend>
                <p className="mt-1 text-xs leading-5 text-ink-muted">
                  Unticked options are never offered or executed for new conversations in this brand.
                </p>
                <div className="mt-3 space-y-2.5">
                  {ACTION_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className="flex cursor-pointer items-start gap-3 rounded-lg border border-line px-3.5 py-3 transition-colors hover:bg-surface-muted/50"
                    >
                      <input
                        type="checkbox"
                        checked={draft.allowed_actions.includes(option.value)}
                        onChange={(event) => toggleAction(option.value, event.target.checked)}
                        className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                      />
                      <span>
                        <span className="block text-sm font-medium text-ink">{option.label}</span>
                        <span className="mt-0.5 block text-xs leading-5 text-ink-muted">{option.help}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset>
                <legend className="text-sm font-medium text-ink">Languages</legend>
                <p className="mt-1 text-xs leading-5 text-ink-muted">
                  Replies stay inside the ticked languages. Choose at least one.
                </p>
                <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {LANGUAGE_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-line px-3 py-2.5 text-sm transition-colors hover:bg-surface-muted/50"
                    >
                      <input
                        type="checkbox"
                        checked={draft.languages.includes(option.value)}
                        onChange={(event) => toggleLanguage(option.value, event.target.checked)}
                        className="h-4 w-4 accent-[var(--accent)]"
                      />
                      <span className="text-ink">{option.label}</span>
                    </label>
                  ))}
                </div>
                {noLanguages && <p className="mt-2 text-xs text-danger">Choose at least one language before saving.</p>}
              </fieldset>

              {saveError !== null && <ErrorNote message={saveError} />}
              {savedMessage !== null && (
                <p role="status" className="rounded-lg border border-good/25 bg-good-soft px-3.5 py-2.5 text-sm text-good">
                  {savedMessage}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
                <div>
                  {dirty ? (
                    <p className="text-sm font-medium text-ink">Unsaved changes</p>
                  ) : (
                    <p className="text-sm text-ink-muted">No unsaved changes</p>
                  )}
                  <p className="mt-0.5 text-xs text-ink-muted">Existing conversations keep their current version.</p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={!dirty || saving || noLanguages}
                  className={buttonPrimary}
                >
                  {saving && <Spinner className="border-on-accent/40 border-t-on-accent" />}
                  Save changes
                </button>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
