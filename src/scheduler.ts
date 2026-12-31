// Schedules (D32). A schedule is created only by a person's click on a confirmation card, and runs
// as that person. It is bound to the exact reviewed version (spec hash): if the command is retired
// or changes, the schedule pauses instead of running something nobody approved for it.
import type { Store, ScheduleRow, RequestRow, CommandRow } from './db.ts';
import { computeSpecHash, canSchedule, HOME } from './db.ts';
import type { Caller, Block } from './engine.ts';
import { findVisible, runCommand, validateArgs, AmberError, runParams, missingConfig, missingConfigMessage, SERVER_FAULTS } from './engine.ts';
import { validateRule, nextRun, describeRule, formatAt, defaultTz } from './schedule-rule.ts';
import type { Rule } from './schedule-rule.ts';
import { scheduleResultCard, scheduleMentionedCard, errorCard, infoCard, scheduleListCard, rebindCard, closedCard } from './cards.ts';
import type { ScheduleView } from './cards.ts';
import type { Deps } from './agent.ts';
import { emitEvent } from './events.ts';
import { getLimits, capOf, placeOf, SLOTS } from './limits.ts';

function log(...a: unknown[]): void { console.log(new Date().toISOString(), ...a); }

const TICK_MS = 30_000;
/** A run more than this late (Amber was down) is skipped, not caught up (D32). */
const LATE_MS = 2 * 60_000;
const MAX_FAILS = 3;
/** An executor that is briefly unreachable (its machine overloaded for a minute) is not news: a schedule hears about it
 *  only once it lasts this long, or at once when its next run is further away than this (11-24: KOL哨兵, every 5–15
 *  minutes, raised a card per run each time dev-prem stalled for a few minutes). */
export const UNREACHABLE_NOTIFY_MS = 30 * 60_000;
/** Unreachable this long (counted in memory, so from Amber's last restart at most): the schedule pauses. */
export const UNREACHABLE_PAUSE_MS = 24 * 3600_000;
export const UNREACHABLE_PAUSED = '执行端超过 24 小时连不上';
export const MAX_PER_CHAT = 20;
/** How many places one schedule may report to. */
export const MAX_TARGETS = 20;
export const NOT_SCHEDULABLE = '执行前需要本人确认，不能定时执行';

/** Once a week the admins get a list of the schedules that run more than once an hour and take this long on average
 *  (12-30: nobody can see that when an app is reviewed). Only a list: nothing is paused. */
export const HEAVY_MS = 30_000;
const HEAVY_WINDOW_MS = 7 * 86400_000;
const HEAVY_SHOWN = 20;
const HEAVY_NEXT = 'heavy_schedules_next';
const heavyRule = (): Rule => ({ kind: 'weekly', weekday: 1, time: '10:00', tz: defaultTz() });

export const CREATOR_LEFT = '创建人已不在群里';
export const NOWHERE = '没有可以发送的群了';
const DELIVERY_FAULTS = new Set(['delivery_failed', 'delivery_partial']);
/** Too many runs at once (the person's or the machine's cap, or the executor's own): the app did not run, so it is not
 *  the app failing. A due run waits and tries again this often, this many times, then this run is skipped (12-11: the
 *  数捞仔 reports start within half an hour of each other and their executor takes 4 at once). */
export const BUSY_RETRY_MS = 3 * 60_000;
export const BUSY_RETRIES = 5;
/** The run was refused for being one too many, not run: Amber's own run limits, or the executor's (its reply is prefixed by Amber). */
const isBusy = (e: unknown, error: string | undefined): boolean => (e instanceof AmberError && e.code === 'busy') || /^执行端：执行端繁忙/.test(error ?? '');

export class Scheduler {
  private store: Store;
  private deps: Deps;
  private running = new Set<string>();
  /** Schedule id → when its runs started finding the executor unreachable (in memory: a restart only restarts the wait). */
  private unreachableSince = new Map<string, number>();
  /** Schedule id → its waiting retry after a busy refusal (in memory: a restart drops the wait, the next due run goes as usual). */
  private busyRetry = new Map<string, { timer: ReturnType<typeof setTimeout>; tries: number }>();
  /** For tests. */
  busyRetryMs = BUSY_RETRY_MS;
  /** Due runs that were started, and those still waiting for room, in the order they came due. */
  private started = new Set<ScheduleRow>();
  private queue: { s: ScheduleRow; go: () => void }[] = [];

  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }

  start(): void {
    const tick = () => { this.tick().catch(e => log('scheduler tick failed', (e as Error).message)); };
    tick();
    setInterval(tick, TICK_MS);
    log('scheduler started');
  }

  private async slot<T>(s: ScheduleRow, f: () => Promise<T>): Promise<T> {
    await new Promise<void>(go => { this.queue.push({ s, go }); this.fill(); });
    try { return await f(); } finally {
      this.started.delete(s);
      this.fill();
    }
  }

  /** Start waiting runs, first come first served, up to the limit an admin set (read each time: a change applies at once).
   *  One whose creator or machine already has as many runs as allowed stays in line, and the next one that can go does:
   *  started, it would only be refused and wait minutes for its retry. */
  private fill(): void {
    const l = getLimits(this.store);
    while (this.started.size < l.maxConcurrentScheduled) {
      const i = this.queue.findIndex(w => this.hasRoom(w.s, l));
      if (i < 0) return;
      const [w] = this.queue.splice(i, 1);
      this.started.add(w.s);
      w.go();
    }
  }

  private get active(): number { return this.started.size; }

  private hasRoom(s: ScheduleRow, l: ReturnType<typeof getLimits>): boolean {
    const envOf = (x: ScheduleRow) => this.store.getCommand(x.commandId)?.script.env;
    const env = envOf(s), place = placeOf(env);
    // A run just started here takes its place in SLOTS a moment later: count our own too.
    const ours = [...this.started];
    return SLOTS.room(s.creatorUnionId, env, l) > 0
      && ours.filter(x => x.creatorUnionId === s.creatorUnionId).length < l.maxConcurrentPerUser
      && ours.filter(x => placeOf(envOf(x)).key === place.key).length < capOf(place, l);
  }

  async tick(now = Date.now()): Promise<void> {
    this.fill();   // a limit was raised, or runs started by people ended
    void this.checkHeavy(now).catch(e => log('heavy schedules check failed', (e as Error).message));
    for (const s of this.store.dueSchedules(now)) {
      // Advance first: a crash mid-run must not make the same slot run twice.
      const next = nextRun(s.rule, now);
      this.store.updateSchedule(s.id, { nextRunAt: next });
      if (now - s.nextRunAt > LATE_MS) {
        this.store.updateSchedule(s.id, { lastStatus: 'missed', lastRunAt: s.nextRunAt });
        this.store.audit(null, 'schedule.missed', { id: s.id, due: s.nextRunAt });
        log('schedule missed', s.id, new Date(s.nextRunAt).toISOString());
        continue;
      }
      if (this.running.has(s.id) || this.queue.some(w => w.s.id === s.id)) {
        this.store.updateSchedule(s.id, { lastStatus: 'skipped_overlap' });
        continue;
      }
      // Its next run is due while the last one still waits for room: that one is given up, this one goes.
      this.dropBusyRetry(s.id);
      void this.slot(s, () => this.runOnce(s, false));
    }
  }

  /** Schedules that run more than once an hour and take long, the ones that keep running longest first. */
  heavy(now = Date.now()): { s: ScheduleRow; every: number; avgMs: number }[] {
    const times = this.store.scheduleRunTimes(now - HEAVY_WINDOW_MS);
    return this.store.allSchedules().flatMap(s => {
      const t = times.get(s.id);
      return s.status === 'active' && s.rule.kind === 'minutely' && t && t.avgMs > HEAVY_MS ? [{ s, every: s.rule.every, avgMs: t.avgMs }] : [];
    }).sort((a, b) => b.avgMs / b.every - a.avgMs / a.every);
  }

  private async checkHeavy(now: number): Promise<void> {
    const due = Number(this.store.getSetting(HEAVY_NEXT) ?? 0);
    if (due > now) return;
    this.store.setSetting(HEAVY_NEXT, String(nextRun(heavyRule(), now)));   // first: one list a week, whatever happens below
    if (!due) return;   // just installed: the first list comes on the next Monday
    const list = this.heavy(now);
    if (!list.length) return;
    const lines = await Promise.all(list.slice(0, HEAVY_SHOWN).map(async ({ s, avgMs }) =>
      `- **${this.store.getCommand(s.commandId)?.name ?? s.commandId}**：${describeRule(s.rule)}，平均每次 ${Math.round(avgMs / 1000)} 秒，创建人 ${(await this.deps.nameOf(s.creatorUnionId)) ?? '未知'}`));
    if (list.length > HEAVY_SHOWN) lines.push(`- 还有 ${list.length - HEAVY_SHOWN} 个没有列出`);
    await this.deps.notifyAdmins?.(infoCard('跑得久又频繁的定时任务', `下面 ${list.length} 个定时任务不到 1 小时跑一次，最近 7 天平均每次超过 ${HEAVY_MS / 1000} 秒，可能给数据库带来压力。请联系创建人，看能不能跑得少一些或查得少一些。\n${lines.join('\n')}\n\n只是提醒，任务没有暂停。`));
    this.store.audit(null, 'schedule.heavy', { ids: list.map(x => x.s.id) });
  }

  private dropBusyRetry(id: string): void {
    const w = this.busyRetry.get(id);
    if (w) { clearTimeout(w.timer); this.busyRetry.delete(id); }
  }

  private pause(s: ScheduleRow, reason: string): void {
    // A paused schedule starts its unreachable wait afresh when it runs again (resumed, or rebound elsewhere).
    this.unreachableSince.delete(s.id);
    this.store.updateSchedule(s.id, { status: 'paused', pauseReason: reason });
    this.store.audit(null, 'schedule.pause', { id: s.id, reason });
    this.pausedEvent(s, reason);
    log('schedule paused', s.id, reason);
  }

  /** Paused by Amber itself (not by a person): for triggers. */
  private pausedEvent(s: ScheduleRow, reason: string): void {
    const cmd = this.store.getCommand(s.commandId);
    emitEvent('schedule.paused', { scheduleId: s.id, commandId: s.commandId, name: cmd ? cmd.line ?? cmd.name : s.commandId, ...(cmd ? { appChatId: cmd.chatId } : {}), chatId: s.chatId, chatType: s.chatType, ownerUnionId: s.creatorUnionId, reason });
  }

  private async notifyCreator(s: ScheduleRow, title: string, message: string): Promise<void> {
    try { await this.deps.send({ unionId: s.creatorUnionId }, errorCard(title, message)); }
    catch (e: any) { log('notify creator failed', s.id, e?.response?.data?.code ?? e?.message); }
  }

  /** One execution. `manual` = 「立即运行」 from the list card (same rules, same identity). */
  async runOnce(queued: ScheduleRow, manual: boolean): Promise<void> {
    // The row as it is now: a due run can wait for a slot, and meanwhile the creator may have rebound the schedule to a
    // new version (11-09/11-10: the stale row still named the retired version and got paused as 「应用已下线」), or it
    // was paused or deleted. Only an active schedule runs on its own; 「立即运行」 keeps its rules.
    const s = this.store.getSchedule(queued.id);
    if (!s || (!manual && s.status !== 'active')) return;
    this.running.add(s.id);
    try {
      const cmd = this.store.getCommand(s.commandId);
      const name = cmd?.name ?? s.commandId;
      const ruleText = describeRule(s.rule);
      // The command must still be the reviewed version this schedule was confirmed for.
      if (!cmd || cmd.status !== 'active' || cmd.specHash !== s.specHash || !canSchedule(cmd.options)) {
        const why = !cmd || cmd.status !== 'active' ? '应用已下线' : !canSchedule(cmd.options) ? '应用执行前需要确认，不能定时' : '应用已更新为新版本，需要重新确认';
        this.pause(s, why);
        await this.notifyCreator(s, `定时任务已暂停：${name}`, `${why}。定时任务 ${s.id}（${ruleText}）已暂停，没有执行。如需继续，请让 agent 用新版本重新创建。`);
        return;
      }
      const caller: Caller = { unionId: s.creatorUnionId, openId: s.creatorOpenId ?? undefined, chatId: s.chatId, chatType: s.chatType, channel: 'schedule' };
      try { findVisible(this.store, caller, cmd.id); } catch {
        this.pause(s, '应用在这里已不可用');
        await this.notifyCreator(s, `定时任务已暂停：${name}`, `应用「${name}」在原来的会话里已不可用（可能被取消了全局），定时任务 ${s.id} 已暂停。`);
        return;
      }
      if (s.chatType === 'group') {
        const member = await this.deps.isMember(s.chatId, s.creatorUnionId);
        if (member === false) {
          this.pause(s, CREATOR_LEFT);
          // Only the creator can run their command (#4), so nobody in the group can take this over.
          await this.notifyCreator(s, `定时任务已暂停：${name}`, `你已不在这个群里，定时任务 ${s.id}（${ruleText}）已暂停。`);
          return;
        }
      }
      // Groups added by the creator: only while they are in them. Asked before the app runs, so it does not run for nobody.
      const { to, dropped } = await this.liveTargets(s);
      if (dropped.length || !to.length) {
        const names = (await this.groupNames(dropped)).join('、');
        this.store.setScheduleTargets(s.id, to);
        this.store.audit(null, 'schedule.targets', { id: s.id, removed: dropped, reason: 'creator_left' });
        if (!to.length) this.pause(s, NOWHERE);
        await this.notifyCreator(s, `${to.length ? '定时任务少发了几个群' : '定时任务已暂停'}：${name}`, `定时任务 ${s.id}（${ruleText}）${names ? `不再发送到：${names}。你已经不在群里，或者它变成了外部群。` : '没有执行。'}${to.length ? '其他地方照常发送。' : '\n\n没有其他要发送的地方，任务已暂停。请在网站上修改「发送到」后恢复。'}`);
        if (!to.length) return;
        s.targets = to;
      }
      let r, serverFault = false, thrown: unknown;
      try {
        r = await runCommand(this.store, cmd, s.args, caller, { city: () => this.deps.cityOf(s.creatorUnionId), signer: this.deps.signer }, { viaForm: true });
      } catch (e) {
        thrown = e;
        serverFault = e instanceof AmberError && SERVER_FAULTS.has(e.code);
        r = { ok: false, error: e instanceof AmberError ? e.message : (e as Error).message, runId: '', blocks: [], markdown: '', elapsedMs: 0, args: {} };
      }
      const tries = this.busyRetry.get(s.id)?.tries ?? 0;
      this.busyRetry.delete(s.id);
      // Too many runs at once: the app did not run. Not a failure (no fail count, no pause): wait and try again a few
      // times; then skip this run and tell the creator once. 「立即运行」 is told at once and not retried.
      if (!r.ok && isBusy(thrown, r.error)) {
        if (r.runId) this.store.setRunSchedule(r.runId, s.id);
        const now = Date.now();
        if (!manual && tries < BUSY_RETRIES) {
          this.store.updateSchedule(s.id, { lastRunId: r.runId || null, lastRunAt: now, lastStatus: 'busy_retry' });
          this.store.audit(null, 'schedule.busy_retry', { id: s.id, attempt: tries + 1, of: BUSY_RETRIES, inMs: this.busyRetryMs, error: r.error });
          log('schedule busy, retry later', s.id, tries + 1, r.error);
          const timer = setTimeout(() => {
            if (this.busyRetry.get(s.id)?.timer !== timer) return;
            void this.slot(s, () => this.runOnce(this.store.getSchedule(s.id) ?? s, false));
          }, this.busyRetryMs);
          timer.unref?.();
          this.busyRetry.set(s.id, { timer, tries: tries + 1 });
          return;
        }
        this.store.updateSchedule(s.id, { lastRunId: r.runId || null, lastRunAt: now, lastStatus: 'busy_skipped' });
        this.store.audit(null, 'schedule.busy_skipped', { id: s.id, tries, error: r.error });
        log('schedule busy, skipped', s.id, tries, r.error);
        await this.notifyCreator(s, `定时任务这次没有执行：${name}`, manual
          ? `定时任务 ${s.id}（${ruleText}）这次没有执行：${r.error}\n\n同时运行的应用已经满了，请稍后再点「立即运行」。不算这个任务失败。`
          : `定时任务 ${s.id}（${ruleText}）这次没有执行：同时运行的应用一直是满的，每隔 ${Math.round(this.busyRetryMs / 60_000)} 分钟排队重试了 ${tries} 次仍没轮到，这次跳过。\n\n原因：${r.error}\n\n不算这个任务失败，不会因此暂停，下次照常运行。如果经常这样，可以把定时时间和其他任务错开几分钟。`);
        return;
      }
      // Amber's own fault (10-22: lark-cli was being reinstalled): the app never ran, so it is no reason to pause the
      // schedule. The creator hears about it once, not every run, until a run gets past it.
      if (serverFault) {
        const first = manual || s.lastStatus !== 'server_error';   // someone pressed 「立即运行」: they hear why
        this.store.updateSchedule(s.id, { lastRunAt: Date.now(), lastStatus: 'server_error' });
        log('schedule server fault', s.id, r.error);
        if (first) await this.notifyCreator(s, `定时任务这次没有执行：${name}`, `定时任务 ${s.id}（${ruleText}）这次没有执行：${r.error}\n\n这是 Amber 服务端的问题，不算这个任务失败，不会因此暂停；恢复前不再重复通知。`);
        return;
      }
      if (r.runId) this.store.setRunSchedule(r.runId, s.id);
      // The job never reached the executor: the app did not run, so it is not the app failing (no fail count, no pause).
      // Quiet while it is short and the next run comes soon; one notice once it is not, then nothing until a run gets through.
      if (!r.ok && r.unreachable) {
        const now = Date.now();
        const since = this.unreachableSince.get(s.id) ?? now;
        this.unreachableSince.set(s.id, since);
        // Gone for a day: most likely not coming back (machine retired, key revoked). Stop instead of failing every run.
        if (now - since >= UNREACHABLE_PAUSE_MS) {
          this.unreachableSince.delete(s.id);
          this.store.updateSchedule(s.id, { lastRunId: r.runId || null, lastRunAt: now, lastStatus: 'unreachable_notified' });
          this.pause(s, UNREACHABLE_PAUSED);
          await this.notifyCreator(s, `定时任务已暂停：${name}`, `定时任务 ${s.id}（${ruleText}）的执行端已经超过 24 小时连不上，任务已暂停：${r.error}\n\n执行端恢复后，可以在定时任务列表里恢复这个任务。`);
          return;
        }
        const told = s.lastStatus === 'unreachable_notified';
        const next = this.store.getSchedule(s.id)?.nextRunAt ?? 0;
        const due = now - since >= UNREACHABLE_NOTIFY_MS || next - now > UNREACHABLE_NOTIFY_MS;
        this.store.updateSchedule(s.id, { lastRunId: r.runId || null, lastRunAt: now, lastStatus: told || due ? 'unreachable_notified' : 'unreachable' });
        log('schedule executor unreachable', s.id, r.error);
        if (manual || (due && !told)) {
          await this.notifyCreator(s, `定时任务这次没有执行：${name}`, `定时任务 ${s.id}（${ruleText}）这次没有执行：${r.error}\n\n执行端暂时连不上，不算这个任务失败，不会因此暂停；恢复后照常运行，期间不再重复通知。`);
        }
        return;
      }
      this.unreachableSince.delete(s.id);
      if (!r.ok) {
        const fails = s.failCount + 1;
        this.store.updateSchedule(s.id, { lastRunId: r.runId || null, lastRunAt: Date.now(), lastStatus: 'failed', failCount: fails });
        const stop = fails >= MAX_FAILS && !manual;
        if (stop) this.pause(s, `连续失败 ${fails} 次`);
        await this.notifyCreator(s, `定时任务失败：${name}`, `定时任务 ${s.id}（${ruleText}）执行失败：${r.error}${stop ? `\n\n已连续失败 ${fails} 次，任务已暂停。` : ''}`);
        // The script itself said it failed (non-zero exit): the chat sees it too, with what it printed, marked as failed
        // (12-11: reports that could not be made were invisible except to their creator).
        if (r.exitFailure) await this.deliver(s, name, ruleText, r, r.failedOutput ? [{ kind: 'markdown', text: r.failedOutput }] : [], { error: r.error ?? '' });
        return;
      }
      this.store.updateSchedule(s.id, { lastRunId: r.runId, lastRunAt: Date.now(), lastStatus: r.markdown.trim() ? 'ok' : 'ok_silent', failCount: 0 });
      // No output = nothing to say (monitoring scripts print only when something is wrong).
      if (!r.markdown.trim()) return;
      await this.deliver(s, name, ruleText, r, r.blocks);
    } finally {
      this.running.delete(s.id);
    }
  }

  /** Posts a run's output where the schedule reports, and privately to each person it @s. */
  private async deliver(s: ScheduleRow, name: string, ruleText: string, r: { runId: string; elapsedMs: number }, blocks: Block[], failed?: { error: string }): Promise<void> {
    const to = s.targets ?? [HOME], missed: string[] = [];
    // Who was @ed, once each however many of the groups they are in: the card and group they are told of.
    const told = new Map<string, { card: object; chatId: string }>();
    for (const t of to) {
      const home = t === HOME, chatId = home ? s.chatId : t, chatType = home ? s.chatType : 'group';
      // An @ is looked up in the group the card goes to: only its own members.
      const mentions = await this.deps.mentionsFor(chatId, chatType, blocks);
      const card = scheduleResultCard(name, s.creatorOpenId ?? undefined, blocks, r.runId, r.elapsedMs, s.id, ruleText, mentions, failed);
      for (const p of mentions?.people() ?? []) if (!told.has(p)) told.set(p, { card, chatId });
      try {
        await this.deps.send(!home ? { chatId } : s.chatType === 'p2p' ? { unionId: s.creatorUnionId } : s.replyTo ? { replyTo: s.replyTo, inThread: s.inThread } : { chatId: s.chatId }, card);
      } catch (e: any) {
        missed.push(t);
        log('schedule result delivery failed', s.id, chatId, e?.response?.data?.code ?? e?.message);
      }
    }
    if (missed.length && !failed) this.store.updateSchedule(s.id, { lastStatus: missed.length < to.length ? 'delivery_partial' : 'delivery_failed' });
    if (s.targets) {
      this.store.audit(null, 'schedule.deliver', { id: s.id, runId: r.runId, to, ...(missed.length ? { failed: missed } : {}) });
      // Told once, not on every run, until all of them got it again.
      if (missed.length && !DELIVERY_FAULTS.has(s.lastStatus ?? '')) await this.notifyCreator(s, `定时任务的结果没有发到所有群：${name}`,
        `定时任务 ${s.id}（${ruleText}）已执行，但没有发到：${(await this.groupNames(missed, s)).join('、')}。${missed.length < to.length ? '其他地方已发送。' : ''}\n\n请检查 Amber 机器人是否还在群里、群里是否允许它发言。恢复前不再重复通知。`);
    }
    // Each person the result @s (a group member, by the rules of the @ itself) also gets it privately: an alert @ing
    // someone in a busy group is easy to miss. Bots are woken by the @ in the group and get nothing more.
    if (told.size) {
      const sent: string[] = [], notSent: string[] = [];
      for (const [openId, x] of told) {
        try { await this.deps.send({ openId }, scheduleMentionedCard(x.card, await this.deps.chatName?.(x.chatId).catch(() => undefined))); sent.push(openId); }
        catch (e: any) { notSent.push(openId); log('schedule mention dm failed', s.id, openId, e?.response?.data?.code ?? e?.message); }
      }
      this.store.audit(null, 'schedule.mention_dm', { id: s.id, runId: r.runId, sent, ...(notSent.length ? { failed: notSent } : {}) });
    }
  }

  /** The targets of a schedule that still hold: its own chat, and the groups its creator is (as far as Amber can tell) still in. */
  private async liveTargets(s: ScheduleRow): Promise<{ to: string[]; dropped: string[] }> {
    const to = s.targets ?? [HOME], others = to.filter(t => t !== HOME);
    if (!others.length) return { to, dropped: [] };
    const outside = new Set((await this.groups()).filter(g => g.external).map(g => g.chatId));
    const gone = new Set<string>();
    await Promise.all(others.map(async t => { if (outside.has(t) || await this.deps.isMember(t, s.creatorUnionId) === false) gone.add(t); }));
    return { to: to.filter(t => !gone.has(t)), dropped: [...gone] };
  }

  private async groups(): Promise<{ chatId: string; name: string; external?: boolean }[]> { return (await this.deps.botGroups?.().catch(() => [])) ?? []; }

  private groupNames(ids: string[], s?: ScheduleRow): Promise<string[]> {
    return Promise.all(ids.map(async t => t === HOME && s?.chatType === 'p2p' ? '你和 Amber 的私聊' : `「${(await this.deps.chatName?.(t === HOME && s ? s.chatId : t).catch(() => undefined)) ?? '（没有取到群名）'}」`));
  }

  /** The groups a person may have results sent to: Amber and they are both in it, and nobody from outside the company. */
  async groupsFor(unionId: string): Promise<{ chatId: string; name: string }[]> {
    const all = (await this.groups()).filter(g => !g.external);
    const inIt = await Promise.all(all.map(g => this.deps.isMember(g.chatId, unionId)));
    return all.filter((_, i) => inIt[i] === true).map(g => ({ chatId: g.chatId, name: g.name || g.chatId }));
  }

  /** What someone chose as targets, checked for them; null = the schedule's own chat only (kept as it always was). */
  private async checkTargets(to: string[], unionId: string, homeChat: string): Promise<string[] | null> {
    const list = [...new Set(to.map(t => t === homeChat ? HOME : t))].sort((a, b) => Number(b === HOME) - Number(a === HOME));
    if (!list.length) throw new AmberError('bad_target', '至少选一个发送的地方');
    if (list.length > MAX_TARGETS) throw new AmberError('bad_target', `最多发送到 ${MAX_TARGETS} 个群`);
    const others = list.filter(t => t !== HOME);
    if (!others.length) return null;
    const may = new Set((await this.groupsFor(unionId)).map(g => g.chatId)), bad = others.filter(t => !may.has(t));
    if (bad.length) throw new AmberError('bad_target', '有的群不能选：要你和 Amber 机器人都在群里，而且不是外部群。请重新选择');
    return list;
  }

  /** For whoever takes over a schedule: its targets, less the groups they may not send to; its own chat when none is left. */
  async keepTargets(s: ScheduleRow, unionId: string): Promise<string[] | undefined> {
    if (!s.targets) return undefined;
    const may = new Set((await this.groupsFor(unionId)).map(g => g.chatId)), to = s.targets.filter(t => t === HOME || may.has(t));
    return to.length ? to : undefined;
  }

  /** Changes where results go. They are read with the creator's access: the creator decides, not an admin. */
  async setTargets(s: ScheduleRow, to: string[], actor: string): Promise<void> {
    if (s.creatorUnionId !== actor) throw new AmberError('forbidden', '只有定时任务的创建人可以修改发送到哪里');
    const targets = await this.checkTargets(to, actor, s.chatId);
    this.store.setScheduleTargets(s.id, targets);
    this.store.audit(actor, 'schedule.targets', { id: s.id, to: targets ?? [HOME], before: s.targets ?? [HOME] });
  }

  /** Called when a person confirms a "schedule" request. The clicker becomes the creator. */
  async createFromRequest(req: RequestRow, clicker: Caller): Promise<ScheduleRow> {
    const cmd = this.store.getCommand(req.commandId ?? '');
    if (!cmd || cmd.status !== 'active' || cmd.specHash !== req.specHash) throw new AmberError('changed', '应用在请求之后已变更或下线，请让 agent 重新发起');
    return this.create({ cmd, chatId: req.chatId, chatType: req.chatType, replyTo: req.replyTo, inThread: req.inThread, creator: clicker,
      args: req.args, rule: req.rule, requestedBy: req.requestedBy, via: { requestId: req.id } });
  }

  /** Creates a schedule for `creator` (a person identified by Feishu: a card click or a website session). */
  async create(o: { cmd: CommandRow; chatId: string; chatType: 'group' | 'p2p'; replyTo: string | null; inThread: boolean; creator: Caller; args: Record<string, string>; rule: unknown; to?: string[]; requestedBy: string; via: Record<string, unknown> }): Promise<ScheduleRow> {
    const { cmd, creator } = o;
    if (cmd.status !== 'active' || computeSpecHash(cmd) !== cmd.specHash) throw new AmberError('changed', '应用未生效或与审核版本不一致');
    if (!canSchedule(cmd.options)) throw new AmberError('not_schedulable', `这个应用${NOT_SCHEDULABLE}`);
    findVisible(this.store, { ...creator, chatId: o.chatId, chatType: o.chatType }, cmd.id);
    if (this.store.schedulesInChat(o.chatId).length >= MAX_PER_CHAT) throw new AmberError('too_many', `这里已有 ${MAX_PER_CHAT} 个定时任务，请先删除一些`);
    const rule = validateRule(o.rule);
    // Validate now with the creator's facts; the stored args are what every run will use.
    await validateArgs(runParams(cmd.params), o.args, { city: () => this.deps.cityOf(creator.unionId) });
    const unset = missingConfig(this.store, cmd);
    if (unset.length) throw new AmberError('missing_config', missingConfigMessage(unset));
    const targets = o.to ? await this.checkTargets(o.to, creator.unionId, o.chatId) : null;
    const s = this.store.insertSchedule({
      commandId: cmd.id, specHash: cmd.specHash, chatId: o.chatId, chatType: o.chatType, replyTo: o.replyTo, inThread: o.inThread,
      creatorUnionId: creator.unionId, creatorOpenId: creator.openId ?? null, args: o.args, rule, nextRunAt: nextRun(rule, Date.now()), requestedBy: o.requestedBy, targets,
    });
    this.store.audit(creator.unionId, 'schedule.create', { id: s.id, commandId: cmd.id, specHash: cmd.specHash, rule, args: o.args, ...(targets ? { to: targets } : {}), ...o.via });
    log('schedule created', s.id, cmd.name, describeRule(rule));
    return s;
  }

  /** A command got a new version: pause its schedules and ask each creator to confirm (D38). A self-use version
   *  (live without review, for its creator only) carries its creator's own schedules over at once: they would only
   *  confirm what they themselves just made live (12-11, 康志平's list #13). */
  async onCommandReplaced(prev: CommandRow, next: CommandRow): Promise<void> {
    for (const s of this.store.schedulesOfCommand(prev.id)) {
      const same = next.specHash === prev.specHash;   // the very same definition, now reviewed: nothing to confirm
      if ((next.selfApproved || same) && s.creatorUnionId === next.ownerUnionId && canSchedule(next.options)) {
        try {
          this.rebind(s, next.id, { unionId: s.creatorUnionId, chatId: s.chatId, chatType: s.chatType, channel: 'schedule' }, { auto: true });
          if (same && !next.selfApproved) continue;
          const n = this.store.getSchedule(s.id)!;
          // Good news, not an error: a plain notice (12-11: the error card showed it with ❌ and a 返回 button).
          await this.deps.send({ unionId: s.creatorUnionId }, infoCard(`定时任务已自动换绑：${next.name}`, `你把应用「${next.name}」更新到了新版本 ${next.specHash.slice(0, 8)}（仅自己用），定时任务 ${s.id}（${describeRule(s.rule)}）已自动改用新版本，参数和时间不变${n.status === 'active' ? `，下次 ${formatAt(n.nextRunAt, n.rule.tz)}` : '（任务仍是暂停状态）'}。`)).catch((e: any) => log('notify creator failed', s.id, e?.response?.data?.code ?? e?.message));
          continue;
        } catch (e) { log('auto rebind failed, asking the creator', s.id, (e as Error).message); }
      }
      this.store.updateSchedule(s.id, { status: 'paused', pauseReason: '应用已更新为新版本，等待确认换绑' });
      this.store.audit(null, 'schedule.pause', { id: s.id, reason: 'command_replaced', old: prev.id, new: next.id });
      this.pausedEvent(s, '应用已更新为新版本，等待确认换绑');
      try {
        await this.deps.send({ unionId: s.creatorUnionId }, rebindCard({ scheduleId: s.id, name: next.name, ruleText: describeRule(s.rule), oldHash: prev.specHash, newId: next.id, newHash: next.specHash, stillSchedulable: canSchedule(next.options) }));
      } catch (e: any) { log('rebind card failed', s.id, e?.response?.data?.code ?? e?.message); }
    }
  }

  /** A command was taken offline: pause its schedules and tell each creator. */
  async onCommandRetired(c: CommandRow, by: string): Promise<number> {
    const list = this.store.schedulesOfCommand(c.id);
    for (const s of list) {
      if (s.status === 'active') this.pause(s, '应用已下线');
      await this.notifyCreator(s, `定时任务已暂停：${c.name}`, `应用「${c.name}」已被${by}下线，定时任务 ${s.id}（${describeRule(s.rule)}）已暂停。`);
    }
    return list.length;
  }

  /** Creator confirmed: run the schedule on the new version from now on. Same args, same time rule. */
  rebind(s: ScheduleRow, newId: string, actor: Caller, o: { auto?: boolean } = {}): object {
    // It decides what runs under the creator's name from now on: the creator only, not an admin (#4).
    if (s.creatorUnionId !== actor.unionId) throw new AmberError('forbidden', '只有定时任务的创建人可以换绑');
    const next = this.store.getCommand(newId);
    if (!next || next.status !== 'active') throw new AmberError('changed', '新版本已不可用');
    // Only to a newer version of the same command (same chat and name), never to another command.
    const prev = this.store.getCommand(s.commandId);
    if (!prev || prev.chatId !== next.chatId || prev.line !== next.line) throw new AmberError('forbidden', '只能换绑到同一个应用的新版本');
    if (!canSchedule(next.options)) throw new AmberError('not_schedulable', '新版本执行前需要确认，不能定时');
    // The creator must still be allowed to use it where the schedule lives.
    findVisible(this.store, { unionId: s.creatorUnionId, chatId: s.chatId, chatType: s.chatType, channel: 'schedule' }, next.id);
    this.store.rebindSchedule(s.id, next.id, next.specHash);
    this.unreachableSince.delete(s.id);
    // Automatic: a schedule someone paused stays paused; it only moves to the new version.
    if (!o.auto || s.status === 'active') this.store.updateSchedule(s.id, { status: 'active', pauseReason: null, failCount: 0, nextRunAt: nextRun(s.rule, Date.now()) });
    this.store.audit(o.auto ? null : actor.unionId, o.auto ? 'schedule.auto_rebind' : 'schedule.rebind', { id: s.id, from: s.commandId, to: next.id, specHash: next.specHash });
    const n = this.store.getSchedule(s.id)!;
    return closedCard(`已换绑到新版本：${next.name}`, 'green', `定时任务 ${s.id}：${describeRule(n.rule)}，下次 ${formatAt(n.nextRunAt, n.rule.tz)}，现在运行新版本 ${next.specHash.slice(0, 8)}。`);
  }

  canManage(s: ScheduleRow, unionId: string): boolean {
    return s.creatorUnionId === unionId || this.deps.isAdmin(unionId);
  }

  resume(s: ScheduleRow, actor: string): ScheduleRow {
    if (s.targets && !s.targets.length) throw new AmberError('bad_target', `${NOWHERE}，请先修改「发送到」`);
    const cmd = this.store.getCommand(s.commandId);
    if (!cmd || cmd.status !== 'active' || cmd.specHash !== s.specHash) throw new AmberError('changed', '应用已下线或已更新，不能恢复；请让 agent 用新版本重新创建');
    this.unreachableSince.delete(s.id);
    this.store.updateSchedule(s.id, { status: 'active', pauseReason: null, failCount: 0, nextRunAt: nextRun(s.rule, Date.now()) });
    this.store.audit(actor, 'schedule.resume', { id: s.id });
    return this.store.getSchedule(s.id)!;
  }

  remove(s: ScheduleRow, actor: string): void {
    this.store.updateSchedule(s.id, { status: 'deleted' });
    this.store.audit(actor, 'schedule.delete', { id: s.id });
  }

  pauseBy(s: ScheduleRow, actor: string, reason: string): void {
    this.store.updateSchedule(s.id, { status: 'paused', pauseReason: reason });
    this.store.audit(actor, 'schedule.pause', { id: s.id, reason });
  }

  view(s: ScheduleRow, viewer?: string): ScheduleView & { command: string; args: Record<string, string>; rule: Rule; nextRunAt: number; lastStatus: string | null; lastRunId: string | null } {
    const cmd = this.store.getCommand(s.commandId);
    const last = s.lastRunAt ? `上次 ${formatAt(s.lastRunAt, s.rule.tz)} ${({ ok: '成功', ok_silent: '成功（无输出）', failed: '失败', missed: '错过（Amber 未运行）', skipped_overlap: '跳过（上次未结束）', busy_retry: '排队中（同时运行的应用已满，稍后重试）', busy_skipped: '跳过（同时运行的应用一直是满的）', delivery_failed: '结果发送失败', delivery_partial: '成功，但有的群没发到', server_error: '未执行（Amber 服务端问题）', unreachable: '未执行（执行端暂时连不上）', unreachable_notified: '未执行（执行端连不上）' } as Record<string, string>)[s.lastStatus ?? ''] ?? ''}` : '还没运行过';
    return {
      id: s.id, name: cmd?.name ?? s.commandId, command: cmd?.name ?? s.commandId, ruleText: describeRule(s.rule), nextText: formatAt(s.nextRunAt, s.rule.tz),
      status: s.status, pauseReason: s.pauseReason, creatorOpenId: s.creatorOpenId, lastText: last, canManage: viewer ? this.canManage(s, viewer) : false, mine: !!viewer && viewer === s.creatorUnionId,
      args: s.args, rule: s.rule, nextRunAt: s.nextRunAt, lastStatus: s.lastStatus, lastRunId: s.lastRunId,
    };
  }

  listCard(rows: ScheduleRow[], viewer: string, scopeLabel: string): object {
    return scheduleListCard(rows.map(s => this.view(s, viewer)), scopeLabel);
  }
}
