// Which version an agent's new upload was made from. An agent edits the files on its own machine; after its person went
// back to an earlier version on the website, those files are not the current version any more, and submitting them would
// quietly bring back what was turned down. So the CLI says which version it started from — by content hash, which stays
// the same when a version is published or gone back to — and an upload made from another version is refused.
// Amber hands out only the number and the hash: the files come from the copy the agent's own machine kept.
import { AmberError } from './engine.ts';

/** The version an agent should go on from: the person's 开发版 when there is one, else the live one. */
export interface CurrentVersion { version: string; hash: string; at: number; by: string | null; dev: boolean }
export const devLabel = (n: number) => `开发版 ${n}`;

const HASH = /^[0-9a-f]{64}$/;

/** `base`: undefined = the caller does not say (an older CLI, or its person agreed to replace the current version);
 *  null = it does not know; { hash, prev } = its files were last submitted as `hash`, made from `prev`.
 *  `used` = was a version with this hash ever in use (live or a 开发版). `wentBack` = the current version is not the latest. */
export function checkBase(base: unknown, cur: CurrentVersion | undefined, o: { what: string; how: string; used: (hash: string) => boolean; wentBack: boolean }): void {
  if (base === undefined || !cur) return;
  const now = `${o.what}现在的当前版本是${cur.version}`;
  const todo = `先运行 ${o.how} 取出你留的这一版，在它上面改完再提交`;
  if (base === null) {
    // Without a rollback the agent's latest files are the current version, as before this was checked.
    if (o.wentBack) throw new AmberError('base_required', `${now}（退回过，不是最后提交的那一版），看不出你这次是在哪一版上改的。${todo}。`);
    return;
  }
  const b = base as { hash?: unknown; prev?: unknown };
  if (typeof b !== 'object' || !HASH.test(String(b.hash)) || (b.prev != null && !HASH.test(String(b.prev)))) throw new AmberError('bad_base', 'base 格式不对');
  // A submission that never took effect (dropped, turned down, still on its card) counts as the version it was made from.
  if (b.hash === cur.hash || (!o.used(String(b.hash)) && b.prev === cur.hash)) return;
  throw new AmberError('stale_base', `${now}，你这次是在别的版本上改的，没有提交。${todo}。`);
}
