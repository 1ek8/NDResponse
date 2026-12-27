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
  AlertIcon,
  CheckIcon,
  ErrorNote,
  SegmentedControl,
  ShieldIcon,
  Spinner,
  buttonGraphite,
  cardClass,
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
  {
    value: 'address_update',
    label: 'Allow address updates',
    help: 'Fix house number, landmark, city or pincode after a serviceability check.',
  },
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
        setSelectedBrand(first.brand);
        setDraft(draftFromBrand(first));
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
          : {
              ...current,
              brands: current.brands.map((brand) => (brand.brand === updated.brand ? updated : brand)),
            },
      );
      setDraft(draftFromBrand(updated));
      setSavedMessage(`Saved as version ${updated.version}. New conversations for ${updated.brand} use these rules.`);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : 'Could not save brand rules.');
    } finally {
      setSaving(false);
    }
  }

  if (loading && data === null) {
    return (
      <div className="flex items-center gap-2.5 py-10 text-[13px] text-ink3">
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
    <div className="space-y-5">
      <div>
        <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-ink">Brand rules</h1>
        <p className="mt-1 max-w-xl text-pretty text-[13px] leading-[1.5] text-ink3">
          Tone, languages and recovery steps for new conversations. Existing conversations keep the version they started with.
        </p>
      </div>

      <section className={`${cardClass} p-5`}>
        <div className="flex items-start gap-3">
          <ShieldIcon size={18} className="mt-px shrink-0 text-hue-blue" />
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-medium text-ink">Safety floor stays on</h2>
            <p className="mt-1 text-[13px] leading-[1.45] text-ink3">
              Enforced in code. Brand config cannot disable these rules.
            </p>
            <ul className="mt-3 grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
              {Object.entries(data.safety_floor).map(([key, enabled]) => (
                <li key={key} className="flex items-start gap-2 text-[13px] text-ink2">
                  <CheckIcon
                    size={15}
                    className={`mt-[2px] shrink-0 ${enabled ? 'text-hue-green' : 'text-hue-red'}`}
                  />
                  <span>{SAFETY_LABELS[key] ?? humanize(key)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-[12.5px] text-ink3">
              Return to origin and opt-out are policy actions, not configurable brand options.
            </p>
          </div>
        </div>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
        <section className={`${cardClass} overflow-hidden`} aria-label="Brands">
          <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
            <h2 className="text-[13px] font-medium text-ink">Brands</h2>
            <span className="text-[12.5px] tabular-nums text-ink3">{data.brands.length}</span>
          </div>
          <ul>
            {data.brands.map((brand) => {
              const active = brand.brand === selectedBrand;
              return (
                <li key={brand.brand}>
                  <button
                    type="button"
                    onClick={() => selectBrand(brand.brand)}
                    aria-current={active ? 'true' : undefined}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors ${
                      active ? 'bg-well' : 'hover:bg-well/60'
                    }`}
                  >
                    <span className="min-w-0">
                      <span className={`block truncate text-[13.5px] ${active ? 'text-ink' : 'text-ink2'}`}>
                        {brand.brand}
                      </span>
                      <span className="mt-0.5 block text-[12px] text-ink3">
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
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-5 py-4">
              <div>
                <h2 className="text-[16px] font-semibold text-ink">{currentBrand.brand}</h2>
                <p className="mt-0.5 text-[12.5px] text-ink3">
                  Version {currentBrand.version} · updated {formatDateTime(currentBrand.updated_at)}
                </p>
              </div>
            </div>

            <div className="space-y-6 p-5">
              <div className="grid gap-5 sm:grid-cols-2">
                <div>
                  <p className="mb-2 text-[13px] font-medium text-ink">Tone</p>
                  <SegmentedControl
                    name={`tone-${currentBrand.brand}`}
                    ariaLabel="Tone"
                    value={draft.tone}
                    options={data.tones.map((tone) => ({ value: tone, label: TONE_LABELS[tone] ?? humanize(tone) }))}
                    onChange={(value) => setDraft({ ...draft, tone: value })}
                  />
                  <p className="mt-2 text-[12.5px] text-ink3">Shapes non-critical wording only.</p>
                </div>
                <div>
                  <p className="mb-2 text-[13px] font-medium text-ink">Greeting style</p>
                  <SegmentedControl
                    name={`greeting-${currentBrand.brand}`}
                    ariaLabel="Greeting style"
                    value={draft.greeting_style}
                    options={data.greeting_styles.map((style) => ({
                      value: style,
                      label: GREETING_LABELS[style] ?? humanize(style),
                    }))}
                    onChange={(value) => setDraft({ ...draft, greeting_style: value })}
                  />
                  <p className="mt-2 text-[12.5px] text-ink3">Sets how the opening message reads.</p>
                </div>
              </div>

              <fieldset className="border-t border-hairline pt-5">
                <legend className="text-[13px] font-medium text-ink">Recovery options</legend>
                <p className="mt-1 text-[12.5px] leading-[1.45] text-ink3">
                  Unticked options are never offered or executed for new conversations in this brand.
                </p>
                <div className="mt-2 -mx-3">
                  {ACTION_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className="choice flex cursor-pointer items-start gap-3 rounded-[10px] px-3 py-3 transition-colors hover:bg-well/70"
                    >
                      <input
                        type="checkbox"
                        checked={draft.allowed_actions.includes(option.value)}
                        onChange={(event) => toggleAction(option.value, event.target.checked)}
                        className="sr-only"
                      />
                      <span className="check-box mt-px flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[6px]">
                        <CheckIcon size={13} />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-[13.5px] font-medium text-ink">{option.label}</span>
                        <span className="mt-0.5 block text-[12.5px] leading-[1.45] text-ink3">{option.help}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="border-t border-hairline pt-5">
                <legend className="text-[13px] font-medium text-ink">Languages</legend>
                <p className="mt-1 text-[12.5px] leading-[1.45] text-ink3">
                  Replies stay inside the ticked languages. Pick at least one.
                </p>
                <div className="well mt-3 grid grid-cols-2 gap-0.5 rounded-[12px] p-1.5 sm:grid-cols-4">
                  {LANGUAGE_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      className="choice flex cursor-pointer items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-[13px] text-ink2 transition-colors hover:bg-card/80"
                    >
                      <input
                        type="checkbox"
                        checked={draft.languages.includes(option.value)}
                        onChange={(event) => toggleLanguage(option.value, event.target.checked)}
                        className="sr-only"
                      />
                      <span className="check-box flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[6px]">
                        <CheckIcon size={13} />
                      </span>
                      <span>{option.label}</span>
                    </label>
                  ))}
                </div>
                {noLanguages && (
                  <p className="mt-2 flex items-center gap-2 text-[12.5px] text-ink2">
                    <AlertIcon size={15} className="text-hue-orange" />
                    Choose at least one language before saving.
                  </p>
                )}
              </fieldset>

              {saveError !== null && <ErrorNote message={saveError} />}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
                <div className="min-w-0">
                  {savedMessage !== null ? (
                    <p role="status" className="enter-soft flex items-start gap-2 text-[13px] text-ink2">
                      <CheckIcon size={16} className="mt-px shrink-0 text-hue-green" />
                      <span>{savedMessage}</span>
                    </p>
                  ) : dirty ? (
                    <p className="text-[13px] font-medium text-ink">Unsaved changes</p>
                  ) : (
                    <p className="text-[13px] text-ink3">Changes apply to new conversations only.</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={!dirty || saving || noLanguages}
                  className={buttonGraphite}
                >
                  {saving && <Spinner className="border-on-graphite/40 border-t-on-graphite" />}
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
