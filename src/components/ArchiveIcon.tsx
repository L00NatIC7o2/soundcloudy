import React from "react";
import {
  TrackPreviousIcon,
  TrackNextIcon,
  DoubleArrowLeftIcon,
  DoubleArrowRightIcon,
  LoopIcon,
  SpeakerLoudIcon,
  SpeakerModerateIcon,
  SpeakerQuietIcon,
  SpeakerOffIcon,
  HeartFilledIcon,
  ListBulletIcon,
  ChatBubbleIcon,
  DesktopIcon,
  HomeIcon,
  ArchiveIcon as BoxArchiveIcon,
  EnterFullScreenIcon,
  PersonIcon,
  CalendarIcon,
  GearIcon,
} from "@radix-ui/react-icons";

export type ArchiveIconName =
  | "play"
  | "pause"
  | "prev"
  | "next"
  | "rewind"
  | "ffwd"
  | "shuffle"
  | "repeat"
  | "volume-high"
  | "volume-mid"
  | "volume-low"
  | "mute"
  | "heart"
  | "heart-filled"
  | "add"
  | "queue"
  | "comment"
  | "device"
  | "home"
  | "search"
  | "library"
  | "close"
  | "fullscreen"
  | "profile"
  | "calendar"
  | "settings";

const RADIX_MAP: Partial<
  Record<ArchiveIconName, React.ComponentType<{ width?: number; height?: number; className?: string }>>
> = {
  prev: TrackPreviousIcon,
  next: TrackNextIcon,
  rewind: DoubleArrowLeftIcon,
  ffwd: DoubleArrowRightIcon,
  repeat: LoopIcon,
  "volume-high": SpeakerLoudIcon,
  "volume-mid": SpeakerModerateIcon,
  "volume-low": SpeakerQuietIcon,
  mute: SpeakerOffIcon,
  "heart-filled": HeartFilledIcon,
  queue: ListBulletIcon,
  comment: ChatBubbleIcon,
  device: DesktopIcon,
  home: HomeIcon,
  library: BoxArchiveIcon,
  fullscreen: EnterFullScreenIcon,
  profile: PersonIcon,
  calendar: CalendarIcon,
  settings: GearIcon,
};

const HAIRLINE_SVG: Partial<Record<ArchiveIconName, React.ReactNode>> = {
  heart: (
    <path d="M12 20.25l-1.45-1.32C5.4 14.25 2 11.18 2 7.4 2 4.34 4.4 2 7.45 2c1.74 0 3.41.81 4.55 2.09A6.04 6.04 0 0 1 16.55 2C19.6 2 22 4.34 22 7.4c0 3.78-3.4 6.85-8.55 11.54L12 20.25z" />
  ),
  add: (
    <>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </>
  ),
  shuffle: (
    <>
      <polyline points="16 3 21 3 21 8" />
      <line x1="4" y1="20" x2="21" y2="3" />
      <polyline points="21 16 21 21 16 21" />
      <line x1="15" y1="15" x2="21" y2="21" />
      <line x1="4" y1="4" x2="9" y2="9" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </>
  ),
  close: (
    <>
      <line x1="6" y1="6" x2="18" y2="18" />
      <line x1="18" y1="6" x2="6" y2="18" />
    </>
  ),
  play: <polygon points="6 4.5 20 12 6 19.5 6 4.5" />,
  pause: (
    <>
      <rect x="6" y="5" width="4" height="14" />
      <rect x="14" y="5" width="4" height="14" />
    </>
  ),
};

interface ArchiveIconProps {
  name: ArchiveIconName;
  size?: number;
  className?: string;
}

export function ArchiveIcon({ name, size = 15, className }: ArchiveIconProps) {
  const mergedClass =
    name === "play" || name === "pause"
      ? className
        ? `archive-icon-play ${className}`
        : "archive-icon-play"
      : className;

  const hairlineContent = HAIRLINE_SVG[name];
  if (hairlineContent) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        className={mergedClass}
        aria-hidden="true"
      >
        {hairlineContent}
      </svg>
    );
  }

  const Icon = RADIX_MAP[name];
  if (!Icon) return null;
  return <Icon width={size} height={size} className={mergedClass} aria-hidden="true" />;
}