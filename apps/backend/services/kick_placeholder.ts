import {
  createCanvas,
  GlobalFonts,
  loadImage,
  type Image as CanvasImage,
  type SKRSContext2D,
} from "@napi-rs/canvas";
import { join } from "node:path";
import logger from "../logger";

const log = logger.getSubLogger({ name: "services:kick-placeholder" });

/** 16:9, the same shape as a Kick stream thumbnail. */
const WIDTH = 1280;
const HEIGHT = 720;
const FONT_FAMILY = "TWN Noto Sans";
const FONT_PATH = join(import.meta.dir, "..", "assets", "fonts", "NotoSans-Bold.ttf");
const KICK_GREEN = "#53fc18";
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;
const AVATAR_FETCH_TIMEOUT_MS = 10_000;

const AVATAR_RADIUS = 150;
const AVATAR_CENTER_X = WIDTH / 2;
const AVATAR_CENTER_Y = 284;

export interface KickStreamPlaceholderOptions {
  /** Channel nickname shown under the avatar. */
  nickname: string;
  /** Channel slug used for the kick.com handle; defaults to the nickname. */
  handle?: string;
  /** Channel avatar URL. The placeholder falls back to the nickname initial. */
  avatarUrl?: string | null;
}

let fontRegistered = false;

function ensureFont(): void {
  if (fontRegistered) return;
  fontRegistered = true;
  const registered = GlobalFonts.registerFromPath(FONT_PATH, FONT_FAMILY);
  if (!registered) {
    log.warn("failed to register placeholder font", { path: FONT_PATH });
  }
}

function roundedRectPath(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.arcTo(x + width, y, x + width, y + r, r);
  ctx.lineTo(x + width, y + height - r);
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
  ctx.lineTo(x + r, y + height);
  ctx.arcTo(x, y + height, x, y + height - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function drawBackground(ctx: SKRSContext2D): void {
  const background = ctx.createLinearGradient(0, 0, WIDTH, HEIGHT);
  background.addColorStop(0, "#080b0f");
  background.addColorStop(0.55, "#0d1217");
  background.addColorStop(1, "#090d11");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  const glow = ctx.createRadialGradient(
    AVATAR_CENTER_X,
    AVATAR_CENTER_Y,
    40,
    AVATAR_CENTER_X,
    AVATAR_CENTER_Y,
    560,
  );
  glow.addColorStop(0, "rgba(83, 252, 24, 0.20)");
  glow.addColorStop(0.42, "rgba(83, 252, 24, 0.07)");
  glow.addColorStop(1, "rgba(83, 252, 24, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  // A soft green wash in the corners keeps the flat background from looking empty.
  const bottomGlow = ctx.createRadialGradient(90, HEIGHT + 40, 0, 90, HEIGHT + 40, 420);
  bottomGlow.addColorStop(0, "rgba(83, 252, 24, 0.10)");
  bottomGlow.addColorStop(1, "rgba(83, 252, 24, 0)");
  ctx.fillStyle = bottomGlow;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  const topGlow = ctx.createRadialGradient(WIDTH - 40, -20, 0, WIDTH - 40, -20, 380);
  topGlow.addColorStop(0, "rgba(83, 252, 24, 0.08)");
  topGlow.addColorStop(1, "rgba(83, 252, 24, 0)");
  ctx.fillStyle = topGlow;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
  ctx.lineWidth = 1.5;
  roundedRectPath(ctx, 24, 24, WIDTH - 48, HEIGHT - 48, 26);
  ctx.stroke();
}

function drawLiveBadge(ctx: SKRSContext2D): void {
  const x = 64;
  const y = 56;
  const width = 138;
  const height = 52;

  ctx.save();
  roundedRectPath(ctx, x, y, width, height, height / 2);
  ctx.fillStyle = "rgba(83, 252, 24, 0.12)";
  ctx.fill();
  ctx.strokeStyle = "rgba(83, 252, 24, 0.38)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(x + 27, y + height / 2, 7, 0, Math.PI * 2);
  ctx.fillStyle = KICK_GREEN;
  ctx.shadowColor = "rgba(83, 252, 24, 0.9)";
  ctx.shadowBlur = 14;
  ctx.fill();
  ctx.shadowBlur = 0;

  ctx.fillStyle = KICK_GREEN;
  ctx.font = `24px ${FONT_FAMILY}, sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("LIVE", x + 48, y + height / 2 + 1);
  ctx.restore();
}

function drawKickWordmark(ctx: SKRSContext2D): void {
  ctx.save();
  ctx.fillStyle = KICK_GREEN;
  ctx.font = `30px ${FONT_FAMILY}, sans-serif`;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.letterSpacing = "3px";
  ctx.fillText("KICK", WIDTH - 64, 82);
  ctx.restore();
}

function drawAvatarRing(ctx: SKRSContext2D): void {
  const ring = ctx.createLinearGradient(
    AVATAR_CENTER_X - AVATAR_RADIUS,
    AVATAR_CENTER_Y - AVATAR_RADIUS,
    AVATAR_CENTER_X + AVATAR_RADIUS,
    AVATAR_CENTER_Y + AVATAR_RADIUS,
  );
  ring.addColorStop(0, "#7dff4d");
  ring.addColorStop(1, "#2fbf0b");

  ctx.save();
  ctx.beginPath();
  ctx.arc(AVATAR_CENTER_X, AVATAR_CENTER_Y, AVATAR_RADIUS, 0, Math.PI * 2);
  ctx.strokeStyle = ring;
  ctx.lineWidth = 6;
  ctx.shadowColor = "rgba(83, 252, 24, 0.45)";
  ctx.shadowBlur = 34;
  ctx.stroke();
  ctx.restore();
}

function drawInitialAvatar(
  ctx: SKRSContext2D,
  nickname: string,
): void {
  const fill = ctx.createLinearGradient(
    AVATAR_CENTER_X - AVATAR_RADIUS,
    AVATAR_CENTER_Y - AVATAR_RADIUS,
    AVATAR_CENTER_X + AVATAR_RADIUS,
    AVATAR_CENTER_Y + AVATAR_RADIUS,
  );
  fill.addColorStop(0, "#1d2a20");
  fill.addColorStop(1, "#111820");
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.fillStyle = "rgba(245, 247, 250, 0.92)";
  ctx.font = `128px ${FONT_FAMILY}, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const initial = Array.from(nickname.trim())[0]?.toUpperCase() ?? "?";
  ctx.fillText(initial, AVATAR_CENTER_X, AVATAR_CENTER_Y + 8);
}

function drawAvatar(
  ctx: SKRSContext2D,
  avatar: CanvasImage | null,
  nickname: string,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(AVATAR_CENTER_X, AVATAR_CENTER_Y, AVATAR_RADIUS - 5, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();

  if (avatar) {
    const diameter = (AVATAR_RADIUS - 5) * 2;
    const scale = Math.max(diameter / avatar.width, diameter / avatar.height);
    const drawWidth = avatar.width * scale;
    const drawHeight = avatar.height * scale;
    ctx.drawImage(
      avatar,
      AVATAR_CENTER_X - drawWidth / 2,
      AVATAR_CENTER_Y - drawHeight / 2,
      drawWidth,
      drawHeight,
    );
  } else {
    drawInitialAvatar(ctx, nickname);
  }
  ctx.restore();

  drawAvatarRing(ctx);
}

function drawText(
  ctx: SKRSContext2D,
  nickname: string,
  handle: string,
): void {
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";

  let fontSize = 74;
  ctx.font = `${fontSize}px ${FONT_FAMILY}, sans-serif`;
  while (fontSize > 40 && ctx.measureText(nickname).width > 900) {
    fontSize -= 2;
    ctx.font = `${fontSize}px ${FONT_FAMILY}, sans-serif`;
  }

  ctx.fillStyle = "#f5f7fa";
  ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 4;
  ctx.fillText(nickname, WIDTH / 2, 524);
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  ctx.fillStyle = "#8d98a5";
  ctx.font = `32px ${FONT_FAMILY}, sans-serif`;
  ctx.fillText(`kick.com/${handle}`, WIDTH / 2, 586);
  ctx.restore();
}

async function fetchAvatar(avatarUrl: string | null | undefined): Promise<CanvasImage | null> {
  if (!avatarUrl) return null;

  let url: URL;
  try {
    url = new URL(avatarUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS),
      headers: { Accept: "image/*" },
    });
    if (!response.ok) {
      log.warn("avatar request failed", { status: response.status, host: url.host });
      return null;
    }

    const declaredSize = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_AVATAR_BYTES) {
      log.warn("avatar is too large", { host: url.host, bytes: declaredSize });
      return null;
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_AVATAR_BYTES) {
      log.warn("avatar is too large", { host: url.host, bytes: bytes.byteLength });
      return null;
    }

    // Bun.Image decodes the provider format (Kick serves WebP) and bounds the
    // decoded size before the 300px circle ever sees the file.
    const png = await new Bun.Image(bytes, { maxPixels: 40_000_000 })
      .resize(512, 512, { fit: "inside" })
      .png()
      .bytes();
    return await loadImage(Buffer.from(png));
  } catch (error) {
    log.warn("failed to prepare avatar", { host: url.host, error });
    return null;
  }
}

/**
 * Renders the fallback photo for Kick notifications when the provider has not
 * produced a stream thumbnail yet. Returns a 1280×720 JPEG with the channel
 * avatar, nickname and a kick.com handle.
 */
export async function generateKickStreamPlaceholder(
  options: KickStreamPlaceholderOptions,
): Promise<Uint8Array> {
  ensureFont();

  const nickname = options.nickname.trim() || "Kick channel";
  const handle = (options.handle?.trim() || nickname).replace(/^@/, "").toLowerCase();
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");

  drawBackground(ctx);
  drawLiveBadge(ctx);
  drawKickWordmark(ctx);

  const avatar = await fetchAvatar(options.avatarUrl);
  drawAvatar(ctx, avatar, nickname);
  drawText(ctx, nickname, handle);

  return canvas.encode("jpeg", { quality: 90 });
}
