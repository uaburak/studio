// The app tour ("Uygulama turu"): a few marks on the real screen, one part at a time. Pure:
// the steps, the lit hole and where the card sits beside it. tour.tsx draws it and skips a
// step whose part is not on screen (never an error).

export type TourSide = "right" | "left" | "top" | "bottom";

/** What the screen needs before a step can point at its part. */
export type TourPrepare = "new-chat" | "sidebar" | "details-panel";

export interface TourStep {
  id: string;
  /** `[data-tour="…"]` on screen. */
  target: string;
  title: string;
  text: string;
  side: TourSide;
  prepare: TourPrepare[];
}

export const TOUR_STEPS: TourStep[] = [
  {
    id: "composer",
    target: "composer",
    title: "Sohbet kutusu",
    text: "Ne istediğini buraya yaz: “Bu ayın postlarını planla” gibi. Studio planlar, üretir ve onayına sunar. Yeni sohbet için ⌘N.",
    side: "top",
    prepare: ["new-chat"],
  },
  {
    id: "model",
    target: "model",
    title: "Model seçimi",
    text: "Sohbetin hangi yapay zekâyla ve ne kadar özenle çalışacağını buradan seçersin.",
    side: "top",
    prepare: ["new-chat"],
  },
  {
    id: "brands",
    target: "brands",
    title: "Markalar",
    text: "Her markanın kiti, profili, ürünleri ve bağlı hesapları burada. Çalıştığın markayı alttaki menüden değiştirirsin.",
    side: "right",
    prepare: ["sidebar"],
  },
  {
    id: "chats",
    target: "chats",
    title: "Sohbetler",
    text: "Sohbetlerin markaya göre gruplanır; eskilerine buradan dönersin.",
    side: "right",
    prepare: ["sidebar"],
  },
  {
    id: "posts",
    target: "posts",
    title: "Postlar ve onaylar",
    text: "Üretilen postlar Profil'de. Onay bekleyenleri burada gözden geçirir, onaylar ya da düzeltirsin.",
    side: "right",
    prepare: ["sidebar"],
  },
  {
    id: "calendar",
    target: "calendar",
    title: "Takvim",
    text: "Onaylanan postlar takvimde; yayın zamanını ve durumunu buradan izlersin.",
    side: "right",
    prepare: ["sidebar"],
  },
  {
    id: "media",
    target: "media",
    title: "Medya",
    text: "Görseller, videolar ve müzikler bir arada: ürettiklerin ve yüklediklerin.",
    side: "right",
    prepare: ["sidebar"],
  },
  {
    id: "panel",
    target: "panel",
    title: "Sağ panel",
    text: "Ayrıntılar: onay bekleyenler, bu Mac'in durumu, kullanım ve bağlı hesaplar. ⌥⌘I ile açıp kapatırsın.",
    side: "left",
    prepare: ["details-panel"],
  },
  {
    id: "mac-switches",
    target: "mac-switches",
    title: "Mac anahtarları",
    text: "“Aynı Wi-Fi” ve “Uzaktan erişim” iPhone'unun bu Mac'e nasıl ulaşacağını belirler. İkisi de kapalıyken dışarıdan kimse bağlanamaz.",
    side: "left",
    prepare: ["details-panel"],
  },
  {
    id: "settings",
    target: "settings",
    title: "Ayarlar",
    text: "Yapay zekâ, çıktı klasörü, hesaplar ve geri kalan her şey Ayarlar'da (⌘,). Bu turu Yardım menüsünden yeniden açabilirsin.",
    side: "top",
    prepare: ["sidebar"],
  },
];

export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** The lit hole around the part (a little air, kept inside the window). */
export function spotlightBox(target: Box, viewport: { width: number; height: number }, pad = 6) {
  const top = Math.max(4, target.top - pad);
  const left = Math.max(4, target.left - pad);
  const right = Math.min(viewport.width - 4, target.left + target.width + pad);
  const bottom = Math.min(viewport.height - 4, target.top + target.height + pad);
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

const OPPOSITE: Record<TourSide, TourSide> = {
  right: "left",
  left: "right",
  top: "bottom",
  bottom: "top",
};

/**
 * Where the card goes: on the step's side of the lit part when it fits, else the opposite side,
 * else whichever side fits; always kept inside the window with a margin.
 */
export function placeCard(
  hole: Box,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  preferred: TourSide,
  gap = 14,
  margin = 12,
): { top: number; left: number; side: TourSide } {
  const fits: Record<TourSide, boolean> = {
    right: hole.left + hole.width + gap + card.width + margin <= viewport.width,
    left: hole.left - gap - card.width - margin >= 0,
    top: hole.top - gap - card.height - margin >= 0,
    bottom: hole.top + hole.height + gap + card.height + margin <= viewport.height,
  };
  const order: TourSide[] = [preferred, OPPOSITE[preferred], "bottom", "top", "right", "left"];
  const side = order.find((s) => fits[s]) ?? preferred;
  let top: number;
  let left: number;
  if (side === "right" || side === "left") {
    left = side === "right" ? hole.left + hole.width + gap : hole.left - gap - card.width;
    top = hole.top + hole.height / 2 - card.height / 2;
  } else {
    top = side === "bottom" ? hole.top + hole.height + gap : hole.top - gap - card.height;
    left = hole.left + hole.width / 2 - card.width / 2;
  }
  const clamp = (value: number, size: number, room: number) =>
    Math.round(Math.min(Math.max(value, margin), Math.max(margin, room - size - margin)));
  return {
    top: clamp(top, card.height, viewport.height),
    left: clamp(left, card.width, viewport.width),
    side,
  };
}
