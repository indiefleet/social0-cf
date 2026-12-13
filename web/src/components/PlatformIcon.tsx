// Adapted from Social0 frontend/src/components/PlatformIcon.tsx + lib/platform-icons.ts.
import type { ComponentType, SVGProps } from "react";
import { FaLinkedin } from "react-icons/fa";
import { SiBluesky, SiFacebook, SiInstagram, SiThreads, SiTiktok, SiX } from "react-icons/si";

type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: string | number }>;

const ICONS: Record<string, Icon> = {
  bluesky: SiBluesky,
  x: SiX,
  linkedin: FaLinkedin,
  threads: SiThreads,
  instagram: SiInstagram,
  facebook: SiFacebook,
  tiktok: SiTiktok,
};

export function PlatformIcon({ platform, size = 16, className = "" }: { platform: string; size?: number; className?: string }) {
  const Icon = ICONS[platform];
  if (!Icon) return <span className={`shrink-0 rounded-full bg-bg-muted ${className}`} style={{ width: size, height: size }} aria-hidden />;
  return <Icon className={`shrink-0 ${className}`} size={size} style={{ width: size, height: size }} aria-hidden />;
}

/** Square tile behind a platform icon (cards, rows). */
export function PlatformTile({ platform, size = 32 }: { platform: string; size?: number }) {
  return (
    <span
      aria-hidden
      className="flex shrink-0 items-center justify-center rounded-lg bg-chip text-text"
      style={{ width: size, height: size }}
    >
      <PlatformIcon platform={platform} size={Math.round(size * 0.5)} />
    </span>
  );
}

/** Account avatar with a platform corner mark, like the composer's account bubbles. */
export function AccountAvatar({ platform, name, url, size = 32 }: { platform: string; name: string; url: string | null; size?: number }) {
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {url ? (
        <img src={url} alt="" className="h-full w-full rounded-full object-cover" />
      ) : (
        <span aria-hidden className="flex h-full w-full items-center justify-center rounded-full bg-chip text-xs font-semibold uppercase text-text-muted">
          {name.replace(/^@/, "").slice(0, 2)}
        </span>
      )}
      <span aria-hidden className="absolute -bottom-0.5 -right-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border-2 border-bg-elevated bg-bg-elevated">
        <PlatformIcon platform={platform} size={10} />
      </span>
    </span>
  );
}
