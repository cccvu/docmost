import { type RefObject, useEffect, useRef, useState } from "react";
import {
  Alert,
  Anchor,
  Button,
  Checkbox,
  Group,
  Modal,
  Radio,
  Stack,
  Text,
  TextInput,
  Textarea,
} from "@mantine/core";
import { useForm } from "@mantine/form";
import { useClipboard, useMediaQuery } from "@mantine/hooks";
import { zod4Resolver } from "mantine-form-zod-resolver";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { loginHrefWithReturn } from "@/lib/app-route";
import {
  buildFeedbackPayload,
  DESCRIPTION_MAX,
  EMPTY_FEEDBACK_DRAFT,
  feedbackFormSchema,
  TITLE_MAX,
  type FeedbackFormValues,
  type FeedbackPayload,
  type FeedbackType,
} from "./feedback.schema";
import { submitFeedback } from "./feedback-service";
import {
  classifyFeedbackError,
  formatWait,
  type FeedbackFailure,
} from "./feedback-errors";
import {
  FEEDBACK_STATUS_QUERY_KEY,
  type FeedbackEntry,
} from "./use-feedback-entry";
import { useCurrentPageId } from "./use-current-page-id";

const FIELD_IDS: Record<string, string> = {
  type: "feedback-type",
  title: "feedback-title",
  description: "feedback-description",
};

const PLACEHOLDERS: Record<FeedbackType | "", string> = {
  bug: "What happened, and what did you expect instead? Steps to reproduce help.",
  feature: "What would you like to be able to do, and why?",
  general: "Tell us what's on your mind.",
  "": "Tell us what's on your mind.",
};

// Mantine renders the radiogroup element itself and passes it no props, so it is marked required here.
function markRadioGroupRequired(root: HTMLDivElement | null) {
  root?.querySelector('[role="radiogroup"]')?.setAttribute("aria-required", "true");
}

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // crypto.randomUUID needs a secure context; fall back to getRandomValues (RFC 4122 v4 layout).
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Fork-owned "Send feedback" dialog (#764). Rendered as a SIBLING of the account menu and kept mounted, so
 * the draft (form state, idempotency key) survives closing the dialog; it is cleared only after a send
 * succeeds. Every outcome is an inline, focused message (role=alert / role=status), never a toast.
 */
export function FeedbackModal({ entry }: { entry: FeedbackEntry }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const fullScreen = useMediaQuery("(max-width: 48em)");
  const pageId = useCurrentPageId(entry.opened);
  const clipboard = useClipboard({ timeout: 2000 });

  const form = useForm<FeedbackFormValues>({
    validate: zod4Resolver(feedbackFormSchema),
    initialValues: EMPTY_FEEDBACK_DRAFT,
  });

  // One key per draft: every retry of the same draft resends the held body under the held key (so an
  // unconfirmed send is never duplicated), even when only the current page changed since; replaced after a
  // success. An edited draft gets a fresh key and body — the platform refuses a reused key with a different
  // body (409 idempotency_key_reused), and an edit is the reporter's new report.
  const heldRef = useRef<{
    key: string;
    draft: string;
    payload: FeedbackPayload;
  } | null>(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<FeedbackFailure | null>(null);
  const [sent, setSent] = useState<{ reference: string | null } | null>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  // "Send more feedback" and "Start a new report" unmount the focused button; focus moves into the fresh
  // form instead of <body>.
  const focusFormRef = useRef(false);

  // The status probe already saw a 401: lead with "Sign in again" instead of letting a send fail first.
  const leadsWithSignIn = !failure && !sent && entry.needsSignIn;
  const shown: FeedbackFailure | null =
    failure ?? (leadsWithSignIn ? { kind: "unauthenticated" } : null);

  // An alert that appears while the dialog is open takes focus; one already present when it opens is focused
  // by the dialog's focus trap (`data-autofocus`).
  useEffect(() => {
    if (failure || leadsWithSignIn) alertRef.current?.focus();
  }, [failure, leadsWithSignIn]);

  // A re-probe that clears the sign-in alert removes the focused element; focus moves to the first field.
  const signInShownRef = useRef(false);
  useEffect(() => {
    const wasShown = signInShownRef.current;
    signInShownRef.current = leadsWithSignIn;
    if (!wasShown || leadsWithSignIn || failure || sent) return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      document.getElementById(FIELD_IDS.type)?.focus();
    }
  }, [leadsWithSignIn, failure, sent]);

  useEffect(() => {
    if (sent) statusRef.current?.focus();
  }, [sent]);

  useEffect(() => {
    if (!focusFormRef.current || sent || failure) return;
    focusFormRef.current = false;
    document.getElementById(FIELD_IDS.type)?.focus();
  }, [sent, failure]);

  // A platform-coded 504: every same-key retry only answers 409/504 again, and an edited draft would be a new
  // key that can file the report twice. So the draft is frozen and nothing can be sent until the reporter
  // explicitly starts a new report; closing the dialog keeps this state.
  const sendClosed = failure?.kind === "outcome_unknown" && failure.final;

  function heldFor(values: FeedbackFormValues): {
    key: string;
    payload: FeedbackPayload;
  } {
    const draft = JSON.stringify([
      values.type,
      values.title.trim(),
      values.description.trim(),
      values.includePage,
    ]);
    if (!heldRef.current || heldRef.current.draft !== draft) {
      heldRef.current = {
        key: newIdempotencyKey(),
        draft,
        payload: buildFeedbackPayload(values, pageId),
      };
    }
    return heldRef.current;
  }

  async function onSubmit(values: FeedbackFormValues) {
    if (submittingRef.current || sendClosed) return;
    const { key, payload } = heldFor(values);
    submittingRef.current = true;
    setSubmitting(true);
    setFailure(null);
    try {
      const receipt = await submitFeedback(payload, key);
      heldRef.current = null;
      form.reset();
      setSent({
        reference:
          typeof receipt?.reference === "string" ? receipt.reference : null,
      });
      void queryClient.invalidateQueries({
        queryKey: FEEDBACK_STATUS_QUERY_KEY,
      });
    } catch (error) {
      setFailure(classifyFeedbackError(error, t));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  function onValidationFailure(errors: Record<string, unknown>) {
    const first = Object.keys(errors)[0];
    const id = first ? FIELD_IDS[first] : undefined;
    if (id) document.getElementById(id)?.focus();
  }

  function onClose() {
    entry.close();
    // The draft stays; a finished send or a stale error message does not (a final unknown outcome is not stale).
    setSent(null);
    if (!sendClosed) setFailure(null);
  }

  // The only way out of a final unknown outcome: an empty draft under a fresh key.
  function startNewReport() {
    heldRef.current = null;
    form.reset();
    focusFormRef.current = true;
    setFailure(null);
  }

  function fieldError(name: keyof FeedbackFormValues) {
    const error = form.errors[name];
    return error ? t(String(error)) : undefined;
  }

  return (
    <Modal
      opened={entry.opened}
      onClose={onClose}
      // The opener (a menu item) has unmounted; focus goes back to the account menu trigger instead.
      returnFocus={false}
      onExitTransitionEnd={entry.restoreFocus}
      title={t("Send feedback")}
      fullScreen={fullScreen}
      centered
      size="lg"
      closeButtonProps={{ "aria-label": t("Close") }}
    >
      {sent ? (
        <Stack>
          <Alert
            ref={statusRef}
            tabIndex={-1}
            color="green"
            role="status"
          >
            {sent.reference
              ? t("Thanks — sent. Reference {{reference}}", {
                  reference: sent.reference,
                })
              : t("Thanks — sent.")}
          </Alert>
          <Group justify="flex-end">
            <Button
              variant="default"
              onClick={() => {
                focusFormRef.current = true;
                setSent(null);
              }}
            >
              {t("Send more feedback")}
            </Button>
            <Button onClick={onClose}>{t("Close")}</Button>
          </Group>
        </Stack>
      ) : (
        <form onSubmit={form.onSubmit(onSubmit, onValidationFailure)} noValidate>
          <Stack>
            {shown && (
              <FailureAlert
                failure={shown}
                alertRef={alertRef}
                copyText={() =>
                  clipboard.copy(
                    `${form.values.title.trim()}\n\n${form.values.description.trim()}`,
                  )
                }
                copied={clipboard.copied}
                onStartNew={startNewReport}
              />
            )}

            <Radio.Group
              ref={markRadioGroupRequired}
              label={t("What kind of feedback?")}
              required
              readOnly={sendClosed}
              errorProps={{ role: "alert" }}
              {...form.getInputProps("type")}
              error={fieldError("type")}
            >
              <Group mt="xs">
                <Radio id={FIELD_IDS.type} value="bug" label={t("Bug")} />
                <Radio value="feature" label={t("Feature idea")} />
                <Radio value="general" label={t("Other")} />
              </Group>
            </Radio.Group>

            <TextInput
              id={FIELD_IDS.title}
              label={t("Summary")}
              required
              readOnly={sendClosed}
              maxLength={TITLE_MAX}
              description={`${form.values.title.length}/${TITLE_MAX}`}
              inputWrapperOrder={["label", "input", "description", "error"]}
              errorProps={{ role: "alert" }}
              {...form.getInputProps("title")}
              error={fieldError("title")}
            />

            <Textarea
              id={FIELD_IDS.description}
              label={t("Details")}
              required
              readOnly={sendClosed}
              placeholder={t(PLACEHOLDERS[form.values.type])}
              autosize
              minRows={5}
              maxRows={12}
              maxLength={DESCRIPTION_MAX}
              description={`${form.values.description.length}/${DESCRIPTION_MAX}`}
              inputWrapperOrder={["label", "input", "description", "error"]}
              errorProps={{ role: "alert" }}
              {...form.getInputProps("description")}
              error={fieldError("description")}
            />

            {pageId && (
              <Checkbox
                label={t("Include a link to this page")}
                disabled={sendClosed}
                {...form.getInputProps("includePage", { type: "checkbox" })}
              />
            )}

            <Text size="sm" c="dimmed">
              {t(
                "Your browser version is included. This goes to the development team — don't include passwords or confidential content.",
              )}
            </Text>

            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>
                {t("Close")}
              </Button>
              {!sendClosed && (
                <Button type="submit" loading={submitting}>
                  {shown ? t("Try again") : t("Send feedback")}
                </Button>
              )}
            </Group>
          </Stack>
        </form>
      )}
    </Modal>
  );
}

function FailureAlert({
  failure,
  alertRef,
  copyText,
  copied,
  onStartNew,
}: {
  failure: FeedbackFailure;
  alertRef: RefObject<HTMLDivElement | null>;
  copyText: () => void;
  copied: boolean;
  onStartNew: () => void;
}) {
  const { t } = useTranslation();
  const common = {
    ref: alertRef,
    tabIndex: -1,
    role: "alert" as const,
    "data-autofocus": true,
  };

  switch (failure.kind) {
    case "unauthenticated":
      return (
        <Alert {...common} color="yellow" title={t("Your session has expired")}>
          <Text size="sm">
            {t(
              "Sign in again in a new tab, then come back and select Try again. Your draft is kept.",
            )}
          </Text>
          <Anchor
            href={loginHrefWithReturn()}
            target="_blank"
            rel="noopener"
            size="sm"
          >
            {t("Sign in again")}
          </Anchor>
        </Alert>
      );
    case "rate_limited":
      return (
        <Alert {...common} color="yellow">
          <Text size="sm">
            {failure.waitSeconds === null
              ? t("You've reached the feedback limit for now. Please try again later.")
              : t(
                  "You've reached the feedback limit for now. Please try again in about {{wait}}.",
                  { wait: formatWait(failure.waitSeconds, t) },
                )}
          </Text>
          {failure.detail && (
            <Text size="sm" c="dimmed">
              {failure.detail}
            </Text>
          )}
        </Alert>
      );
    case "outcome_unknown":
      if (failure.final) {
        return (
          <Alert {...common} color="yellow" title={t("It may have arrived")}>
            <Text size="sm">
              {failure.reference
                ? t(
                    "We couldn't confirm your feedback arrived, and it may have. Please don't send it again. Reference {{reference}}",
                    { reference: failure.reference },
                  )
                : t(
                    "We couldn't confirm your feedback arrived, and it may have. Please don't send it again.",
                  )}
            </Text>
            <Button size="xs" variant="default" mt="xs" onClick={onStartNew}>
              {t("Start a new report")}
            </Button>
          </Alert>
        );
      }
      return (
        <Alert {...common} color="yellow">
          {t("We couldn't confirm it arrived. Trying again won't send it twice.")}
        </Alert>
      );
    case "in_flight":
      return (
        <Alert {...common} color="yellow">
          {t("It's still being sent. Wait a few seconds, then select Try again.")}
        </Alert>
      );
    case "unavailable":
      return (
        <Alert {...common} color="gray" title={t("Feedback is off right now")}>
          <Text size="sm">
            {t("Nothing was sent. Copy your text to keep it, and try again later.")}
          </Text>
          <Button size="xs" variant="default" mt="xs" onClick={copyText}>
            {copied ? t("Copied") : t("Copy text")}
          </Button>
        </Alert>
      );
    case "blocked":
      return (
        <Alert {...common} color="red">
          {t(
            "Something in your text was blocked; remove code snippets and try again.",
          )}
        </Alert>
      );
    default:
      return (
        <Alert {...common} color="red">
          {failure.message}
        </Alert>
      );
  }
}
