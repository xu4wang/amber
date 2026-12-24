// Folders: where a page or an app is filed on the website ("财务/上账"). Display only: who may open or run it
// still follows its chat, so moving it changes nothing else.
import { AmberError } from './engine.ts';
import type { Store } from './db.ts';

export const MAX_FOLDER_DEPTH = 3;
const MAX_SEGMENT = 20;

/** "财务 / 上账/" → "财务/上账"; '' clears. Up to 3 levels of up to 20 characters, no control characters. */
export function normFolder(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new AmberError('bad_folder', '目录要写成文字，比如「财务/上账」');
  const parts = raw.split('/').map(s => s.trim()).filter(Boolean);
  if (parts.length > MAX_FOLDER_DEPTH) throw new AmberError('bad_folder', `目录最多 ${MAX_FOLDER_DEPTH} 层`);
  for (const s of parts) {
    if (s.length > MAX_SEGMENT) throw new AmberError('bad_folder', `目录每一层最多 ${MAX_SEGMENT} 个字：「${s.slice(0, 30)}」`);
    if (/[\u0000-\u001f\u007f\\]/.test(s)) throw new AmberError('bad_folder', '目录名里不能有控制字符或反斜杠');
  }
  return parts.join('/');
}

/** Where `f` ends up when the folder `from` becomes `to` ('' = the top level): `from` itself and everything under it
 *  move, anything else stays. Renaming 财务/上账 to 财务/结算 moves 财务/上账/明细 to 财务/结算/明细; removing the level
 *  财务/上账 (to = 财务) moves 财务/上账/明细 up to 财务/明细. */
export function movedPath(f: string, from: string, to: string): string {
  if (f === from) return to;
  if (!f.startsWith(from + '/')) return f;
  return (to ? to + '/' : '') + f.slice(from.length + 1);
}

/** 报表中心: a tree of folders outside any group, kept by admins. A page is in it while it is filed under one of its
 *  folders (as chat CENTER); being there only lists it, who may open it is still the page's own setting. */
export const CENTER = 'center';

/** The folder key of a page or an app in its chat. An app's versions share its line, so they share the folder. */
export const pageFolderKey = (id: string) => `page:${id}`;
export const appFolderKey = (c: { line?: string | null; name: string }) => `line:${c.line || c.name}`;

/** Where the folders someone makes in 我的私聊 are kept. The site shows a person's private chats with every bot as one tree,
 *  while what is filed there is kept per chat: renaming or removing goes through all of them. */
export const p2pDirs = (unionId: string) => `p2p:${unionId}`;
/** The chats whose filed items make up the tree `chatId` ('p2p:<union id>' is a person's 我的私聊). */
const chatsOf = (store: Store, chatId: string) => chatId.startsWith('p2p:') ? [...new Set([chatId, ...store.p2pChatsOf(chatId.slice(4))])] : [chatId];
const under = (f: string, path: string) => f === path || f.startsWith(path + '/');
const levels = (paths: Iterable<string>) => { const out = new Set<string>(); for (const p of paths) { const parts = p.split('/'); for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('/')); } return out; };

/** Every folder of a tree, made or filed into. */
export const allDirs = (store: Store, chatId: string) => levels(chatsOf(store, chatId).flatMap(c => [...store.dirsOf(c), ...store.filedItems(c).map(i => i.folder)]));
export const moveTree = (store: Store, chatId: string, move: (f: string) => string) => chatsOf(store, chatId).reduce((n, c) => n + store.moveFolders(c, move), 0);

/** Whether this person may remove a folder: the one who made it. One nobody made by hand (an agent filed something
 *  there) goes with what is in it: only when all of that is theirs. Admins are let through by the caller. */
export function mayRemove(store: Store, chatId: string, path: string, unionId: string): boolean {
  if (chatId === p2pDirs(unionId)) return true;
  const makers = store.dirMakers(chatId);
  if (makers.get(path)) return makers.get(path) === unionId;
  if (makers.has(path)) return false;   // made before makers were kept: by an admin
  const owners = [...store.filedItems(chatId).filter(i => under(i.folder, path)).map(i => i.owner), ...[...makers].filter(([p]) => under(p, path)).map(([, by]) => by)];
  return owners.length > 0 && owners.every(o => o === unionId);
}

/** What an agent sees of a tree: the folders made by hand and those the person's own things are in. In a private chat only
 *  when that person already has something in it: the agent's word alone does not show it somebody's folders. */
export function foldersFor(store: Store, chatId: string, chatType: string, unionId: string | undefined): string[] {
  const p2p = chatType === 'p2p';
  if (p2p && !(unionId && store.p2pChatsOf(unionId).includes(chatId))) return [];
  const tree = p2p ? p2pDirs(unionId!) : chatId;
  return [...levels(chatsOf(store, tree).flatMap(c => [...store.dirsOf(c), ...store.filedItems(c).filter(i => i.owner === unionId).map(i => i.folder)]))].sort((a, b) => a.localeCompare(b, 'zh'));
}
/** For the reply to an agent that files something: this folder was not there before (perhaps a name mistyped). */
export const isNewDir = (store: Store, chatId: string, chatType: string, unionId: string | undefined, folder: string | undefined) =>
  !!folder && !allDirs(store, chatType === 'p2p' && unionId ? p2pDirs(unionId) : chatId).has(folder);
