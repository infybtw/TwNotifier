import { getTelegramWebApp } from "./telegram";

export type AppTheme = "dark" | "light";

const STORAGE_KEY = "twn-theme";
const CHROME_COLORS: Record<AppTheme, string> = {
  dark: "#111113",
  light: "#f4f4f1",
};

export const THEME_EVENT = "twn:theme";

function normalizeTheme(value: string | null | undefined): AppTheme {
  return value === "light" ? "light" : "dark";
}

export function getTheme(): AppTheme {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.theme;
    if (attr === "light" || attr === "dark") return attr;
  }
  try {
    return normalizeTheme(localStorage.getItem(STORAGE_KEY));
  } catch {
    return "dark";
  }
}

export function syncThemeChrome(theme: AppTheme): void {
  const color = CHROME_COLORS[theme];
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = color;

  const wa = getTelegramWebApp();
  if (wa) {
    wa.setHeaderColor?.(color);
    wa.setBackgroundColor?.(color);
  }
}

export function applyTheme(theme: AppTheme, persist = true): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors in restricted WebViews.
    }
  }
  syncThemeChrome(theme);
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: theme }));
}

export function toggleTheme(): AppTheme {
  const next: AppTheme = getTheme() === "dark" ? "light" : "dark";
  applyTheme(next, true);
  return next;
}

export function initTheme(): void {
  applyTheme(getTheme(), false);
}
