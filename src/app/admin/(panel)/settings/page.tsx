// Crawl scope and limits. Server component in the guarded (panel) group.
// Deliberately no AutoRefresh: a refresh under someone's hands while they edit
// is how half-typed settings get lost or saved.

import { ActionForm } from '@/components/admin/ActionForm';
import { PLATFORMS, superRegionForPlatform, type SuperRegion } from '@/config/regions';
import {
  getCrawlSettingsView, NUMBER_RANGES, RANK_OPTIONS, SETTING_KEYS,
  type CrawlSettingsView, type NumberSettingKey, type SettingKey,
} from '@/server/crawl-settings';
import { resetSettingAction, saveSettingsAction } from './actions';

export const dynamic = 'force-dynamic';

const SUPER_REGIONS: SuperRegion[] = ['AMER', 'EMEA', 'APAC'];

const LABELS: Record<SettingKey, string> = {
  platforms: 'Regions',
  tiers: 'Ranks',
  maxPuuidsPerRun: 'Players per crawl pass',
  matchIdsPerPuuid: 'Matches per player',
  maxMatchFetchesPerPass: 'Match budget per pass',
  exploreUnknownPerPass: 'Unknown-rank lookups per pass',
  recrawlHours: 'Re-crawl window',
  maxWaiting: 'Queue ceiling',
  crawlMin: 'Crawl interval',
  rankMin: 'Rank resolve interval',
  pipelineMin: 'Stats pipeline interval',
};

const NUMBERS: Record<NumberSettingKey, { unit: string; help: string }> = {
  maxPuuidsPerRun: { unit: 'players', help: 'Most players one pass queues, per region.' },
  matchIdsPerPuuid: {
    unit: 'matches',
    help: 'Recent match IDs pulled per player. Players times this should fit the match budget.',
  },
  maxMatchFetchesPerPass: { unit: 'matches', help: 'A pass stops queueing once this many match IDs are queued.' },
  exploreUnknownPerPass: { unit: 'lookups', help: 'Rank lookups spent on players whose rank is unknown. No limit when ranks are "all".' },
  recrawlHours: { unit: 'hours', help: 'A player is crawled again only after this long.' },
  maxWaiting: { unit: 'jobs', help: 'No new players are queued while this many fetch jobs wait. 0 pauses queueing.' },
  crawlMin: { unit: 'minutes', help: 'How often each region is crawled.' },
  rankMin: { unit: 'minutes', help: 'How often missing ranks on stored boards are filled in.' },
  pipelineMin: { unit: 'minutes', help: 'How often cluster, rollup, merge, trend tier and elect run.' },
};

const show = (value: string[] | number) => (Array.isArray(value) ? value.join(', ') : String(value));

function Origin({ field }: { field: CrawlSettingsView[SettingKey] }) {
  return (
    <span className="act-help">
      {field.source === 'admin' ? 'Set in admin' : 'From .env'} · default: {show(field.default)}
    </span>
  );
}

export default async function SettingsPage() {
  const view = await getCrawlSettingsView();
  // Inputs are uncontrolled; remounting them is what shows values after a save
  // or reset. The key sits inside the form so its result message survives.
  const snapshot = JSON.stringify(SETTING_KEYS.map((k) => view[k].value));
  const platforms = view.platforms.value.map((p) => p.toLowerCase());
  const tiers = view.tiers.value.map((t) => t.toLowerCase());

  return (
    <section className="ops">
      <div className="ops-head">
        <h1>Crawler settings</h1>
      </div>

      <p className="ops-notice">
        A value saved here overrides <code>.env</code> and applies from the next job, without
        restarting the worker. A field saved equal to its default follows <code>.env</code> again.
      </p>

      <div className="ops-section">
        <ActionForm action={saveSettingsAction} submitLabel="Save settings" tone="primary">
          <div className="act-form settings-groups" key={snapshot}>
            <fieldset className="act-field">
              <legend className="act-legend">{LABELS.platforms}</legend>
              {SUPER_REGIONS.map((region) => (
                <div className="act-checks" role="group" aria-label={region} key={region}>
                  <b>{region}</b>
                  {PLATFORMS.filter((p) => superRegionForPlatform(p) === region).map((p) => (
                    <label key={p}>
                      <input type="checkbox" name="platforms" value={p} defaultChecked={platforms.includes(p)} />
                      {p.toUpperCase()}
                    </label>
                  ))}
                </div>
              ))}
              <Origin field={view.platforms} />
            </fieldset>

            <fieldset className="act-field">
              <legend className="act-legend">{LABELS.tiers}</legend>
              <div className="act-checks">
                {RANK_OPTIONS.map((t) => (
                  <label key={t}>
                    <input type="checkbox" name="tiers" value={t} defaultChecked={tiers.includes(t)} />
                    {t}
                  </label>
                ))}
              </div>
              <span className="act-help">
                &quot;all&quot; must be the only box checked. Only Master, Grandmaster and Challenger
                players are discovered from the ladder; lower ranks only filter players already known
                from matches. The comp tier list is elected from Master and above regardless.
              </span>
              <Origin field={view.tiers} />
            </fieldset>

            <div className="act-fields">
              {(Object.keys(NUMBERS) as NumberSettingKey[]).map((key) => {
                const { value, default: fallback } = view[key];
                // Widened to the default, or the browser would refuse to submit a
                // form holding an unusual .env value.
                const min = Math.min(NUMBER_RANGES[key].min, fallback);
                const max = Math.max(NUMBER_RANGES[key].max, fallback);
                return (
                  <div className="act-field" key={key}>
                    <label htmlFor={key}>{LABELS[key]} ({NUMBERS[key].unit})</label>
                    <input className="act-input" id={key} name={key} type="number" inputMode="numeric"
                      step={1} min={min} max={max} required defaultValue={value}
                      aria-describedby={`${key}-help`} />
                    <span className="act-help" id={`${key}-help`}>
                      {NUMBERS[key].help} Allowed: {NUMBER_RANGES[key].min} to {NUMBER_RANGES[key].max}.
                    </span>
                    <Origin field={view[key]} />
                  </div>
                );
              })}
            </div>
          </div>
        </ActionForm>
      </div>

      {/* Its own section because forms cannot nest. Every row keeps its form
          mounted, so the outcome of a reset stays visible after the refresh. */}
      <div className="ops-section">
        <h2>Overrides</h2>
        <div className="ops-scroll">
          <table className="ops-table">
            <thead>
              <tr><th>Setting</th><th>Current</th><th>.env default</th><th>Source</th><th>Reset</th></tr>
            </thead>
            <tbody>
              {SETTING_KEYS.map((key) => (
                <tr key={key}>
                  <td>{LABELS[key]}</td>
                  <td>{show(view[key].value)}</td>
                  <td>{show(view[key].default)}</td>
                  <td>{view[key].source === 'admin' ? 'Set in admin' : 'From .env'}</td>
                  <td>
                    <ActionForm action={resetSettingAction} submitLabel="Reset"
                      disabled={view[key].source !== 'admin'}>
                      <input type="hidden" name="key" value={key} />
                    </ActionForm>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
