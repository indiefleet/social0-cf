import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Menu, X } from "lucide-react";
import { useApp } from "../lib/app";
import { cx } from "./ui";

export function Wordmark() {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="font-logo text-[28px] leading-none">Social0</span>
      <span className="rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-semibold text-ok">for Cloudflare</span>
    </span>
  );
}

function Nav({ onNavigate }: { onNavigate?: () => void }) {
  const { boot, setupDone } = useApp();
  const done = [true, boot.setup.platformsConnected > 0, boot.setup.apiKeyCreated, boot.setup.postScheduled];
  const items = [
    ...(setupDone ? [] : [{ to: "/setup", label: "Get started", extra: `${done.filter(Boolean).length} of 4` }]),
    { to: "/new", label: "New post" },
    { to: "/posts", label: "Posts" },
    { to: "/connections", label: "Connections" },
    { to: "/settings", label: "Settings" },
  ];
  return (
    <>
      <nav aria-label="Main" className="flex flex-col gap-1">
        {items.map((i) => (
          <NavLink
            key={i.to} to={i.to} onClick={onNavigate}
            className={({ isActive }) => cx("flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm", isActive ? "bg-sidebar-active font-semibold text-text" : "text-text-muted hover:bg-sidebar-active/60 hover:text-text")}
          >
            {i.label}
            {"extra" in i ? <span className="ml-auto text-xs font-normal text-text-muted">{i.extra}</span> : null}
          </NavLink>
        ))}
      </nav>
      {boot.showSocial0Link ? (
        <div className="mt-auto rounded-xl border border-sidebar-border p-3 text-[12.5px] leading-snug text-text-muted">
          Need teams, more platforms or no setup?{" "}
          <a href="https://social0.app/?ref=social0-cf" target="_blank" rel="noopener" className="font-medium text-ok underline-offset-2 hover:underline">Use social0.app</a>
        </div>
      ) : null}
    </>
  );
}

export function Shell() {
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => setOpen(false), [pathname]);
  return (
    <div className="min-h-dvh md:flex">
      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar-bg px-3.5 py-5 md:flex">
        <div className="px-1.5 pb-2"><Wordmark /></div>
        <Nav />
      </aside>

      <header className="sticky top-0 z-30 border-b border-sidebar-border bg-sidebar-bg md:hidden">
        <div className="flex items-center justify-between px-4 py-3">
          <Wordmark />
          <button type="button" aria-label={open ? "Close menu" : "Open menu"} aria-expanded={open} aria-controls="mobile-nav" onClick={() => setOpen(!open)}
            className="inline-flex size-9 items-center justify-center rounded-lg text-text-muted hover:bg-bg-muted">
            {open ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}
          </button>
        </div>
        {open ? <div id="mobile-nav" className="flex flex-col gap-4 px-3 pb-4"><Nav onNavigate={() => setOpen(false)} /></div> : null}
      </header>

      <main className="min-w-0 flex-1 px-4 py-6 sm:px-8 md:px-10 md:py-9">
        <div className="mx-auto max-w-[820px]"><Outlet /></div>
      </main>
    </div>
  );
}
