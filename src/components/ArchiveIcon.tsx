import React from "react";
import {
  PlayIcon,
  PauseIcon,
  TrackPreviousIcon,
  TrackNextIcon,
  DoubleArrowLeftIcon,
  DoubleArrowRightIcon,
  ShuffleIcon,
  LoopIcon,
  SpeakerLoudIcon,
  SpeakerModerateIcon,
  SpeakerQuietIcon,
  SpeakerOffIcon,
  HeartIcon,
  HeartFilledIcon,
  PlusIcon,
  ListBulletIcon,
  ChatBubbleIcon,
  DesktopIcon,
  HomeIcon,
  MagnifyingGlassIcon,
  ArchiveIcon as BoxArchiveIcon,
  Cross2Icon,
  EnterFullScreenIcon,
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
  | "fullscreen";

const ICON_MAP: Record<
  ArchiveIconName,
  React.ComponentType<{ width?: number; height?: number; className?: string }>
> = {
  play: PlayIcon,
  pause: PauseIcon,
  prev: TrackPreviousIcon,
  next: TrackNextIcon,
  rewind: DoubleArrowLeftIcon,
  ffwd: DoubleArrowRightIcon,
  shuffle: ShuffleIcon,
  repeat: LoopIcon,
  "volume-high": SpeakerLoudIcon,
  "volume-mid": SpeakerModerateIcon,
  "volume-low": SpeakerQuietIcon,
  mute: SpeakerOffIcon,
  heart: HeartIcon,
  "heart-filled": HeartFilledIcon,
  add: PlusIcon,
  queue: ListBulletIcon,
  comment: ChatBubbleIcon,
  device: DesktopIcon,
  home: HomeIcon,
  search: MagnifyingGlassIcon,
  library: BoxArchiveIcon,
  close: Cross2Icon,
  fullscreen: EnterFullScreenIcon,
};

interface ArchiveIconProps {
  name: ArchiveIconName;
  size?: number;
  className?: string;
}

export function ArchiveIcon({ name, size = 15, className }: ArchiveIconProps) {

  const Icon = ICON_MAP[name];
  const mergedClass =
    name === "play" || name === "pause"
      ? className
        ? `archive-icon-play ${className}`
        : "archive-icon-play"
      : className;

  return <Icon width={size} height={size} className={mergedClass} aria-hidden="true" />;
}
