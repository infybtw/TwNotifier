import { localizeApiError } from "../api";
import {
  adminEventSubCleanup,
  adminEventSubDisconnect,
  adminEventSubReconnects,
  adminEventSubReload,
  adminEventSubStatus,
  adminInfraJob,
  adminInfraJobs,
  adminWebhookCleanup,
  adminWebhookDisconnect,
  adminWebhookReload,
  adminWebhookStatus,
  formatAdminDate,
  loadAdminSettings,
  requireAdmin,
  type EventSubReconnect,
  type EventSubStatus,
  type InfraJobAction,
  type InfraJobIssue,
  type InfraJobPhase,
  type InfraJobSnapshot,
  type InfraJobTarget,
  type KickWebhookStatus,
} from "../admin";
import { confirmAction } from "../dialog";
import { clear, h, q, qs, setHidden } from "../dom";
import { LOCALE_EVENT, t } from "../i18n";
import { onPage, pageSignal } from "../page";
import { LocalPager } from "../pagination";
import { Pager } from "../pager";
import { errorState, loadingState, renderCollection } from "../ui";

type InfraAction = InfraJobAction;
type InfraTarget = InfraJobTarget;
type InfraSection = "services" | "history";

const actions: InfraAction[] = ["reload", "disconnect", "cleanup"];
const POLL_INTERVAL_MS = 500;

onPage(() => {
  const root = q<HTMLElement>("#page-admin-infra");
  if (!root || root.dataset.bound === "1") return;
  root.dataset.bound = "1";

  const signal = pageSignal();
  const tabButtons = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-infra-tab]"));
  const servicesPane = qs<HTMLElement>('[data-infra-pane="services"]', root);
  const historyPane = qs<HTMLElement>('[data-infra-pane="history"]', root);
  const servicesBox = qs<HTMLElement>("[data-infra-services]", root);
  const historyList = qs<HTMLElement>("[data-history-list]", root);
  const historyRefresh = qs<HTMLButtonElement>("[data-history-refresh]", root);
  const historyPagerRoot = qs<HTMLElement>("[data-pager]", historyPane);

  let eventSub: EventSubStatus | null = null;
  let webhook: KickWebhookStatus | null = null;
  let loading = true;
  let error: string | null = null;
  let startingKey: string | null = null;
  let activeSection: InfraSection = "services";

  const jobs: Record<InfraTarget, InfraJobSnapshot | null> = {
    eventsub: null,
    webhook: null,
  };
  const pollTimers: Record<InfraTarget, number | null> = {
    eventsub: null,
    webhook: null,
  };
  const dismissedJobIds = new Set<string>();
  const issuesOpenByJobId = new Map<string, boolean>();

  let historyItems: EventSubReconnect[] = [];
  let historyLoading = false;
  let historyError: string | null = null;

  const historyPager = new LocalPager<EventSubReconnect>(() => historyItems, renderHistory);
  const historyView = new Pager(historyPagerRoot, (page) => historyPager.goToPage(page));

  function stopPolling(target: InfraTarget): void {
    const timer = pollTimers[target];
    if (timer !== null) {
      window.clearTimeout(timer);
      pollTimers[target] = null;
    }
  }

  signal.addEventListener("abort", () => {
    stopPolling("eventsub");
    stopPolling("webhook");
  });

  function isTargetBusy(target: InfraTarget): boolean {
    return startingKey?.startsWith(`${target}:`) === true || jobs[target]?.status === "running";
  }

  function isActionBusy(target: InfraTarget, action: InfraAction): boolean {
    const key = `${target}:${action}`;
    return startingKey === key || (jobs[target]?.status === "running" && jobs[target]?.action === action);
  }

  function phaseLabel(phase: InfraJobPhase): string {
    return t(`admin.infra.job.phase_${phase}`);
  }

  function formatJobResult(job: InfraJobSnapshot): string | null {
    if (!job.result) return null;
    if (job.action === "reload" && job.result.before !== undefined && job.result.after !== undefined) {
      return t("admin.infra.result_reload", { before: job.result.before, after: job.result.after });
    }
    if (job.action === "disconnect" && job.result.deleted !== undefined) {
      return t("admin.infra.result_disconnect", { deleted: job.result.deleted });
    }
    if (
      job.action === "cleanup"
      && job.result.removed !== undefined
      && job.result.total !== undefined
      && job.result.remaining !== undefined
    ) {
      return t("admin.infra.result_cleanup", {
        removed: job.result.removed,
        total: job.result.total,
        remaining: job.result.remaining,
      });
    }
    return null;
  }

  function issueRow(issue: InfraJobIssue): HTMLElement {
    const isRateLimit = issue.kind === "rate_limit";
    const badgeLabel = isRateLimit
      ? `${t("admin.infra.job.issue_rate_limit")} (${issue.status || 429})`
      : issue.status > 0
        ? `${t("admin.infra.job.issue_error")} (${issue.status})`
        : t("admin.infra.job.issue_error");

    return h("div", {
      class: "rounded-lg p-2 text-xs tg-secondary",
      children: [
        h("div", {
          class: "flex flex-wrap items-baseline justify-between gap-1",
          children: [
            h("span", {
              class: `font-semibold ${isRateLimit ? "tg-warning" : "tg-destructive"}`,
              text: badgeLabel,
            }),
            h("span", {
              class: "tg-hint",
              text: phaseLabel(issue.phase),
            }),
          ],
        }),
        h("p", {
          class: "mt-0.5 break-words tg-text",
          text: `${issue.item}: ${issue.message}`,
        }),
      ],
    });
  }

  function jobPanel(job: InfraJobSnapshot): HTMLElement {
    const running = job.status === "running";
    const pct = job.total > 0 ? Math.min(100, Math.round((job.current / job.total) * 100)) : 0;

    const panel = h("div", {
      class: "mt-3 flex flex-col gap-2 rounded-xl p-3 tg-secondary",
    });

    // Header row: current phase or final status + counter/dismiss
    const headerLeft = running
      ? phaseLabel(job.phase)
      : job.status === "failed"
        ? t("admin.infra.job.status_failed")
        : job.errorCount > 0 || job.rateLimitCount > 0
          ? t("admin.infra.job.status_completed_issues")
          : t("admin.infra.job.status_completed");

    const headerLeftClass = running
      ? "text-xs font-semibold tg-text"
      : job.status === "failed"
        ? "text-xs font-semibold tg-destructive"
        : job.errorCount > 0
          ? "text-xs font-semibold tg-warning"
          : "text-xs font-semibold tg-text";

    const headerRow = h("div", {
      class: "flex items-center justify-between gap-2",
      children: [h("span", { class: headerLeftClass, text: headerLeft })],
    });

    if (running && job.total > 0) {
      headerRow.append(h("span", {
        class: "text-xs tabular-nums tg-hint",
        text: `${job.current} / ${job.total} · ${pct}%`,
      }));
    } else if (!running) {
      const dismissBtn = h("button", {
        class: "text-xs tg-hint hover:tg-text cursor-pointer",
        text: t("admin.infra.job.dismiss"),
        attrs: { type: "button" },
      });
      dismissBtn.addEventListener("click", () => {
        dismissedJobIds.add(job.id);
        renderServices();
      });
      headerRow.append(dismissBtn);
    }
    panel.append(headerRow);

    // Progress bar
    if (running) {
      if (job.total > 0) {
        const fill = h("div", { class: "tg-progress-fill" });
        fill.style.width = `${pct}%`;
        panel.append(h("div", {
          class: "tg-progress-track h-1.5 w-full overflow-hidden rounded-full",
          attrs: {
            role: "progressbar",
            "aria-valuemin": "0",
            "aria-valuemax": String(job.total),
            "aria-valuenow": String(job.current),
            "aria-label": headerLeft,
          },
          children: [fill],
        }));
      } else {
        panel.append(h("div", {
          class: "tg-progress h-1.5 w-full overflow-hidden rounded-full",
          attrs: { role: "progressbar", "aria-label": headerLeft },
        }));
      }
    }

    // Active rate limit banner with live countdown
    if (job.activeRateLimit) {
      const rl = job.activeRateLimit;
      const remainingSec = Math.max(1, Math.ceil((Date.parse(rl.until) - Date.now()) / 1_000));
      panel.append(h("div", {
        class: "tg-warning-box rounded-lg px-2.5 py-2 text-xs",
        children: [
          h("p", {
            class: "font-semibold",
            text: t("admin.infra.job.rate_limit_active", {
              seconds: remainingSec,
              attempt: rl.attempt,
              max: rl.maxAttempts,
            }),
          }),
          h("p", {
            class: "mt-0.5 break-words opacity-90",
            text: `${rl.item}: ${rl.message}`,
          }),
        ],
      }));
    }

    // Fatal error box
    if (job.fatalError) {
      panel.append(h("div", {
        class: "tg-error-box rounded-lg px-2.5 py-2 text-xs break-words",
        text: job.fatalError,
      }));
    }

    // Result summary when completed
    const resultText = formatJobResult(job);
    if (resultText) {
      panel.append(h("p", { class: "text-xs tg-text", text: resultText }));
    }

    // Completed phases checklist
    const completedPhases = job.phases.filter((p) => p.status === "completed");
    if (completedPhases.length > 0) {
      const list = h("div", { class: "flex flex-col gap-0.5" });
      for (const p of completedPhases) {
        const extras: string[] = [];
        if (p.errors > 0) extras.push(t("admin.infra.job.errors_count", { count: p.errors }));
        if (p.rateLimits > 0) extras.push(t("admin.infra.job.rate_limits_count", { count: p.rateLimits }));
        const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
        list.append(h("p", {
          class: "text-xs tabular-nums tg-hint",
          text: `✓ ${phaseLabel(p.phase)} — ${p.current}/${p.total}${suffix}`,
        }));
      }
      panel.append(list);
    }

    // Error & rate limit counters
    if (job.errorCount > 0 || job.rateLimitCount > 0) {
      const counters = h("div", { class: "flex flex-wrap gap-3 text-xs font-medium" });
      if (job.errorCount > 0) {
        counters.append(h("span", {
          class: "tg-destructive",
          text: t("admin.infra.job.errors_count", { count: job.errorCount }),
        }));
      }
      if (job.rateLimitCount > 0) {
        counters.append(h("span", {
          class: "tg-warning",
          text: t("admin.infra.job.rate_limits_count", { count: job.rateLimitCount }),
        }));
      }
      panel.append(counters);
    }

    // Detailed issues log
    if (job.issues.length > 0) {
      const defaultOpen = job.errorCount > 0 || !running;
      const isOpen = issuesOpenByJobId.get(job.id) ?? defaultOpen;
      const details = h("details", {
        class: "text-xs",
        children: [
          h("summary", {
            class: "cursor-pointer font-medium tg-hint",
            text: t("admin.infra.job.issues_title", { count: job.issues.length }),
          }),
        ],
      }) as HTMLDetailsElement;
      details.open = isOpen;
      details.addEventListener("toggle", () => {
        issuesOpenByJobId.set(job.id, details.open);
      });

      const issueList = h("div", { class: "mt-2 flex max-h-48 flex-col gap-1.5 overflow-y-auto" });
      for (let i = job.issues.length - 1; i >= 0; i--) {
        issueList.append(issueRow(job.issues[i]));
      }
      details.append(issueList);
      panel.append(details);
    }

    return panel;
  }

  function actionsRow(target: InfraTarget): HTMLElement {
    const row = h("div", { class: "mt-3 flex flex-wrap gap-2" });
    const targetBusy = isTargetBusy(target);
    for (const action of actions) {
      const busy = isActionBusy(target, action);
      const button = h("button", {
        class: `rounded-lg px-3 py-2 text-xs font-semibold ${
          action === "disconnect" ? "tg-secondary tg-destructive" : "tg-secondary tg-text"
        }`,
        text: busy ? t("admin.infra.busy") : t(`admin.infra.${action}`),
        attrs: { type: "button", disabled: targetBusy },
      });
      button.addEventListener("click", () => void ask(target, action));
      row.append(button);
    }
    return row;
  }

  function renderServices(): void {
    clear(servicesBox);
    if (loading) {
      servicesBox.append(loadingState());
      return;
    }
    if (error && !eventSub) {
      servicesBox.append(errorState(error, () => void load()));
      return;
    }

    if (eventSub) {
      const card = h("div", {
        class: "rounded-2xl p-4 tg-card",
        children: [
          h("h2", { class: "text-sm font-semibold tg-text", text: t("admin.infra.eventsub") }),
          h("p", {
            class: "mt-2 text-xs tg-hint",
            text: `${t("admin.infra.total", { count: eventSub.total })} · ${t("admin.infra.online", { count: eventSub.online })} · ${t("admin.infra.offline", { count: eventSub.offline })} · ${eventSub.transport}`,
          }),
          actionsRow("eventsub"),
        ],
      });
      const job = jobs.eventsub;
      if (job && !dismissedJobIds.has(job.id)) {
        card.append(jobPanel(job));
      }
      servicesBox.append(card);
    }

    if (webhook) {
      const card = h("div", {
        class: "mt-4 rounded-2xl p-4 tg-card",
        children: [
          h("h2", { class: "text-sm font-semibold tg-text", text: t("admin.infra.webhook") }),
          h("p", {
            class: "mt-2 text-xs tg-hint",
            text: `${t("admin.infra.total", { count: webhook.total })} · ${t("admin.infra.livestream", { count: webhook.livestream })}`,
          }),
          actionsRow("webhook"),
        ],
      });
      const job = jobs.webhook;
      if (job && !dismissedJobIds.has(job.id)) {
        card.append(jobPanel(job));
      }
      servicesBox.append(card);
    }

    if (error) {
      servicesBox.append(h("p", { class: "mt-4 text-sm tg-destructive", text: error }));
    }
  }

  async function refreshStatuses(): Promise<void> {
    try {
      [eventSub, webhook] = await Promise.all([adminEventSubStatus(), adminWebhookStatus()]);
      renderServices();
    } catch (err) {
      error = localizeApiError(err);
      renderServices();
    }
  }

  function schedulePoll(target: InfraTarget, jobId: string): void {
    stopPolling(target);
    pollTimers[target] = window.setTimeout(async () => {
      pollTimers[target] = null;
      if (signal.aborted) return;
      try {
        const updated = await adminInfraJob(jobId);
        if (signal.aborted) return;
        jobs[target] = updated;
        renderServices();
        if (updated.status === "running") {
          schedulePoll(target, jobId);
        } else {
          await refreshStatuses();
        }
      } catch (err) {
        if (signal.aborted) return;
        error = localizeApiError(err);
        renderServices();
      }
    }, POLL_INTERVAL_MS);
  }

  async function load(): Promise<void> {
    loading = true;
    error = null;
    renderServices();
    try {
      const [ev, wh, activeJobs] = await Promise.all([
        adminEventSubStatus(),
        adminWebhookStatus(),
        adminInfraJobs().catch(() => ({ eventsub: null, webhook: null })),
      ]);
      eventSub = ev;
      webhook = wh;
      for (const target of ["eventsub", "webhook"] as const) {
        const job = activeJobs[target];
        if (job) {
          jobs[target] = job;
          if (job.status === "running") {
            schedulePoll(target, job.id);
          }
        }
      }
    } catch (err) {
      error = localizeApiError(err);
    } finally {
      loading = false;
      renderServices();
    }
  }

  function formatTime(iso: string): string {
    return `${formatAdminDate(iso)}:${String(new Date(iso).getUTCSeconds()).padStart(2, "0")}`;
  }

  function duration(item: EventSubReconnect): string {
    return ((Date.parse(item.finishedAt) - Date.parse(item.startedAt)) / 1_000).toFixed(1);
  }

  function closeDescription(code: number): string {
    const key = `admin.infra.reconnects.close_${code}`;
    const translated = t(key);
    return translated === key ? t("admin.infra.reconnects.close_unknown") : translated;
  }

  function historyRow(item: EventSubReconnect): HTMLElement {
    const card = h("div", {
      class: "min-w-0 rounded-xl p-3 tg-secondary",
      children: [
        h("div", {
          class: "flex flex-wrap items-baseline justify-between gap-1",
          children: [
            h("time", {
              class: "text-xs tg-hint",
              text: formatTime(item.startedAt),
              attrs: { datetime: item.startedAt },
            }),
            h("span", {
              class: `text-xs font-semibold ${item.status === "failed" ? "tg-destructive" : "tg-text"}`,
              text: t(`admin.infra.reconnects.${item.status}`),
            }),
          ],
        }),
        h("p", {
          class: "mt-1 text-sm tg-text",
          text: t(`admin.infra.reconnects.reason_${item.reason}`),
        }),
        h("p", {
          class: "mt-1 text-xs tg-hint",
          text: `${t("admin.infra.reconnects.attempt", { count: item.attempt })} · ${t("admin.infra.reconnects.duration", { seconds: duration(item) })} · ${t("admin.infra.reconnects.delay", { seconds: (item.delayMs / 1_000).toFixed(1) })}`,
        }),
      ],
    });

    if (item.closeCode !== null) {
      card.append(h("p", {
        class: "mt-1 break-words text-xs tg-hint",
        text: `${t("admin.infra.reconnects.close_code", { code: item.closeCode })}: ${closeDescription(item.closeCode)}`,
      }));
    }
    if (item.closeReason) {
      card.append(h("p", { class: "mt-1 break-words text-xs tg-hint", text: item.closeReason }));
    }
    if (item.error) {
      card.append(h("p", { class: "mt-1 break-words text-xs tg-destructive", text: item.error }));
    }
    if (item.details || item.previousSessionId || item.sessionId) {
      const details = h("details", {
        class: "mt-2 text-xs tg-hint",
        children: [h("summary", { class: "cursor-pointer", text: t("admin.infra.reconnects.details") })],
      });
      if (item.details) {
        details.append(h("p", { class: "mt-1 break-words", text: item.details }));
      }
      if (item.previousSessionId) {
        details.append(h("p", {
          class: "mt-1 break-all",
          text: `${t("admin.infra.reconnects.previous_session")}: ${item.previousSessionId}`,
        }));
      }
      if (item.sessionId) {
        details.append(h("p", {
          class: "mt-1 break-all",
          text: `${t("admin.infra.reconnects.session")}: ${item.sessionId}`,
        }));
      }
      card.append(details);
    }

    return card;
  }

  function renderHistory(): void {
    if (historyError) {
      clear(historyList);
      historyList.append(errorState(historyError, () => void loadHistory()));
    } else if (!historyLoading && historyItems.length === 0) {
      clear(historyList);
      historyList.append(h("p", {
        class: "mt-3 text-xs tg-hint",
        text: t("admin.infra.reconnects.empty"),
      }));
    } else {
      renderCollection(historyList, {
        items: historyPager.visibleItems,
        loading: historyLoading,
        emptyMessage: t("admin.infra.reconnects.empty"),
        renderItem: historyRow,
        listClass: "mt-3 flex flex-col gap-2",
      });
    }
    setHidden(historyPagerRoot, !(historyItems.length && !historyError));
    historyView.update({
      page: historyPager.page,
      totalPages: historyPager.totalPages,
      hasNext: historyPager.hasNext,
      loading: historyLoading,
    });
    historyRefresh.disabled = historyLoading;
  }

  async function loadHistory(): Promise<void> {
    if (historyLoading) return;
    historyLoading = true;
    historyError = null;
    renderHistory();
    try {
      const [response] = await Promise.all([adminEventSubReconnects(), loadAdminSettings()]);
      historyItems = response.items;
      historyPager.reset();
      historyPager.clamp();
    } catch (err) {
      historyError = localizeApiError(err);
    } finally {
      historyLoading = false;
      renderHistory();
    }
  }

  function renderTabs(): void {
    tabButtons.forEach((button) => {
      const section = button.dataset.infraTab as InfraSection | undefined;
      button.setAttribute("aria-pressed", String(section === activeSection));
    });
    setHidden(servicesPane, activeSection !== "services");
    setHidden(historyPane, activeSection !== "history");
  }

  async function ask(target: InfraTarget, action: InfraAction): Promise<void> {
    const confirmed = await confirmAction({
      message: t(`admin.infra.confirm_${action}`),
    });
    if (confirmed) await run(target, action);
  }

  async function run(target: InfraTarget, action: InfraAction): Promise<void> {
    if (isTargetBusy(target)) return;
    startingKey = `${target}:${action}`;
    error = null;
    renderServices();

    try {
      let job: InfraJobSnapshot;
      if (target === "eventsub") {
        if (action === "reload") job = await adminEventSubReload();
        else if (action === "disconnect") job = await adminEventSubDisconnect();
        else job = await adminEventSubCleanup();
      } else if (action === "reload") {
        job = await adminWebhookReload();
      } else if (action === "disconnect") {
        job = await adminWebhookDisconnect();
      } else {
        job = await adminWebhookCleanup();
      }
      dismissedJobIds.delete(job.id);
      jobs[target] = job;
      if (job.status === "running") {
        schedulePoll(target, job.id);
      } else {
        await refreshStatuses();
      }
    } catch (err) {
      error = localizeApiError(err);
    } finally {
      startingKey = null;
      renderServices();
    }
  }

  tabButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const section = button.dataset.infraTab as InfraSection | undefined;
      if (!section || section === activeSection) return;
      activeSection = section;
      renderTabs();
      if (section === "history") void loadHistory();
    }, { signal });
  });

  historyRefresh.addEventListener("click", () => void loadHistory(), { signal });
  window.addEventListener(LOCALE_EVENT, () => {
    renderServices();
    renderHistory();
  }, { signal });

  renderTabs();
  renderHistory();

  void requireAdmin().then((allowed) => {
    if (allowed) void load();
    else {
      loading = false;
      renderServices();
    }
  });
});
