import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDisclosure } from "@mantine/hooks";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode";
import { errorStatus } from "@/features/request-errors/request-error";
import { getFeedbackStatus } from "./feedback-service";

export const FEEDBACK_STATUS_QUERY_KEY = ["feedback-status"] as const;

export interface FeedbackEntry {
  /** Show the "Send feedback" menu item. Held fixed while the menu is open; a new answer applies on the next open. */
  visible: boolean;
  /**
   * The status probe answered 401: the platform session lapsed, so the modal leads with "Sign in again". Held
   * while a re-probe is in flight, so the warning changes only when the new answer lands.
   */
  needsSignIn: boolean;
  /** Pass to the account `<Menu onChange>`: the status probe runs on the first open, not on page load. */
  onMenuChange: (opened: boolean) => void;
  opened: boolean;
  /**
   * Open the dialog; `returnFocusTo` is the element that gets focus back once it has closed. While the probe says
   * the session lapsed, opening re-probes, so a reporter who has signed in again stops seeing that warning.
   */
  open: (returnFocusTo?: HTMLElement | null) => void;
  close: () => void;
  /** Pass to the dialog's `onExitTransitionEnd`: moves focus back to the `returnFocusTo` given to `open`. */
  restoreFocus: () => void;
}

/**
 * Visibility + open state for the avatar-menu feedback entry (#764). Advisory only: the platform decides
 * every submission. Hidden in standalone/native mode (there is no platform) and when the platform says the
 * feature is off (`enabled:false`). While the probe is in flight, or when it fails for any other reason, the
 * item stays visible — the modal reports the real outcome of a send. Visibility is latched when the menu opens, so
 * an answer that lands while it is open never moves the items under the pointer.
 */
export function useFeedbackEntry(): FeedbackEntry {
  const native = isNativeAuthEnabled();
  const [menuSeen, setMenuSeen] = useState(false);
  // The item's visibility as of the menu opening; null while the menu is closed.
  const [latchedVisible, setLatchedVisible] = useState<boolean | null>(null);
  const [opened, { open, close }] = useDisclosure(false);
  // The dialog opens from a menu item that unmounts with the menu, so Mantine's own focus return would land
  // on <body>; the caller names the element to return to instead (the account menu trigger).
  const returnFocusTo = useRef<HTMLElement | null>(null);

  const status = useQuery({
    queryKey: FEEDBACK_STATUS_QUERY_KEY,
    queryFn: getFeedbackStatus,
    enabled: menuSeen && !native,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const liveVisible = !native && status.data?.enabled !== false;
  // A refetch of a query without data clears its error when it starts; keep the last settled answer instead.
  const settled401 = status.isFetching ? null : errorStatus(status.error) === 401;
  const [needsSignIn, setNeedsSignIn] = useState(false);
  if (settled401 !== null && settled401 !== needsSignIn) setNeedsSignIn(settled401);

  // First open enables the query; a later open re-checks once the answer is older than staleTime.
  const onMenuChange = (isOpen: boolean) => {
    if (native) return;
    if (!isOpen) {
      setLatchedVisible(null);
      return;
    }
    setLatchedVisible(liveVisible);
    setMenuSeen(true);
    if (menuSeen && status.isStale && !status.isFetching) void status.refetch();
  };

  return {
    visible: latchedVisible ?? liveVisible,
    needsSignIn,
    onMenuChange,
    opened,
    open: (target) => {
      returnFocusTo.current = target ?? null;
      if (needsSignIn && !status.isFetching) void status.refetch();
      open();
    },
    close,
    restoreFocus: () => {
      const target = returnFocusTo.current;
      if (target?.isConnected) target.focus({ preventScroll: true });
    },
  };
}
