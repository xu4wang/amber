// 报表权限: who may open which reports and how they came to, and every change of that. Each change of a page's list is
// an audit record (page.access) holding the list as it then became; who was added or taken off is worked out from the one before.
import type { PageAccess } from './db.ts';

/** `person` null: the whole group. `request`: the Feishu approval that added them. */
export interface AccessEvent { at: number; pageId: string; person: string | null; kind: 'add' | 'remove'; by: string | null; request?: string; reason?: string }

/** `records`: the page.access audit records, oldest first. */
export function accessEvents(records: { at: number; actor: string | null; detail: string }[]): AccessEvent[] {
  const lists = new Map<string, { access: PageAccess; members: Set<string> }>(), out: AccessEvent[] = [];
  for (const r of records) {
    let d: { id?: unknown; access?: PageAccess; members?: unknown; request?: unknown; reason?: unknown };
    try { d = JSON.parse(r.detail); } catch { continue; }
    if (!d || typeof d.id !== 'string' || !d.access) continue;
    const was = lists.get(d.id) ?? { access: 'owner' as PageAccess, members: new Set<string>() };
    // Nobody but the owner opens an 'owner' page, whatever is on its list.
    const members = new Set(d.access !== 'owner' && Array.isArray(d.members) ? d.members.map(String) : []);
    const base = { at: r.at, pageId: d.id, by: r.actor, ...(typeof d.request === 'string' ? { request: d.request } : {}), ...(typeof d.reason === 'string' && d.reason ? { reason: d.reason } : {}) };
    if (d.access === 'group' && was.access !== 'group') out.push({ ...base, person: null, kind: 'add' });
    for (const u of members) if (!was.members.has(u)) out.push({ ...base, person: u, kind: 'add' });
    for (const u of was.members) if (!members.has(u)) out.push({ ...base, person: u, kind: 'remove' });
    if (d.access !== 'group' && was.access === 'group') out.push({ ...base, person: null, kind: 'remove' });
    lists.set(d.id, { access: d.access, members });
  }
  return out;
}
