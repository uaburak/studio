// The reply's own cards and lines: the consent card ("Bir kez izin ver"), the agent's error, the
// grey notices and the conversation's system lines. The question card is question-card.tsx, the
// plan's card plan-card.tsx.
import type { ConsentPart, ErrorPart, Message } from "@studio/contract";
import { useState } from "react";
import type { ConversationController } from "../../state/conversation.ts";
import { Button } from "../ui/controls.tsx";
import { IconCircleX, IconClose } from "../ui/icons.tsx";
import { CheckMark } from "./fold.tsx";

/** What the cards need from a conversation (the gallery passes a stub). */
export type CardActions = Pick<
  ConversationController,
  "acceptAndGenerate" | "acceptPlan" | "generatePlan" | "rejectPlan" | "decideConsent" | "answerAll"
>;

const CONSENT_OUTCOME: Record<Exclude<ConsentPart["state"], "pending">, string> = {
  allowed: "İzin verildi",
  denied: "Reddedildi",
  expired: "Süresi doldu",
};

/**
 * "May I do this?" — Reddet / Bir kez izin ver, in the question card's quiet frame (2026-12-07,
 * Burak: "o garip koyu turuncu izin kısmı"): grey words above, the buttons at the top right, only
 * the main button orange. Decided, it is one quiet line; what the allowed work makes shows at the
 * end of the turn, not here.
 */
export function ConsentCard({
  message,
  consent,
  busy,
  controller,
}: {
  message: Message;
  consent: ConsentPart;
  busy: boolean;
  controller: CardActions;
}) {
  if (consent.state !== "pending") {
    return (
      <div
        data-consent={consent.state}
        className="my-1.5 flex min-h-7 items-center gap-2 text-body"
      >
        <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
          {consent.state === "allowed" ? (
            <CheckMark />
          ) : (
            <IconClose size={13} className="text-fg-3" />
          )}
        </span>
        <span className="min-w-0 truncate text-fg-2">{consent.title}</span>
        <span className="shrink-0 text-fg-3">· {CONSENT_OUTCOME[consent.state]}</span>
      </div>
    );
  }
  return (
    <div className="my-3.5" data-consent="pending">
      <div className="mb-1.5 text-caption text-fg-3">İznin bekleniyor</div>
      <div className="flex items-start gap-3 rounded-[12px] border border-hairline px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-heading font-semibold text-fg">{consent.title}</div>
          {consent.detail && (
            <div className="selectable mt-0.5 text-body whitespace-pre-wrap text-fg-2">
              {consent.detail}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void controller.decideConsent(message, consent, false)}
          >
            Reddet
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void controller.decideConsent(message, consent, true)}
          >
            Bir kez izin ver
          </Button>
        </div>
      </div>
    </div>
  );
}

/** The agent's error; on the last reply "Yeniden dene" sends the last user message again. */
export function ErrorBlock({
  error,
  onRetry,
}: {
  error: ErrorPart;
  onRetry?: (() => Promise<unknown>) | undefined;
}) {
  const [retrying, setRetrying] = useState(false);
  return (
    <div className="my-3.5 flex items-start gap-2 rounded-[12px] border border-hairline px-4 py-2.5 text-body text-fg">
      <IconCircleX size={15} className="mt-[1px] shrink-0 text-danger" />
      <span className="selectable min-w-0 flex-1">{error.message}</span>
      {onRetry && (
        <Button
          size="sm"
          variant="secondary"
          disabled={retrying}
          className="-my-0.5 shrink-0"
          onClick={() => {
            setRetrying(true);
            void onRetry().finally(() => setRetrying(false));
          }}
        >
          {retrying ? "Gönderiliyor…" : "Yeniden dene"}
        </Button>
      )}
    </div>
  );
}

export function NoticeLine({ text }: { text: string }) {
  return <div className="my-3 text-body text-fg-3">{text}</div>;
}

/** Small secondary system line ("Zamanlanmış post yayınlandı · Instagram"). */
export function EventLine({ text }: { text: string }) {
  return <div className="my-3.5 text-body text-fg-2">{text}</div>;
}
