import { statIconKey } from '@/lib/stat-icons';

const curve = /<TFTCurveTable\b[^>]*\/>/gi;
const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();

// Match the entire source paragraph (including its breakpoint and icon types).
// Only numbers come from the reference page. Never execute embedded scripts.
export function fillCurves(template: string, html: string): string {
  const paragraphs = [...html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].flatMap(m => m[1]
      .replace(/<img\b[^>]*\balt="([^"]*)"[^>]*>/gi, (_, alt) => `«icon:${statIconKey(alt) ?? '?'}»`)
      .replace(/<[^>]+>/g, '').split(/\r?\n\r?\n/).map(normalize));
  return template.split(/(\r?\n\r?\n)/).map(part => {
    if (!part.includes('<TFTCurveTable')) return part;
    const markers: string[] = [];
    const skeleton = normalize(part.replace(curve, tag => {
      const icons = /\bicon="([^"]+)"/i.exec(tag)?.[1].split(',').map(s => {
        const key = statIconKey(s.trim().replace(/^icon\./i, ''));
        if (!key) throw new Error('Unsupported stat icon');
        return `«icon:${key}»`;
      });
      markers.push((/format="percent"/i.test(tag) ? '%' : '') + (icons?.join(' / ') ?? ''));
      return '§' + markers.at(-1);
    }).replace(/<[^>]+>/g, '').replace(/\(0(?=\/| XP\))/g, '(-'));
    const re = new RegExp('^' + skeleton.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replaceAll('§', '(\\d+(?:\\.\\d+)?)') + '$');
    const matches = [...new Set(paragraphs)].map(p => re.exec(p)).filter(m => m !== null);
    if (matches.length !== 1 || matches[0].length !== markers.length + 1)
      throw new Error('Missing or ambiguous numeric reference');
    let i = 0;
    return part.replace(curve, () => matches[0][i + 1] + markers[i++]);
  }).join('');
}

export async function resolveCurves(
  set: number, kind: 'traits' | 'items', entry: { id: string; name: string },
  meta: { description?: string; effects?: string[] },
) {
  const parts = [meta.description ?? '', ...(meta.effects ?? [])];
  if (!parts.some(t => t.includes('<TFTCurveTable'))) return;
  const slug = entry.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const url = `https://lum.gg/tft/${kind}/set${set}/${slug}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const html = await response.text();
  const identity = JSON.stringify({ id: entry.id, slug, set, name: entry.name }).slice(1, -1);
  if (!html.replaceAll('\\"', '"').includes(identity)) throw new Error('Reference identity mismatch');
  const [description, ...effects] = parts.map(t => fillCurves(t, html));
  Object.assign(meta, { description, effects });
  console.log('[data:load] resolved curve values', entry.id, url);
  return true;
}
