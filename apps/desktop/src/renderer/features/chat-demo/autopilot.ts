// The simulated user on screen: types into the real composer and presses the real buttons of the
// cards (an option row, "Diğer" and its field, İleri / Gönder / Atla, "Bir kez izin ver", "Onayla
// ve üret", a picture's "⋯" menu and its Sakla / Sil, a card's "Onayla", "Yeniden dene" on a
// failed frame or reply, "Durdur"), so every answer goes through the same handlers as a click.
// When a control is not on screen the step falls back to the engine.
import { requestComposerAttach } from "../../lib/asset-drag.ts";
import type { DemoScript, DemoStep } from "./script.ts";

export interface Pilot {
  /** The demo's chat (only controls inside it are used). */
  root(): HTMLElement | null;
  /** Run `fn` after `ms` (scaled by the player's speed; cancelled when it stops). */
  later(ms: number, fn: () => void): void;
  /** The step's control was not there: play it without the screen. */
  fallback(): void;
  /** Labels of option ids of the open question card. */
  optionLabels(ids: readonly string[]): string[];
  /** The message that carries a picture card (its cell in the chat), once it arrived. */
  cardMessage(approvalId: string): string | null;
  /** The title of the post a picture card is for (its tile's name). */
  cardTitle(approvalId: string): string | null;
  /** The post a job works on. */
  jobPost(jobId: string): string | null;
  readonly script: DemoScript;
}

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(el) as object;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Types `text` into `find()` over `duration` ms, a few letters at a time. */
function typeInto(
  pilot: Pilot,
  find: () => HTMLInputElement | HTMLTextAreaElement | null,
  text: string,
  duration: number,
  done?: () => void,
): void {
  const pieces = Math.max(1, Math.min(text.length, 24));
  const size = Math.ceil(text.length / pieces);
  for (let i = 1; i <= pieces; i++) {
    pilot.later((duration * i) / pieces, () => {
      const el = find();
      if (!el) return;
      el.focus();
      setValue(el, text.slice(0, Math.min(text.length, i * size)));
      if (i === pieces) done?.();
    });
  }
}

function buttons(root: ParentNode): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>("button")];
}

function text(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function byText(root: ParentNode, match: (t: string) => boolean): HTMLButtonElement | null {
  return buttons(root).find((b) => !b.disabled && match(text(b))) ?? null;
}

/** The question card waiting for an answer (the last one on screen). */
function openCard(root: ParentNode): HTMLFieldSetElement | null {
  const cards = root.querySelectorAll<HTMLFieldSetElement>('fieldset[aria-label="Ajanın sorusu"]');
  return cards[cards.length - 1] ?? null;
}

/** Click what `find` returns after `ms`; nothing there then: the engine plays the step. */
function clickLater(pilot: Pilot, ms: number, find: () => HTMLElement | null): void {
  pilot.later(ms, () => {
    const el = find();
    if (el) el.click();
    else pilot.fallback();
  });
}

/** Plays a user step on screen. False: its control is not there (the caller falls back). */
export function playOnScreen(step: DemoStep, pilot: Pilot, stepMs: number): boolean {
  const root = pilot.root();
  if (!root) return false;
  switch (step.do) {
    case "user": {
      const find = () =>
        pilot.root()?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Mesaj"]') ?? null;
      if (!find()) return false;
      if (step.attach?.length) {
        const payloads = step.attach.flatMap((id) => {
          const image = pilot.script.images.find((i) => i.id === id);
          return image
            ? [
                {
                  assetId: image.id,
                  brandId: pilot.script.conversation.brandId,
                  mimeType: image.real ? "image/png" : "image/svg+xml",
                  filename: image.filename,
                  width: image.width,
                  height: image.height,
                },
              ]
            : [];
        });
        requestComposerAttach(payloads);
      }
      typeInto(pilot, find, step.text, stepMs * 0.55);
      clickLater(pilot, stepMs * 0.8, () => {
        const r = pilot.root();
        const send = r?.querySelector<HTMLButtonElement>('button[aria-label="Gönder"]');
        return send && !send.disabled ? send : null;
      });
      return true;
    }
    case "pick": {
      const card = openCard(root);
      if (!card) return false;
      const labels = pilot.optionLabels(step.options);
      if (labels.length === 0) return false;
      labels.forEach((label, index) => {
        clickLater(pilot, index * stepMs * 0.2, () => {
          const c = openCard(pilot.root() ?? document);
          if (!c) return null;
          return (
            [...c.querySelectorAll<HTMLButtonElement>('[role="radio"],[role="checkbox"]')].find(
              (b) => text(b).startsWith(label),
            ) ?? null
          );
        });
      });
      return true;
    }
    case "other": {
      const card = openCard(root);
      // "Diğer" is its field: typing picks it.
      if (!card?.querySelector('textarea[placeholder="Kendi cevabını yaz"]')) return false;
      const field = () =>
        openCard(pilot.root() ?? document)?.querySelector<HTMLTextAreaElement>(
          'textarea[placeholder="Kendi cevabını yaz"]',
        ) ?? null;
      typeInto(pilot, field, step.text, stepMs * 0.6);
      return true;
    }
    case "type": {
      const card = openCard(root);
      const find = () =>
        openCard(pilot.root() ?? document)?.querySelector<HTMLTextAreaElement>(
          'textarea[placeholder="Kendi cevabını yaz"]',
        ) ?? null;
      if (!card || !find()) return false;
      typeInto(pilot, find, step.text, stepMs * 0.6);
      return true;
    }
    case "next":
    case "send":
    case "skip": {
      const card = openCard(root);
      const match =
        step.do === "skip"
          ? (t: string) => t === "Atla"
          : (t: string) => t.startsWith("İleri") || t.startsWith("Gönder");
      const button = card ? byText(card, match) : null;
      if (!button) return false;
      button.click();
      return true;
    }
    case "consent": {
      const allow = byText(root, (t) => t === "Bir kez izin ver");
      if (!allow) return false;
      const target = step.allow
        ? allow
        : allow.parentElement
          ? byText(allow.parentElement, (t) => t === "Reddet")
          : null;
      if (!target) return false;
      target.click();
      return true;
    }
    case "acceptPlan": {
      // A plan with product posts offers only "Onayla ve görselleriyle üret" (paid): its estimate
      // dialog is confirmed with the same label.
      const withImages = "Onayla ve görselleriyle üret";
      const labels = step.generate ? ["Onayla ve üret", withImages] : ["Yalnızca onayla (üretme)"];
      const button = byText(root, (t) => labels.includes(t));
      if (!button) return false;
      button.click();
      if (button.textContent?.trim() === withImages) {
        clickLater(pilot, stepMs * 0.45, () => {
          const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
          return dialog ? byText(dialog, (t) => t === withImages) : null;
        });
      }
      return true;
    }
    case "approve": {
      // The card the step names (its details and buttons), else any card on screen.
      const scope = (): ParentNode | null => {
        const r = pilot.root() ?? document;
        if (!step.id) return r;
        return r.querySelector(`[data-approval="${step.id}"]`)?.parentElement ?? null;
      };
      const approve = () => {
        const s = scope();
        return s ? byText(s, (t) => t === "Onayla" || /^\d+\. seçeneği onayla$/.test(t)) : null;
      };
      const pick = () => {
        if (!step.pick) return;
        scope()
          ?.querySelector<HTMLButtonElement>(
            `button[role="radio"][aria-label="Seçenek ${step.pick} seç"]`,
          )
          ?.click();
      };
      if (!approve()) {
        // A picture's decision is in its details: "⋯" on the plan's post → "Görsel ayrıntısı".
        const menus = [
          ...root.querySelectorAll<HTMLButtonElement>(
            '[data-testid="plan-board"] button[aria-label^="Post menüsü"][aria-expanded="false"]',
          ),
        ];
        const title = step.id ? pilot.cardTitle(step.id) : null;
        const own = title
          ? menus.find((b) => b.getAttribute("aria-label") === `Post menüsü: ${title}`)
          : null;
        const button = own ?? menus[menus.length - 1];
        if (!button) return false;
        button.click();
        clickLater(pilot, stepMs * 0.2, () => {
          const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
          return items.find((el) => text(el).startsWith("Görsel ayrıntısı")) ?? null;
        });
        clickLater(pilot, stepMs * 0.45, () => {
          pick();
          return approve();
        });
        return true;
      }
      if (step.pick) {
        pick();
        clickLater(pilot, stepMs * 0.45, approve);
      } else {
        clickLater(pilot, stepMs * 0.25, approve);
      }
      return true;
    }
    case "keep": {
      const messageId = pilot.cardMessage(step.approvalId);
      const trigger = messageId
        ? root.querySelector<HTMLButtonElement>(
            `[data-picture][data-message-id="${messageId}"] button[aria-label^="Görsel menüsü"]`,
          )
        : null;
      if (!trigger) return false;
      trigger.click();
      const label = step.keep ? "Sakla" : "Sil";
      clickLater(pilot, stepMs * 0.4, () => {
        const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        return items.find((el) => text(el).startsWith(label)) ?? null;
      });
      return true;
    }
    case "retryJob": {
      const contentId = pilot.jobPost(step.id);
      const frame = contentId
        ? root.querySelector<HTMLElement>(`[data-post-content="${contentId}"]`)
        : null;
      const button = frame ? byText(frame, (t) => t === "Yeniden dene") : null;
      if (!button) return false;
      button.click();
      return true;
    }
    case "retry": {
      // The failed reply's own (a failed frame's is `retryJob`).
      const all = buttons(root).filter(
        (b) => !b.disabled && text(b) === "Yeniden dene" && !b.closest("[data-post-content]"),
      );
      const button = all[all.length - 1] ?? null;
      if (!button) return false;
      button.click();
      return true;
    }
    case "stop": {
      const button = root.querySelector<HTMLButtonElement>('button[aria-label="Durdur"]');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    }
    default:
      return false;
  }
}
