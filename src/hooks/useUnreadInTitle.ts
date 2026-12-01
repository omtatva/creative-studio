"use client";

import { useEffect } from "react";

const PREFIX = /^\(\d+\+?\)\s/;

/**
 * Shows the unread count in the browser tab's title — "(3) Feedo" — so a new comment is noticed even when the tab isn't in front.
 * Pages set their own titles as you navigate, so the prefix is re-applied whenever the title changes.
 */
export function useUnreadInTitle(unreadCount: number) {
  useEffect(() => {
    const apply = () => {
      const base = document.title.replace(PREFIX, "");
      const next = unreadCount > 0 ? `(${unreadCount > 99 ? "99+" : unreadCount}) ${base}` : base;
      if (document.title !== next) document.title = next;
    };
    apply();
    const el = document.querySelector("title");
    if (!el) return () => { document.title = document.title.replace(PREFIX, ""); };
    const observer = new MutationObserver(apply);
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      document.title = document.title.replace(PREFIX, "");
    };
  }, [unreadCount]);
}
