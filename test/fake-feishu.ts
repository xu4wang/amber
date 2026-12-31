// A fake Feishu for tests: records every message, card and patch; answers directory, chat,
// approval and wiki calls from in-memory data. Nothing leaves the process.
export interface User { email: string; unionId: string; openId: string; name: string; city?: string }

export interface Sent { id: string; to: { chatId?: string; unionId?: string; openId?: string; replyTo?: string }; inThread?: boolean; card: any; at: number }

export class FakeFeishu {
  users: User[] = [];
  chats = new Map<string, { mode: 'group' | 'p2p'; name: string; members: Set<string> }>();   // members: union_ids
  sent: Sent[] = [];
  patches: { id: string; card: any }[] = [];
  images = new Map<string, Buffer>();
  approvals = new Map<string, { approvalCode: string; status: string; tasks: { open_id: string; status: string; node_name?: string; node_id?: string; id?: string }[]; timeline?: object[]; title?: string; form?: string; openId?: string; reverted?: boolean; endTime?: number }>();
  docs = new Map<string, string[]>();          // doc id -> markdown chunks
  external = new Set<string>();               // groups with people from outside the company
  membersApiAllowed = true;
  memberListEndless = false;                   // members API keeps saying has_more (a huge group)
  chatBots = new Map<string, { name: string; openId: string }[]>();   // other bots in a group, besides Amber
  private n = 0;
  readonly botOpenId = 'ou_amberbot';
  approvalCode = 'APPROVAL-CODE';
  approvalDelayMs = 0;                         // slow approval creation, to test the card callback window
  approvalFails = false;
  sendFails = false;
  contactFails = false;
  commentFails: boolean | 'after' = false;   // 'after': it arrives, but the answer does not
  comments: { instance: string; as: string; text: string }[] = [];

  id(prefix: string): string { return `${prefix}_${(++this.n).toString().padStart(6, '0')}`; }
  userByEmail(e: string) { return this.users.find(u => u.email === e); }
  userByUnion(u: string) { return this.users.find(x => x.unionId === u); }
  userByOpen(o: string) { return this.users.find(x => x.openId === o); }

  /** Latest version of a sent card (after patches). */
  cardOf(messageId: string): any {
    const p = [...this.patches].reverse().find(x => x.id === messageId);
    return p ? p.card : this.sent.find(s => s.id === messageId)?.card;
  }
  /** Like Feishu: a card table whose number column holds anything but a number is refused. */
  static badTableCell(node: any): boolean {
    if (!node || typeof node !== 'object') return false;
    if (node.tag === 'table' && Array.isArray(node.columns) && Array.isArray(node.rows)) {
      const nums = node.columns.filter((c: any) => c.data_type === 'number').map((c: any) => c.name);
      if (node.rows.some((r: any) => nums.some((n: string) => typeof r[n] !== 'number'))) return true;
    }
    return Object.values(node).some(v => FakeFeishu.badTableCell(v));
  }
  /** All text in a card, for assertions. */
  static text(card: any): string { return JSON.stringify(card ?? {}); }
  lastTo(pred: (s: Sent) => boolean): Sent | undefined { return [...this.sent].reverse().find(pred); }

  private fail(code: number, msg: string): never {
    const e: any = new Error(msg); e.response = { data: { code, msg } }; throw e;
  }

  /** Feishu answers a repeat (same uuid, within the hour) with the first message. */
  private uuids = new Map<string, { data: { message_id: string } }>();
  private once<T extends { data: { message_id: string } }>(uuid: string | undefined, r: T): T { if (uuid) this.uuids.set(uuid, r); return r; }

  private record(to: Sent['to'], content: string, inThread?: boolean): { data: { message_id: string } } {
    if (this.sendFails) this.fail(230099, 'send failed');
    const target = to.chatId ? this.chats.get(to.chatId) : undefined;
    if (to.chatId && (!target || !target.members.has('BOT'))) this.fail(230002, 'Bot/User can NOT be out of the chat.');
    const card = JSON.parse(content);
    const id = this.id('om');
    this.sent.push({ id, to, inThread, card, at: Date.now() });
    return { data: { message_id: id } };
  }

  // ---- SDK shape used by Amber
  im = {
    v1: {
      message: {
        reply: async ({ path, data }: any) => this.record({ replyTo: path.message_id }, data.content, data.reply_in_thread),
        get: async ({ path }: any) => {
          const m = this.sent.find(x => x.id === path.message_id);
          if (!m) this.fail(230001, 'message not found');
          return { data: { items: [{ message_id: m!.id, msg_type: 'interactive', create_time: String(m!.at) }] } };
        },
        create: async ({ params, data }: any) => (data.uuid && this.uuids.get(data.uuid)) || this.once(data.uuid, this.record(params.receive_id_type === 'union_id' ? { unionId: data.receive_id } : params.receive_id_type === 'open_id' ? { openId: data.receive_id } : { chatId: data.receive_id }, data.content)),
        patch: async ({ path, data }: any) => {
          const card = JSON.parse(data.content);
          if (FakeFeishu.badTableCell(card)) this.fail(230099, 'Failed to create card content, ext=ErrMsg: table rows is invalid');
          this.patches.push({ id: path.message_id, card });
          return {};
        },
      },
      image: {
        create: async ({ data }: any) => { const key = this.id('img'); this.images.set(key, data.image); return { image_key: key }; },
      },
      chat: {
        get: async ({ path }: any) => {
          const c = this.chats.get(path.chat_id);
          if (!c) this.fail(232011, 'chat not found');
          return { data: { chat_mode: c.mode, name: c.name } };
        },
      },
    },
  };

  contact = {
    v3: {
      user: {
        batchGetId: async ({ params, data }: any) => ({
          data: { user_list: (data.emails as string[]).map(e => {
            const u = this.userByEmail(e);
            return { email: e, user_id: u ? (params.user_id_type === 'union_id' ? u.unionId : u.openId) : undefined };
          }) },
        }),
        get: async ({ path, params }: any) => {
          if (this.contactFails) this.fail(99991400, 'rate limited');
          const u = params?.user_id_type === 'open_id' ? this.userByOpen(path.user_id) : this.userByUnion(path.user_id);
          if (!u) this.fail(41050, 'no user');
          return { data: { user: { name: u.name, city: u.city, open_id: u.openId, union_id: u.unionId } } };
        },
      },
    },
  };

  async request({ method, url, data, params, timeout }: any): Promise<any> {
    if (method === 'POST' && url === '/open-apis/im/v1/messages') return (this.im.v1.message.create as any)({ params, data, timeout });
    if (url === '/open-apis/bot/v3/info') return { bot: { open_id: this.botOpenId, app_name: 'amber-test' } };
    let m: RegExpExecArray | null;
    if (url === '/open-apis/im/v1/chats') {
      return { data: { items: [...this.chats].filter(([, c]) => c.mode === 'group' && c.members.has('BOT')).map(([id, c]) => ({ chat_id: id, name: c.name, external: this.external.has(id) })), has_more: false } };
    }
    if ((m = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(url))) {
      if (!this.membersApiAllowed) this.fail(99991672, 'Access denied');
      const c = this.chats.get(m[1]);
      if (!c) this.fail(232011, 'Operator can NOT be out of the chat.');
      const people = [...c.members].filter(x => x !== 'BOT');
      if (params?.member_id_type === 'open_id') {
        return { data: { items: people.map(u => { const x = this.userByUnion(u); return { member_id: x?.openId ?? u, name: x?.name ?? '' }; }), has_more: this.memberListEndless, page_token: 'next' } };
      }
      return { data: { items: people.map(u => ({ member_id: u, name: this.userByUnion(u)?.name ?? '' })), has_more: this.memberListEndless, page_token: 'next' } };
    }
    if ((m = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members\/bots$/.exec(url))) {
      if (!this.membersApiAllowed) this.fail(99991672, 'Access denied');
      const c = this.chats.get(m[1]);
      if (!c) this.fail(232011, 'Operator can NOT be out of the chat.');
      return { data: { items: [{ bot_id: this.botOpenId, bot_name: 'amber' }, ...(this.chatBots.get(m[1]) ?? []).map(b => ({ bot_id: b.openId, bot_name: b.name }))] } };
    }
    if (method === 'POST' && /^\/open-apis\/wiki\/v2\/spaces\/[^/]+\/nodes$/.test(url)) {
      const doc = this.id('doc'); this.docs.set(doc, [`TITLE:${data.title}`]);
      return { data: { node: { obj_token: doc, node_token: this.id('wik') } } };
    }
    if (url === '/open-apis/docx/v1/documents/blocks/convert') return { data: { blocks: [{ block_id: 'b1', md: data.content }], first_level_block_ids: ['b1'] } };
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/[^/]+\/descendant$/.exec(url))) {
      this.docs.get(m[1])?.push(...data.descendants.map((b: any) => b.md));
      return { data: {} };
    }
    if (method === 'POST' && url === '/open-apis/approval/v4/instances') {
      if (this.approvalDelayMs) await new Promise(r => setTimeout(r, this.approvalDelayMs));
      if (this.approvalFails) this.fail(1390001, 'approval unavailable');
      const code = this.id('INST');
      const approvers: string[] = data.node_approver_open_id_list?.[0]?.value ?? [];
      this.approvals.set(code, { approvalCode: data.approval_code, status: 'PENDING', tasks: approvers.map(o => ({ open_id: o, status: 'PENDING' })), title: data.title, form: data.form });
      return { data: { instance_code: code } };
    }
    if ((m = /^\/open-apis\/approval\/v4\/instances\/([^/]+)$/.exec(url))) {
      const a = this.approvals.get(m[1]);
      if (!a) this.fail(1390001, 'no instance');
      return { data: { approval_code: a.approvalCode, status: a.status, task_list: a.tasks, comment_list: this.comments.filter(c => c.instance === m![1]).map(c => ({ comment: c.text, open_id: c.as })), serial_number: 'NO-1', timeline: a.timeline ?? [], start_time: '1000', end_time: a.status === 'PENDING' ? '0' : String(a.endTime ?? Date.now()), form: a.form, open_id: a.openId, reverted: a.reverted } };
    }
    if (method === 'GET' && url === '/open-apis/approval/v4/instances') {
      const all = [...this.approvals].filter(([, a]) => a.approvalCode === params.approval_code).map(([c]) => c), at = Number(params.page_token ?? 0);
      return { data: { instance_code_list: all.slice(at, at + 2), has_more: at + 2 < all.length, page_token: String(at + 2) } };   // two at a time, so paging is exercised
    }
    if (method === 'POST' && (m = /^\/open-apis\/approval\/v4\/instances\/([^/]+)\/comments$/.exec(url))) {
      if (this.commentFails === true) this.fail(1390001, 'comment failed');
      this.comments.push({ instance: m[1], as: params.user_id, text: JSON.parse(data.content).text });
      if (this.commentFails) this.fail(0, 'timeout');
      return { data: { comment_id: this.id('cmt') } };
    }
    throw new Error(`fake feishu: unhandled ${method} ${url}`);
  }

  /** Reviewers act in the Feishu approval app. */
  decide(instance: string, decisions: Record<string, 'APPROVED' | 'REJECTED'>): void {
    const a = this.approvals.get(instance)!;
    for (const t of a.tasks) if (decisions[t.open_id]) t.status = decisions[t.open_id];
    a.status = a.tasks.some(t => t.status === 'REJECTED') ? 'REJECTED' : a.tasks.every(t => t.status === 'APPROVED') ? 'APPROVED' : 'PENDING';
  }
}

export const fakeWs = { start: () => {} };
