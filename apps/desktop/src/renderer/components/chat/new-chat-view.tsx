// The empty chat (Wecra "Chat – Boş"): Studio mark, greeting, one status line and suggestion
// pills in the middle (and the setup guide's "Kurulumu tamamla" list while something it skipped
// is still missing); the composer at the bottom. The first send creates the conversation
// (with the brand picked in the title menu; none on the sidebar's Genel side, where the agent
// reaches every brand and sets new ones up), sends the message and opens it. With no brand yet
// it offers to set one up from an Instagram account or a website. A send that fails
// after the conversation was made reuses it on the next try (its brand follows the title menu),
// and a conversation left empty when the view goes away is archived — no empty chats remain.
import type { Conversation } from "@studio/contract";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DemoChat } from "../../features/chat-demo/demo-chat.tsx";
import { isDemoCommand } from "../../features/chat-demo/script.ts";
import { newChatBrandId, useChatScope } from "../../features/chat-scope.ts";
import { useMentionCandidates } from "../../features/mentions/mentions-data.ts";
import { SetupReminder } from "../../features/onboarding/setup-reminder.tsx";
import { type ErrorDescription, explainError, useApi } from "../../lib/api.ts";
import { saveChoicePatch } from "../../lib/models.ts";
import type { OutgoingMessage } from "../../lib/transcript.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useChatDraft } from "../../state/chat-draft.ts";
import { useOwnerName } from "../../state/owner-name.ts";
import {
  isHostUp,
  useAccounts,
  useAgentChoice,
  useBrands,
  useConversationUpdater,
  useHost,
  useJobs,
  useSettings,
} from "../../state/studio.tsx";
import { Button } from "../ui/controls.tsx";
import { ErrorDetail } from "../ui/error-detail.tsx";
import { StudioMark } from "../ui/icons.tsx";
import { COLUMN } from "./chat-view.tsx";
import { Composer, type ComposerHandle } from "./composer.tsx";
import { StatusLine } from "./status-line.tsx";

const SUGGESTIONS = ["Bu ayın postlarını planla", "Reels fikri üret"];

/** Genel (no brand): pills about every brand, or setting a new one up. */
const GENERAL_SUGGESTIONS = ["Yeni marka kur", "Markalarımın bu haftasını özetle"];

/** The pill offered while there is no brand at all, and the text it puts in the composer. */
export const SETUP_SUGGESTION = {
  label: "Markamı kur",
  text: "Markamı kur: Instagram hesabım @",
} as const;

/** Why an image cannot go in Genel (shown on the paperclip and when one is sent anyway). */
export const GENERAL_ATTACH_REASON =
  "Genel sohbete görsel eklenemez: kenar çubuğundan Marka'ya geç ya da başlıktaki menüden bir marka seç.";

export function NewChatView() {
  const api = useApi();
  const host = useHost();
  const { update } = useSettings();
  const brands = useBrands();
  const accounts = useAccounts();
  const { presence } = useJobs();
  const currentBrandId = useAppStore((s) => s.currentBrandId);
  const scope = useChatScope();
  const general = scope === "general";
  // The brand the chat goes with: none in Genel.
  const brandId = newChatBrandId(scope, currentBrandId);
  const entities = useMentionCandidates(brandId);
  const setCurrentBrand = useAppStore((s) => s.setCurrentBrand);
  const navigate = useAppStore((s) => s.navigate);
  const focusSignal = useAppStore((s) => s.focusComposer);
  const updateCached = useConversationUpdater();
  const [choice, setChoice] = useAgentChoice(null);
  const [error, setError] = useState<ErrorDescription | null>(null);
  const [busy, setBusy] = useState(false);
  /** "/demo": the local test conversation is on screen (features/chat-demo). */
  const [demo, setDemo] = useState(false);
  const composer = useRef<ComposerHandle | null>(null);
  /** A first send that failed after the conversation was made reuses it. */
  const created = useRef<{ id: string; brandId: string | null } | null>(null);

  // Leaving with a conversation that never got its first message: archive it (no empty chats).
  useEffect(
    () => () => {
      const left = created.current;
      created.current = null;
      if (left)
        void api.conversations.update(left.id, { status: "archived" }).catch(() => undefined);
    },
    [api],
  );

  useLayoutEffect(() => {
    composer.current?.focus();
  }, [focusSignal]);

  // "Sohbette aç" / "+ Yeni post": start with the text they prepared.
  const draft = useChatDraft((s) => s.text);
  useLayoutEffect(() => {
    if (draft === null) return;
    const text = useChatDraft.getState().take();
    if (text !== null) composer.current?.setText(text);
    composer.current?.focus();
  }, [draft]);

  const active = (brands.data ?? []).filter((b) => b.status === "active");
  // Default brand (Marka): the last one used, else the first.
  useLayoutEffect(() => {
    if (!brands.data || general) return;
    if (!currentBrandId || !active.some((b) => b.id === currentBrandId))
      setCurrentBrand(active[0]?.id ?? null);
  }, [brands.data, currentBrandId, active, setCurrentBrand, general]);

  const brand = active.find((b) => b.id === brandId);
  const connected = (accounts.data ?? []).filter(
    (a) => a.brandId === brandId && a.status === "connected",
  ).length;
  // No brand at all yet: Genel offers to set one up from an Instagram account or a website.
  const noBrands = brands.data !== undefined && active.length === 0;
  const suggestions = general
    ? noBrands
      ? [SETUP_SUGGESTION]
      : GENERAL_SUGGESTIONS.map((s) => ({ label: s, text: s }))
    : SUGGESTIONS.map((s) => ({ label: s, text: s }));
  const name = useOwnerName();
  const up = isHostUp(host);
  const statusParts = [
    general
      ? noBrands
        ? "Instagram hesabınızı (@...) ya da web sitenizi yazın, markanızı kurayım"
        : "Genel sohbet · bütün markalar"
      : brand
        ? `${brand.name} seçili`
        : "Marka seçilmedi",
    brand ? `${connected} hesap bağlı` : null,
    presence ? (presence.online ? "Mac hazır" : "Mac çevrimdışı") : null,
  ].filter(Boolean);

  const send = async (message: OutgoingMessage): Promise<boolean> => {
    if (busy) return false;
    // "/demo" or "/test": a local test conversation instead (nothing is sent or created).
    if (message.attachments.length === 0 && isDemoCommand(message.text)) {
      setError(null);
      setDemo(true);
      return true;
    }
    setBusy(true);
    setError(null);
    try {
      // Nothing is created for a send that cannot go: images need the chat's brand.
      if (message.attachments.length > 0 && !brandId) {
        setError({
          message: general
            ? GENERAL_ATTACH_REASON
            : "Görsel göndermek için önce başlıktaki menüden bir marka seç.",
          detail: null,
        });
        return false;
      }
      let conversation: Conversation;
      const previous = created.current;
      if (previous) {
        // The empty conversation of a failed try: its brand follows the title menu.
        conversation =
          brandId && previous.brandId !== brandId
            ? await api.conversations.update(previous.id, { brandId })
            : await api.conversations.get(previous.id);
        created.current = { id: conversation.id, brandId: conversation.brandId };
      } else {
        const title = message.text.trim().slice(0, 60);
        conversation = await api.conversations.create({
          ...(brandId ? { brandId } : {}),
          ...(title ? { title } : {}),
        });
        created.current = { id: conversation.id, brandId: conversation.brandId };
      }
      await api.conversations.messages.send(conversation.id, {
        ...(message.text ? { text: message.text } : {}),
        ...(message.attachments.length ? { attachments: message.attachments } : {}),
        clientMessageId: message.clientMessageId,
        model: choice.model,
        effort: choice.effort,
      });
      created.current = null;
      // Only a conversation with its first message shows in the list.
      updateCached(conversation);
      update(saveChoicePatch(choice, conversation.id));
      navigate({ kind: "conversation", id: conversation.id });
      return true;
    } catch (e) {
      setError(explainError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (demo) return <DemoChat brandId={brandId} onExit={() => setDemo(false)} />;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-24">
        <StudioMark size={44} />
        <h1 className="mt-4 text-display font-semibold text-fg">
          {name ? `Bugün ne üretelim, ${name}?` : "Bugün ne üretelim?"}
        </h1>
        <p className="mt-2.5 text-body text-fg-2">
          {up
            ? statusParts.join(" · ")
            : host?.status.kind === "error"
              ? "Studio sunucusu başlatılamadı"
              : "Studio sunucusu hazırlanıyor…"}
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {suggestions.map((s) => (
            <Button
              key={s.label}
              variant="secondary"
              onClick={() => {
                composer.current?.setText(s.text);
                composer.current?.focus();
              }}
            >
              {s.label}
            </Button>
          ))}
        </div>
        <SetupReminder />
      </div>
      <div className={`${COLUMN} pb-2.5`} data-tour="composer">
        {error && (
          <div className="mb-2 px-3 text-footnote text-danger" role="alert">
            {error.message}
            <ErrorDetail detail={error.detail} />
          </div>
        )}
        <Composer
          ref={composer}
          placeholder="Bir şey sor…"
          working={false}
          disabled={!up}
          brandId={brandId}
          entities={entities}
          attachDisabledReason={
            brandId
              ? null
              : general
                ? GENERAL_ATTACH_REASON
                : "Görsel eklemek için önce başlıktaki menüden bir marka seç."
          }
          onSend={(message) => send(message)}
        />
        <div className="mt-1.5">
          <StatusLine choice={choice} onChoice={setChoice} presence={presence} />
        </div>
      </div>
    </div>
  );
}
