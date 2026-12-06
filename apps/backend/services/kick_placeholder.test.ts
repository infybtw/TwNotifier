import { expect, test } from "bun:test";
import { generateKickStreamPlaceholder } from "./kick_placeholder";

test("renders a 16:9 JPEG placeholder without an avatar", async () => {
  const bytes = await generateKickStreamPlaceholder({ nickname: "satont" });
  const metadata = await new Bun.Image(bytes).metadata();

  expect(metadata.width).toBe(1280);
  expect(metadata.height).toBe(720);
  expect(metadata.format).toBe("jpeg");
  expect(bytes.byteLength).toBeGreaterThan(10_000);
});

test("falls back to the nickname initial for an invalid avatar URL", async () => {
  const bytes = await generateKickStreamPlaceholder({
    nickname: "satont",
    avatarUrl: "file:///etc/passwd",
  });
  const metadata = await new Bun.Image(bytes).metadata();

  expect(metadata.width).toBe(1280);
  expect(metadata.height).toBe(720);
});
