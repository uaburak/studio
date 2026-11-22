/**
 * The one person customers are sent to (docs/MUSTERI-PANELI-PLANI.md §7). Kept in one place:
 * the chat's "Lütfen Burak ile iletişime geçin" card and replies written on the Mac use it.
 */
export const CONTACT = {
  name: "Burak KOÇ",
  /** Shown to people. */
  phoneDisplay: "0540 010 0040",
  /** E.164 without "+", for tel: and wa.me links. */
  phoneE164: "905400100040",
} as const;

export const contactLinks = () => ({
  name: CONTACT.name,
  phone: CONTACT.phoneDisplay,
  call: `tel:+${CONTACT.phoneE164}`,
  whatsapp: `https://wa.me/${CONTACT.phoneE164}`,
});
