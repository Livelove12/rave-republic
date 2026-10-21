export interface TelegramUser {
  id: number;
  first_name: string;
  username?: string;
}

interface TelegramWebApp {
  expand?: () => void;
  ready?: () => void;
  initDataUnsafe?: { user?: TelegramUser };
}

export function getTelegram(): TelegramWebApp | null {
  if (typeof window === "undefined") return null;
  const tg = (window as unknown as { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp;
  return tg ?? null;
}

export function bootTelegram(): { user: TelegramUser | null; viaTelegram: boolean } {
  const tg = getTelegram();
  if (!tg) return { user: null, viaTelegram: false };
  try {
    tg.ready?.();
    tg.expand?.();
  } catch {
    /* ignore */
  }
  return { user: tg.initDataUnsafe?.user ?? null, viaTelegram: true };
}
