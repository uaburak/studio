/**
 * Checks every design path (HTML, template, Wecra, SVG, code) runs before any model work, so a
 * job that the API would refuse at the end (409 on a new version) fails at once, with why.
 */
import type { Content } from "@studio/contract";

/** A published post (or one being published) gets no new design version. */
export function assertDesignable(content: Pick<Content, "title" | "status">): void {
  if (content.status === "published")
    throw new Error(
      `“${content.title}” yayınlandı; yayındaki post yeniden tasarlanamaz. Yeni bir tasarım için postu çoğaltın. Post üretilmedi.`,
    );
  if (content.status === "publishing")
    throw new Error(
      `“${content.title}” şu anda yayınlanıyor; yayın sürerken yeniden tasarlanamaz. Post üretilmedi.`,
    );
}
