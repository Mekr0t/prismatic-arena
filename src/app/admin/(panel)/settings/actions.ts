'use server';

import { adminAction, AdminInputError, type ActionResult } from '@/server/admin-action';
import {
  CrawlSettingsError, resetCrawlSetting, saveCrawlSettings, SETTING_KEYS,
} from '@/server/crawl-settings';
import { applyCrawlSettings } from '@/server/crawl-settings-apply';

async function persist(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (err instanceof CrawlSettingsError) throw new AdminInputError(err.message);
    throw err;
  }
}

export async function saveSettingsAction(
  _prev: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  // Every key is sent, so that all boxes unchecked arrives as an empty list and
  // is refused rather than read as "leave unchanged".
  const input = Object.fromEntries(SETTING_KEYS.map((key) => [
    key,
    key === 'platforms' || key === 'tiers' ? form.getAll(key).map(String) : String(form.get(key) ?? ''),
  ]));
  return adminAction('settings.save', input, async () => {
    await persist(() => saveCrawlSettings(input));
    return `Settings saved. ${await applyCrawlSettings()}`;
  });
}

export async function resetSettingAction(
  _prev: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const key = String(form.get('key') ?? '');
  return adminAction('settings.reset', { key }, async () => {
    await persist(() => resetCrawlSetting(key));
    return `Reset to .env. ${await applyCrawlSettings()}`;
  });
}
