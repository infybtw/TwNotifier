import { randomUUID } from "node:crypto";
import * as config from "../config";
import * as db from "../database/db";
import logger from "../logger";
import {
  addKickSubscriptionDetailed,
  addTwitchSubscriptionDetailed,
  deleteKickSubscriptionDetailed,
  deleteTwitchSubscriptionDetailed,
  ensureTwitchShardDisabledDetailed,
  getEventSubList,
  getKickSubscriptions,
  type KickSubscription,
  type ProviderSubscriptionActionResult,
} from "../provider_subscriptions";
import { ServiceError } from "./errors";

const log = logger.getSubLogger({ name: "services:infra-jobs" });

const RESUBSCRIBE_DELAY_MS = 2_500;
const DEFAULT_RATE_LIMIT_DELAY_MS = 10_000;
const MAX_RATE_LIMIT_RETRIES = 5;
const MAX_ISSUES = 50;

export type InfraJobTarget = "eventsub" | "webhook";
export type InfraJobAction = "reload" | "disconnect" | "cleanup";
export type InfraJobStatus = "running" | "completed" | "failed";
export type InfraJobPhase =
  | "loading"
  | "deleting"
  | "waiting"
  | "subscribing_online"
  | "subscribing_offline"
  | "subscribing_updates"
  | "subscribing_shard"
  | "subscribing_kick"
  | "verifying";

export interface InfraJobPhaseProgress {
  phase: InfraJobPhase;
  current: number;
  total: number;
  status: "running" | "completed";
  errors: number;
  rateLimits: number;
}

export interface InfraJobRateLimit {
  phase: InfraJobPhase;
  item: string;
  status: number;
  message: string;
  attempt: number;
  maxAttempts: number;
  retryAfterMs: number;
  until: string;
}

export interface InfraJobIssue {
  id: number;
  kind: "error" | "rate_limit";
  phase: InfraJobPhase;
  item: string;
  status: number;
  message: string;
  at: string;
}

export interface InfraJobResult {
  before?: number;
  after?: number;
  deleted?: number;
  total?: number;
  removed?: number;
  remaining?: number;
}

export interface InfraJobSnapshot {
  id: string;
  target: InfraJobTarget;
  action: InfraJobAction;
  status: InfraJobStatus;
  startedAt: string;
  finishedAt: string | null;
  phase: InfraJobPhase;
  current: number;
  total: number;
  phases: InfraJobPhaseProgress[];
  errorCount: number;
  rateLimitCount: number;
  activeRateLimit: InfraJobRateLimit | null;
  issues: InfraJobIssue[];
  result: InfraJobResult | null;
  fatalError: string | null;
}

export interface InfraJobsDeps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  resubscribeDelayMs: number;
  maxRateLimitRetries: number;
  twitchTransport: () => string;
  getEventSubList: () => Promise<TwitchEventSubSubscription[]>;
  deleteTwitchSub: (id: string) => Promise<ProviderSubscriptionActionResult>;
  addTwitchSub: (
    type: "stream.online" | "stream.offline" | "channel.update",
    channelId: number,
    channelName: string,
  ) => Promise<ProviderSubscriptionActionResult>;
  ensureShardDisabled: () => Promise<ProviderSubscriptionActionResult>;
  getKickSubs: () => Promise<KickSubscription[]>;
  deleteKickSub: (id: string) => Promise<ProviderSubscriptionActionResult>;
  addKickSub: (channelId: number) => Promise<ProviderSubscriptionActionResult>;
  getChannelsWithFollowers: (platform: "twitch" | "kick") => Promise<Array<{ channel_id: number; channel_name: string }>>;
  getChannelFollowers: (channelId: number, platform: "twitch" | "kick") => Promise<unknown[]>;
}

const defaultDeps: InfraJobsDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  resubscribeDelayMs: RESUBSCRIBE_DELAY_MS,
  maxRateLimitRetries: MAX_RATE_LIMIT_RETRIES,
  twitchTransport: () => config.TWITCH_EVENT_TRANSPORT || "websocket",
  getEventSubList,
  deleteTwitchSub: deleteTwitchSubscriptionDetailed,
  addTwitchSub: addTwitchSubscriptionDetailed,
  ensureShardDisabled: ensureTwitchShardDisabledDetailed,
  getKickSubs: getKickSubscriptions,
  deleteKickSub: deleteKickSubscriptionDetailed,
  addKickSub: addKickSubscriptionDetailed,
  getChannelsWithFollowers: (platform) => db.getChannelsWithFollowersByPlatform(platform),
  getChannelFollowers: (channelId, platform) => db.getChannelFollowersByChannelIdAndPlatform(channelId, platform),
};

interface InternalJob extends InfraJobSnapshot {
  nextIssueId: number;
}

function cloneSnapshot(job: InternalJob): InfraJobSnapshot {
  return {
    id: job.id,
    target: job.target,
    action: job.action,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    phase: job.phase,
    current: job.current,
    total: job.total,
    phases: job.phases.map((p) => ({ ...p })),
    errorCount: job.errorCount,
    rateLimitCount: job.rateLimitCount,
    activeRateLimit: job.activeRateLimit ? { ...job.activeRateLimit } : null,
    issues: job.issues.map((i) => ({ ...i })),
    result: job.result ? { ...job.result } : null,
    fatalError: job.fatalError,
  };
}

function isSuccessStatus(status: number, successCodes: readonly number[]): boolean {
  return successCodes.includes(status);
}

export function createInfraJobManager(overrides: Partial<InfraJobsDeps> = {}) {
  const deps: InfraJobsDeps = { ...defaultDeps, ...overrides };
  const jobsById = new Map<string, InternalJob>();
  const latestByTarget: Record<InfraJobTarget, InternalJob | null> = {
    eventsub: null,
    webhook: null,
  };

  function getActiveJobs(): { eventsub: InfraJobSnapshot | null; webhook: InfraJobSnapshot | null } {
    return {
      eventsub: latestByTarget.eventsub ? cloneSnapshot(latestByTarget.eventsub) : null,
      webhook: latestByTarget.webhook ? cloneSnapshot(latestByTarget.webhook) : null,
    };
  }

  function getJob(id: string): InfraJobSnapshot | null {
    const job = jobsById.get(id);
    return job ? cloneSnapshot(job) : null;
  }

  function startPhase(job: InternalJob, phase: InfraJobPhase, total: number): InfraJobPhaseProgress {
    job.phase = phase;
    job.current = 0;
    job.total = total;
    const entry: InfraJobPhaseProgress = {
      phase,
      current: 0,
      total,
      status: "running",
      errors: 0,
      rateLimits: 0,
    };
    job.phases.push(entry);
    return entry;
  }

  function finishPhase(phaseProgress: InfraJobPhaseProgress): void {
    phaseProgress.status = "completed";
  }

  function pushIssue(
    job: InternalJob,
    kind: "error" | "rate_limit",
    phase: InfraJobPhase,
    item: string,
    status: number,
    message: string,
  ): void {
    const issue: InfraJobIssue = {
      id: job.nextIssueId++,
      kind,
      phase,
      item,
      status,
      message,
      at: new Date(deps.now()).toISOString(),
    };
    job.issues.push(issue);
    if (job.issues.length > MAX_ISSUES) {
      job.issues.splice(0, job.issues.length - MAX_ISSUES);
    }
  }

  async function executeItem(
    job: InternalJob,
    phaseProgress: InfraJobPhaseProgress,
    itemLabel: string,
    successCodes: readonly number[],
    run: () => Promise<ProviderSubscriptionActionResult>,
  ): Promise<boolean> {
    const maxAttempts = deps.maxRateLimitRetries;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let result: ProviderSubscriptionActionResult;
      try {
        result = await run();
      } catch (err) {
        result = { status: 0, error: err instanceof Error ? err.message : String(err) };
      }

      if (isSuccessStatus(result.status, successCodes)) {
        job.activeRateLimit = null;
        return true;
      }

      if (result.status === 429) {
        const retryAfterMs = Math.max(1_000, result.retryAfterMs ?? DEFAULT_RATE_LIMIT_DELAY_MS);
        const message = result.error || "Rate limit exceeded";
        job.rateLimitCount++;
        phaseProgress.rateLimits++;
        pushIssue(job, "rate_limit", phaseProgress.phase, itemLabel, 429, message);

        if (attempt < maxAttempts) {
          job.activeRateLimit = {
            phase: phaseProgress.phase,
            item: itemLabel,
            status: 429,
            message,
            attempt,
            maxAttempts,
            retryAfterMs,
            until: new Date(deps.now() + retryAfterMs).toISOString(),
          };
          await deps.sleep(retryAfterMs);
          job.activeRateLimit = null;
          continue;
        }

        job.activeRateLimit = null;
        job.errorCount++;
        phaseProgress.errors++;
        pushIssue(
          job,
          "error",
          phaseProgress.phase,
          itemLabel,
          429,
          `${message} (after ${maxAttempts} attempts)`,
        );
        return false;
      }

      job.activeRateLimit = null;
      job.errorCount++;
      phaseProgress.errors++;
      pushIssue(
        job,
        "error",
        phaseProgress.phase,
        itemLabel,
        result.status,
        result.error || `HTTP ${result.status}`,
      );
      return false;
    }

    job.activeRateLimit = null;
    return false;
  }

  async function runTwitchReload(job: InternalJob, adminId: number): Promise<InfraJobResult> {
    job.phase = "loading";
    const subs = await deps.getEventSubList();
    const channels = await deps.getChannelsWithFollowers("twitch");

    const delPhase = startPhase(job, "deleting", subs.length);
    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i];
      const label = sub.condition.broadcaster_user_id
        ? `${sub.type} (${sub.condition.broadcaster_user_id})`
        : `${sub.type} (${sub.id.slice(0, 8)})`;
      await executeItem(job, delPhase, label, [204, 404], () => deps.deleteTwitchSub(sub.id));
      delPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(delPhase);

    job.phase = "waiting";
    job.current = 0;
    job.total = 0;
    if (deps.resubscribeDelayMs > 0) {
      await deps.sleep(deps.resubscribeDelayMs);
    }

    const subscribePhases: Array<{
      phase: InfraJobPhase;
      type: "stream.online" | "stream.offline" | "channel.update";
    }> = [
      { phase: "subscribing_online", type: "stream.online" },
      { phase: "subscribing_offline", type: "stream.offline" },
      { phase: "subscribing_updates", type: "channel.update" },
    ];

    for (const { phase, type } of subscribePhases) {
      const phaseProgress = startPhase(job, phase, channels.length);
      for (let i = 0; i < channels.length; i++) {
        const ch = channels[i];
        const label = ch.channel_name || String(ch.channel_id);
        await executeItem(job, phaseProgress, label, [202, 409], () =>
          deps.addTwitchSub(type, ch.channel_id, ch.channel_name),
        );
        phaseProgress.current = i + 1;
        job.current = i + 1;
      }
      finishPhase(phaseProgress);
    }

    if (deps.twitchTransport() === "conduit") {
      const shardPhase = startPhase(job, "subscribing_shard", 1);
      await executeItem(job, shardPhase, "conduit.shard.disabled", [202, 409], () =>
        deps.ensureShardDisabled(),
      );
      shardPhase.current = 1;
      job.current = 1;
      finishPhase(shardPhase);
    }

    job.phase = "verifying";
    job.current = 0;
    job.total = 0;
    const after = (await deps.getEventSubList()).length;
    log.warn("EventSub reloaded via web admin", {
      admin_id: adminId,
      before: subs.length,
      after,
      errors: job.errorCount,
      rate_limits: job.rateLimitCount,
    });
    return { before: subs.length, after };
  }

  async function runTwitchDisconnect(job: InternalJob, adminId: number): Promise<InfraJobResult> {
    job.phase = "loading";
    const subs = await deps.getEventSubList();

    const delPhase = startPhase(job, "deleting", subs.length);
    let deleted = 0;
    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i];
      const label = sub.condition.broadcaster_user_id
        ? `${sub.type} (${sub.condition.broadcaster_user_id})`
        : `${sub.type} (${sub.id.slice(0, 8)})`;
      if (await executeItem(job, delPhase, label, [204, 404], () => deps.deleteTwitchSub(sub.id))) {
        deleted++;
      }
      delPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(delPhase);

    log.warn("EventSub disconnected via web admin", {
      admin_id: adminId,
      deleted,
      errors: job.errorCount,
      rate_limits: job.rateLimitCount,
    });
    return { deleted };
  }

  async function runTwitchCleanup(job: InternalJob, adminId: number): Promise<InfraJobResult> {
    job.phase = "loading";
    const subs = await deps.getEventSubList();
    const orphaned: TwitchEventSubSubscription[] = [];
    for (const sub of subs) {
      const channelId = sub.condition.broadcaster_user_id;
      if (!channelId) continue;
      const follows = await deps.getChannelFollowers(Number(channelId), "twitch");
      if (follows.length === 0) orphaned.push(sub);
    }

    const delPhase = startPhase(job, "deleting", orphaned.length);
    let removed = 0;
    for (let i = 0; i < orphaned.length; i++) {
      const sub = orphaned[i];
      const label = `${sub.type} (${sub.condition.broadcaster_user_id ?? sub.id.slice(0, 8)})`;
      if (await executeItem(job, delPhase, label, [204, 404], () => deps.deleteTwitchSub(sub.id))) {
        removed++;
      }
      delPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(delPhase);

    log.warn("EventSub cleanup via web admin", {
      admin_id: adminId,
      total: subs.length,
      removed,
      errors: job.errorCount,
      rate_limits: job.rateLimitCount,
    });
    return { total: subs.length, removed, remaining: subs.length - removed };
  }

  async function runKickReload(job: InternalJob, adminId: number): Promise<InfraJobResult> {
    job.phase = "loading";
    const subs = await deps.getKickSubs();
    const channels = await deps.getChannelsWithFollowers("kick");

    const delPhase = startPhase(job, "deleting", subs.length);
    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i];
      const label = `${sub.event} (${sub.broadcaster_user_id})`;
      await executeItem(job, delPhase, label, [204, 404], () => deps.deleteKickSub(sub.id));
      delPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(delPhase);

    job.phase = "waiting";
    job.current = 0;
    job.total = 0;
    if (deps.resubscribeDelayMs > 0) {
      await deps.sleep(deps.resubscribeDelayMs);
    }

    const subPhase = startPhase(job, "subscribing_kick", channels.length);
    for (let i = 0; i < channels.length; i++) {
      const ch = channels[i];
      const label = ch.channel_name || String(ch.channel_id);
      await executeItem(job, subPhase, label, [202, 409], () => deps.addKickSub(ch.channel_id));
      subPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(subPhase);

    job.phase = "verifying";
    job.current = 0;
    job.total = 0;
    const after = (await deps.getKickSubs()).length;
    log.warn("Kick webhooks reloaded via web admin", {
      admin_id: adminId,
      before: subs.length,
      after,
      errors: job.errorCount,
      rate_limits: job.rateLimitCount,
    });
    return { before: subs.length, after };
  }

  async function runKickDisconnect(job: InternalJob, adminId: number): Promise<InfraJobResult> {
    job.phase = "loading";
    const subs = await deps.getKickSubs();

    const delPhase = startPhase(job, "deleting", subs.length);
    let deleted = 0;
    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i];
      const label = `${sub.event} (${sub.broadcaster_user_id})`;
      if (await executeItem(job, delPhase, label, [204, 404], () => deps.deleteKickSub(sub.id))) {
        deleted++;
      }
      delPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(delPhase);

    log.warn("Kick webhooks disconnected via web admin", {
      admin_id: adminId,
      deleted,
      errors: job.errorCount,
      rate_limits: job.rateLimitCount,
    });
    return { deleted };
  }

  async function runKickCleanup(job: InternalJob, adminId: number): Promise<InfraJobResult> {
    job.phase = "loading";
    const subs = await deps.getKickSubs();
    const orphaned: KickSubscription[] = [];
    for (const sub of subs) {
      const follows = await deps.getChannelFollowers(Number(sub.broadcaster_user_id), "kick");
      if (follows.length === 0) orphaned.push(sub);
    }

    const delPhase = startPhase(job, "deleting", orphaned.length);
    let removed = 0;
    for (let i = 0; i < orphaned.length; i++) {
      const sub = orphaned[i];
      const label = `${sub.event} (${sub.broadcaster_user_id})`;
      if (await executeItem(job, delPhase, label, [204, 404], () => deps.deleteKickSub(sub.id))) {
        removed++;
      }
      delPhase.current = i + 1;
      job.current = i + 1;
    }
    finishPhase(delPhase);

    log.warn("Kick webhook cleanup via web admin", {
      admin_id: adminId,
      total: subs.length,
      removed,
      errors: job.errorCount,
      rate_limits: job.rateLimitCount,
    });
    return { total: subs.length, removed, remaining: subs.length - removed };
  }

  function startJob(target: InfraJobTarget, action: InfraJobAction, adminId: number): InfraJobSnapshot {
    const existing = latestByTarget[target];
    if (existing && existing.status === "running") {
      if (existing.action === action) {
        return cloneSnapshot(existing);
      }
      throw new ServiceError("INVALID_INPUT", `Another ${target} job is already running`);
    }

    const job: InternalJob = {
      id: randomUUID(),
      target,
      action,
      status: "running",
      startedAt: new Date(deps.now()).toISOString(),
      finishedAt: null,
      phase: "loading",
      current: 0,
      total: 0,
      phases: [],
      errorCount: 0,
      rateLimitCount: 0,
      activeRateLimit: null,
      issues: [],
      result: null,
      fatalError: null,
      nextIssueId: 1,
    };

    jobsById.set(job.id, job);
    latestByTarget[target] = job;

    // Keep map bounded to recent jobs
    if (jobsById.size > 20) {
      const oldestKey = jobsById.keys().next().value;
      if (oldestKey && oldestKey !== latestByTarget.eventsub?.id && oldestKey !== latestByTarget.webhook?.id) {
        jobsById.delete(oldestKey);
      }
    }

    const runner = async () => {
      try {
        let result: InfraJobResult;
        if (target === "eventsub") {
          if (action === "reload") result = await runTwitchReload(job, adminId);
          else if (action === "disconnect") result = await runTwitchDisconnect(job, adminId);
          else result = await runTwitchCleanup(job, adminId);
        } else {
          if (action === "reload") result = await runKickReload(job, adminId);
          else if (action === "disconnect") result = await runKickDisconnect(job, adminId);
          else result = await runKickCleanup(job, adminId);
        }
        job.result = result;
        job.status = "completed";
        job.activeRateLimit = null;
        job.finishedAt = new Date(deps.now()).toISOString();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error("infra job failed", { job_id: job.id, target, action, error_message: message });
        job.fatalError = message;
        job.status = "failed";
        job.activeRateLimit = null;
        job.finishedAt = new Date(deps.now()).toISOString();
      }
    };

    void runner();
    return cloneSnapshot(job);
  }

  return {
    startJob,
    getJob,
    getActiveJobs,
  };
}

export const infraJobs = createInfraJobManager();
