import { navigate } from "astro:transitions/client";
import { ensureSession } from "../auth";
import {
  avatar,
  clear,
  h,
  platformBadge,
  q,
  qs,
  setHidden,
  statusBadge,
  streamPreview,
} from "../dom";
import { loadOnline, type Follow } from "../follows";
import { LOCALE_EVENT, t } from "../i18n";
import { icon } from "../icons";
import { openExternal } from "../telegram";
import { onPage, pageSignal } from "../page";
import { LocalPager } from "../pagination";
import { Pager } from "../pager";
import { errorState, renderCollection } from "../ui";

function onlineCard(follow: Follow): HTMLElement {
  const details = h("dl", { class: "space-y-1 text-[13px] leading-relaxed tg-subtitle" });
  if (follow.live?.status === "online" && follow.live.title) {
    details.append(h("div", {
      children: [
        h("dt", { class: "sr-only", text: t("details.stream_title") }),
        h("dd", { class: "line-clamp-2", text: follow.live.title }),
      ],
    }));
  }
  if (follow.live?.status === "online" && follow.live.viewers !== undefined) {
    details.append(h("div", {
      children: [
        h("dt", { class: "sr-only", text: t("details.viewers") }),
        h("dd", { class: "text-xs font-medium tg-hint tabular-nums", text: t("details.viewers", { count: follow.live.viewers }) }),
      ],
    }));
  }

  const openButton = h("button", {
    class: "inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3.5 text-xs font-semibold tg-button",
    attrs: { type: "button", "aria-label": t("details.open_channel") },
    children: [
      t("common.open"),
      icon("external", "h-3.5 w-3.5"),
    ],
  });
  openButton.addEventListener("click", (event) => {
    event.stopPropagation();
    openExternal(follow.url);
  });

  const preview = streamPreview(follow.live?.previewUrl, follow.displayName);
  const body = h("div", {
    class: "flex flex-col gap-2.5 p-4",
    children: [
      h("div", {
        class: "flex items-center justify-between gap-2.5",
        children: [
          h("div", {
            class: "flex min-w-0 items-center gap-2.5",
            children: [
              avatar(follow.avatarUrl, follow.displayName, 38),
              h("div", {
                class: "flex min-w-0 flex-col gap-1",
                children: [
                  h("span", { class: "truncate text-sm font-semibold tracking-tight tg-text", text: follow.displayName }),
                  h("span", {
                    class: "flex flex-wrap items-center gap-1.5",
                    children: [platformBadge(follow.platform), statusBadge(follow.online)],
                  }),
                ],
              }),
            ],
          }),
          openButton,
        ],
      }),
    ],
  });

  if (follow.live?.status === "online" && details.childElementCount > 0) {
    body.append(details);
  }

  const card = h("div", {
    class: "flex cursor-pointer flex-col overflow-hidden rounded-[26px] tg-card transition-transform active:scale-[0.99]",
    children: [
      preview ? h("div", { class: "p-2.5 pb-0", children: [preview] }) : null,
      body,
    ],
  });

  card.addEventListener("click", () => {
    void navigate(`/follow/${follow.platform}/${encodeURIComponent(follow.channelId)}`);
  });
  card.tabIndex = 0;
  card.setAttribute("role", "link");
  card.addEventListener("keydown", (event) => {
    if (event.target !== card) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    void navigate(`/follow/${follow.platform}/${encodeURIComponent(follow.channelId)}`);
  });

  return card;
}

onPage(() => {
  const root = q<HTMLElement>("#page-online");
  if (!root || root.dataset.bound === "1") return;
  root.dataset.bound = "1";

  const signal = pageSignal();
  const list = qs<HTMLElement>("[data-online-list]", root);
  const refresh = qs<HTMLButtonElement>("[data-online-refresh]", root);
  const pagerRoot = qs<HTMLElement>("[data-pager]", root);
  const pager = new LocalPager<Follow>(() => items, render);
  const view = new Pager(pagerRoot, (page) => pager.goToPage(page));

  let items: Follow[] = [];
  let loading = false;
  let error: string | null = null;

  function render(): void {
    if (error) {
      clear(list);
      list.append(errorState(error, () => void reload()));
    } else {
      renderCollection(list, {
        items: pager.visibleItems,
        loading,
        loadingMessage: t("online.checking"),
        error: null,
        emptyMessage: t("online.empty"),
        renderItem: onlineCard,
        listClass: "flex flex-col gap-3.5",
      });
    }
    setHidden(pagerRoot, !(items.length && !error));
    view.update({
      page: pager.page,
      totalPages: pager.totalPages,
      hasNext: pager.hasNext,
      loading,
    });
    refresh.disabled = loading;
  }

  async function reload(): Promise<void> {
    if (loading) return;
    loading = true;
    error = null;
    render();
    try {
      const response = await loadOnline();
      items = response.items;
      pager.reset();
      pager.clamp();
    } catch {
      error = t("common.error");
    } finally {
      loading = false;
      render();
    }
  }

  refresh.addEventListener("click", () => void reload(), { signal });
  window.addEventListener(LOCALE_EVENT, render, { signal });
  signal.addEventListener("abort", () => {
    loading = false;
  }, { once: true });

  void ensureSession().then((authenticated) => {
    if (authenticated) void reload();
    else render();
  });
});
