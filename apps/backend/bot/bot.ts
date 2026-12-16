import { Bot, Context, GrammyError, session, SessionFlavor } from "grammy";
import { BOT_TOKEN } from "../config";
import { router as mRouter } from "./bot_router";
import { router as cRouter } from "./bot_callback_handler";
import { buildAdminBackKeyboard, buildBackHomeKeyboard } from "./keyboards";
import { t } from "../i18n";
import { getUserLocale } from "../utils/locale";
import logger from "../logger";
import { setChatDeliveryByUserId } from "../database/db";
import { markChatDeliveryEnabled } from "../services/users";
import type { ResolvedChannel } from "../services/channels";
import { botErrorsTotal, botUpdatesTotal } from "../metrics";

const log = logger.getSubLogger({ name: "bot" });

interface SessionData {
  pendingAdd?: ResolvedChannel;
  pendingRemove?: ResolvedChannel;
  pendingPlatformSelect?: ResolvedChannel[];
  removePendingPlatformSelect?: ResolvedChannel[];
  adminLogin?: {
    signed_in: boolean;
  }
  broadcastPending?: boolean;
  broadcastMessage?: {
    text?: string;
    photoFileId?: string;
  };
  awaitingAddInput?: boolean;
  awaitingRemoveInput?: boolean;
}

export type MyContext = Context & SessionFlavor<SessionData>;

export const botInstance = new Bot<MyContext>(BOT_TOKEN);

// Link cards are never used by the bot. Twitch's live notification uses an
// explicit stream screenshot instead; all other URLs remain plain links.
botInstance.api.config.use((prev, method, payload, signal) => {
  if (method === "sendMessage" || method === "editMessageText") {
    return prev(method, {
      ...payload,
      link_preview_options: { is_disabled: true },
    } as typeof payload, signal);
  }
  return prev(method, payload, signal);
});

// A successful outgoing message proves the recipient has not blocked the bot.
// This self-heals the chat delivery flag for users who started the bot before
// delivery tracking existed, without requiring them to press /start again.
botInstance.api.config.use(async (prev, method, payload, signal) => {
  const result = await prev(method, payload, signal);
  if (method === "sendMessage" || method === "sendPhoto") {
    const chatId = (payload as { chat_id?: unknown }).chat_id;
    if (typeof chatId === "number" && chatId > 0) {
      setChatDeliveryByUserId(chatId, 1).catch((error: unknown) => {
        log.warn("failed to mark chat delivery", { user_id: chatId, error });
      });
    }
  }
  return result;
});

botInstance.use(async (ctx, next) => {
  const type = ctx.callbackQuery
    ? "callback_query"
    : ctx.message?.text?.startsWith("/")
      ? "command"
      : ctx.message
        ? "message"
        : "other";
  botUpdatesTotal.inc({ type });
  await next();
});

botInstance.use(session({
  initial: (): SessionData => ({}),
}));

botInstance.use(mRouter);
botInstance.use(cRouter);

// Telegram tells the bot when the user grants write access from the Mini App.
// This server-side signal (unlike a client callback) may enable delivery.
botInstance.on("message:write_access_allowed", async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  await markChatDeliveryEnabled(userId, {
    username: ctx.from?.username ?? null,
    firstName: ctx.from?.first_name ?? null,
  });
  log.info("write access allowed", { user_id: userId });
});

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

botInstance.catch(async (err) => {
  const ctx = err.ctx;
  const e = err.error;
  botErrorsTotal.inc({ kind: e instanceof GrammyError ? "grammy" : "other" });
  log.error(`Error while handling update ${ctx.update.update_id}`, {
    error: e instanceof Error ? e.message : String(e),
  });

  let errorText: string;
  if (e instanceof GrammyError) {
    errorText = e.description;
  } else if (e instanceof Error) {
    errorText = e.message;
  } else {
    errorText = String(e);
  }
  if (errorText.length > 500) errorText = errorText.slice(0, 500) + "...";

  try {
    const userId = ctx.from?.id;
    const locale = userId ? await getUserLocale(userId) : undefined;
    const keyboard = ctx.session?.adminLogin
      ? buildAdminBackKeyboard(locale)
      : buildBackHomeKeyboard(locale);
    await ctx.reply(t("error.details", locale).replace("{error}", escapeHtml(errorText)), {
      reply_markup: keyboard,
      parse_mode: "HTML",
    });
  } catch {}
});

export async function botStart() {
  botInstance.start();
  log.info("---Bot started---");
}
