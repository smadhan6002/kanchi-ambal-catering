/**
 * settingsService — Site settings persistence with Supabase `site_settings` table
 * Uses live schema columns: `id`, `setting_key`, `setting_value`, `updated_at`.
 */
import { supabase, isSupabaseConfigured } from '../lib/supabase';

const SETTINGS_KEY = 'catering_site_settings';

function generateSettingUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Safely reads a JSON setting from `public.site_settings` using `setting_key`/`setting_value`.
 */
export async function fetchVerifiedSiteSetting<T = unknown>(settingKey: string): Promise<T | null> {
  if (!isSupabaseConfigured) return null;
  try {
    const { data, error } = await supabase
      .from('site_settings')
      .select('setting_value')
      .eq('setting_key', settingKey)
      .maybeSingle();

    if (error || !data) return null;
    return (data.setting_value ?? null) as T | null;
  } catch {
    return null;
  }
}

/**
 * Safely inserts or updates a setting in `public.site_settings` without triggering
 * `null value in column "id"` or `duplicate key 'general'` conflicts.
 */
export async function upsertVerifiedSiteSetting(
  settingKey: string,
  settingValue: unknown
): Promise<{ error: { message: string } | null }> {
  if (!isSupabaseConfigured) return { error: null };

  const now = new Date().toISOString();
  const { data: existing, error: selErr } = await supabase
    .from('site_settings')
    .select('id')
    .eq('setting_key', settingKey)
    .maybeSingle();

  if (selErr) {
    return { error: selErr };
  }

  if (existing?.id) {
    const { error } = await supabase
      .from('site_settings')
      .update({
        setting_value: settingValue as Record<string, unknown>,
        updated_at: now,
      })
      .eq('setting_key', settingKey);
    return { error };
  }

  const { error } = await supabase.from('site_settings').insert({
    id: generateSettingUuid(),
    setting_key: settingKey,
    setting_value: settingValue as Record<string, unknown>,
    updated_at: now,
  });
  return { error };
}

export const settingsService = {
  /**
   * Synchronize settings from Supabase
   */
  async syncFromSupabase(): Promise<Record<string, unknown>> {
    if (!isSupabaseConfigured) return this.getAll();

    try {
      const { data, error } = await supabase
        .from('site_settings')
        .select('setting_key, setting_value, updated_at');
      if (!error && Array.isArray(data)) {
        const settings: Record<string, unknown> = { ...this.getAll() };
        data.forEach((row: Record<string, unknown>) => {
          const settingKey = row.setting_key as string;
          if (settingKey) {
            settings[settingKey] = row.setting_value;
          }
        });
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        return settings;
      }
    } catch (err) {
      console.warn('Settings sync error:', err);
    }
    return this.getAll();
  },

  getAll(): Record<string, unknown> {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    } catch {
      return {};
    }
  },

  get<T>(key: string, defaultValue: T): T {
    const all = this.getAll();
    if (all[key] !== undefined) {
      return all[key] as T;
    }
    return defaultValue;
  },

  async set<T>(key: string, value: T): Promise<void> {
    const all = this.getAll();
    all[key] = value;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(all));

    if (isSupabaseConfigured) {
      const { error } = await upsertVerifiedSiteSetting(key, value);
      if (error) {
        console.error('Failed to save setting in Supabase:', error.message);
        throw new Error(error.message);
      }
    }
  },
};

// Initial background sync
if (typeof window !== 'undefined' && isSupabaseConfigured) {
  setTimeout(() => {
    settingsService.syncFromSupabase().catch(() => {});
  }, 3000);
}
