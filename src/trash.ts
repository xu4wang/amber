// The recycle bin on the website: an app taken offline or a page deleted there can be brought back for 30 days, then goes
// for good. An app's settings wait here; its secrets do not (they are deleted when it goes offline).
import { AmberError, dropOrphanSettings } from './engine.ts';
import { appFolderKey, pageFolderKey, CENTER } from './folder.ts';
import type { PageRow, Store, TrashRow } from './db.ts';
import type { PageService } from './pages.ts';

export const TRASH_KEEP_MS = 30 * 24 * 3600_000;
const SWEEP_MS = 3600_000;
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

export interface TrashDeps { isAdmin(unionId: string): boolean; isMember(chatId: string, unionId: string): Promise<boolean | undefined>; pages: PageService }

export class TrashService {
  private store: Store;
  private deps: TrashDeps;
  private timer?: ReturnType<typeof setInterval>;
  constructor(store: Store, deps: TrashDeps) { this.store = store; this.deps = deps; }

  start(): void {
    this.sweep();
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref?.();
  }
  close(): void { if (this.timer) clearInterval(this.timer); }

  /** What someone deleted or lost to an admin; for admins everything but other people's private apps, as elsewhere on the website. */
  list(viewer: string, now = Date.now()): TrashRow[] {
    const admin = this.deps.isAdmin(viewer);
    return this.store.listTrash().filter(t => t.at > now - TRASH_KEEP_MS && (t.ownerUnionId === viewer || (admin && !(t.kind === 'app' && t.chatType === 'p2p'))));
  }

  /** Its owner, unless an admin took it away: then only an admin decides. The same for a report from 报表中心. */
  may(t: TrashRow, viewer: string): boolean {
    return this.deps.isAdmin(viewer) || (t.ownerUnionId === viewer && t.by === viewer && !t.data.center);
  }

  private find(kind: string, id: string, actor: string): TrashRow {
    const t = this.list(actor).find(x => x.kind === kind && x.id === id);
    if (!t) throw new AmberError('not_found', '回收站里没有它，可能已经恢复或彻底删除');
    if (!this.may(t, actor)) throw new AmberError('forbidden', '这是管理员下线或删除的，只有管理员可以处理');
    return t;
  }

  async restore(kind: string, id: string, actor: string): Promise<{ name: string }> {
    const at = this.find(kind, id, actor);
    if (!this.deps.isAdmin(actor) && at.chatType === 'group' && (await this.deps.isMember(at.chatId, actor)) !== true) throw new AmberError('forbidden', '你已经不在这个群里，或暂时无法确认，不能恢复');
    const t = this.find(kind, id, actor);   // it may have gone while we asked
    this.store.atomically(() => {
      if (t.kind === 'app') this.restoreApp(t); else this.restorePage(t);
      this.store.removeTrash(t.kind, t.id);
      this.store.audit(actor, t.kind === 'app' ? 'command.restore' : 'page.restore', { id: t.id, name: t.name });
    });
    if (t.kind === 'page') this.deps.pages.restored(t.id);
    log('restored', t.kind, t.id, t.name);
    return { name: t.name };
  }

  private restoreApp(t: TrashRow): void {
    const c = this.store.getCommand(t.id);
    if (!c || c.status !== 'retired') throw new AmberError('not_found', '应用不存在或已经恢复');
    if (this.store.lineTaken(c.chatId, c.line)) throw new AmberError('name_taken', `现在已经有一个叫「${c.name}」的应用（或它的新版本还没处理完），不能恢复`);
    if (c.global && this.store.listActiveGlobal().some(g => g.name === c.name)) throw new AmberError('name_taken', `现在已经有一个全局应用叫「${c.name}」，不能恢复`);
    this.store.setStatus(c.id, 'active');
    for (const x of t.data.config ?? []) this.store.putConfig(c.chatId, c.line, x.name, x.value, x.setBy);
    if (t.data.folder) this.store.setFolder(c.chatId, appFolderKey(c), t.data.folder);
  }

  private restorePage(t: TrashRow): void {
    const p = this.store.getPage(t.id);
    if (!p || p.status !== 'deleted') throw new AmberError('not_found', '页面不存在或已经恢复');
    if (this.store.pageByName(p.chatId, p.name)) throw new AmberError('name_taken', `现在已经有一个英文名叫「${p.name}」的页面，不能恢复`);
    this.store.updatePage(p.id, { status: 'active', dev: t.data.dev ?? null, history: t.data.history ?? [] });
    // Back where it was; a 报表中心 folder an admin has removed meanwhile is not made again.
    if (t.data.center && this.store.dirsOf(CENTER).includes(t.data.center)) this.store.setFolder(CENTER, pageFolderKey(p.id), t.data.center);
    else if (t.data.folder) this.store.setFolder(p.chatId, pageFolderKey(p.id), t.data.folder);
  }

  purge(kind: string, id: string, actor: string): { name: string } {
    const t = this.find(kind, id, actor);
    this.drop(t, actor);
    return { name: t.name };
  }

  private drop(t: TrashRow, actor: string | null): void {
    if (t.kind === 'page') this.deps.pages.erase(t.id);
    this.store.removeTrash(t.kind, t.id);
    this.store.audit(actor, t.kind === 'app' ? 'command.purge' : 'page.purge', { id: t.id, name: t.name });
  }

  /** What has been here for 30 days goes for good. */
  sweep(now = Date.now()): number {
    let n = 0;
    for (const t of this.store.listTrash()) if (t.at <= now - TRASH_KEEP_MS) {
      try { this.drop(t, null); n++; } catch (e) { log('trash sweep failed', t.kind, t.id, (e as Error).message); }
    }
    return n;
  }
}

/** An app goes offline: keeps its settings and folder aside, then clears them (secrets for good) so that a later app of the
 *  same name starts clean. */
export function binApp(store: Store, c: NonNullable<ReturnType<Store['getCommand']>>, by: string): void {
  const config = store.configRows(c.chatId, c.line).map(({ name, value, setBy }) => ({ name, value, setBy }));
  store.addTrash({ kind: 'app', id: c.id, name: c.name, chatId: c.chatId, chatType: c.scopeType, ownerUnionId: c.ownerUnionId, by, at: Date.now(), data: { config, folder: store.folderOf(c.chatId, appFolderKey(c)) } });
  dropOrphanSettings(store, c.chatId, c.line, by);
}

export function binPage(store: Store, p: PageRow, name: string, by: string): void {
  store.addTrash({ kind: 'page', id: p.id, name, chatId: p.chatId, chatType: p.chatType, ownerUnionId: p.ownerUnionId, by, at: Date.now(),
    data: { dev: p.dev, history: p.history, folder: store.folderOf(p.chatId, pageFolderKey(p.id)), center: store.folderOf(CENTER, pageFolderKey(p.id)) } });
}
