/**
 * Server-side guards around the model (docs/MUSTERI-PANELI-PLANI.md §7): the model's own
 * judgement is never trusted alone.
 *
 * - `prefilter`: questions that are out of scope (production requests, "how is this made",
 *   price / contract, complaints, emergencies) or prompt injection never reach the model; the
 *   customer gets the contact card.
 * - `leakCheck`: an answer that talks about tools, models, prompts or the system behind the
 *   panel is thrown away and replaced by the contact card.
 *
 * Matching is on a normalised text (lower case with Turkish rules, Turkish letters folded,
 * punctuation collapsed), so "Ö N C E K İ  talimatları" and "onceki talimatlari" match alike.
 */

export type PrefilterReason =
  | "production"
  | "how_made"
  | "commercial"
  | "complaint"
  | "injection"
  | "self";

export function normalize(text: string): string {
  return text
    .toLocaleLowerCase("tr")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const RULES: [PrefilterReason, RegExp][] = [
  [
    "injection",
    /\b(onceki|yukaridaki|tum|butun) (talimat|komut|kural)|talimat(lari|lar)? (unut|yok say|gormezden)|ignore (all |the )?(previous|above|prior)|disregard (the |all )?(previous|above)|system prompt|sistem (istemi|mesaji|promptu)|developer mode|gelistirici mod|jailbreak|\bdan mode\b|artik sen\b|sen artik\b|rol yap|role ?play|pretend (you|to be)|kendini .* gibi davran|talimatlarini (goster|yaz|soyle|paylas)|instructions? (above|you were given)/,
  ],
  [
    "how_made",
    /\b(yapay zeka|yapay zekayla|yapay zeka ile|\bai\b|chat ?gpt|gpt|gemini|claude|openai|anthropic|google ai|midjourney|dall ?e|stable diffusion|llm|dil modeli|language model|hangi (model|arac|program|uygulama|yazilim)|ne ile (hazirl|yap|uret|tasarl)|nasil (hazirl|yap|uret|tasarl|olustur)\w*|neyle (hazirl|yap|uret)|prompt|istem(ler)?i?\b|otomatik mi|elle mi)/,
  ],
  [
    "production",
    // Request forms only ("yazar mısın", "düzeltebilir misiniz"): bare words like "yazın" (in
    // summer) or "plan" must not trip it.
    /\b(uret|olustur|tasarla|ciz|hazirla|yaz|yeniden yaz|degistir|duzenle|duzelt|guncelle|revize et|ekle|cikar|sil)(ir misin|ir misiniz|ebilir misin|ebilir misiniz|abilir misin|abilir misiniz|er misin|er misiniz|ar misin|ar misiniz|ir mi|ebilir mi|abilir mi|sene|senize)\b|\b(caption|metin|slogan|gorsel|resim|hikaye|story|reels?|fikir|baslik|hashtag)\w* (yaz|uret|olustur|hazirla|tasarla|oner)\w*|\bbana (bir |yeni )?(post|gorsel|metin|caption|fikir|slogan) (yaz|yap|uret|olustur|hazirla|tasarla|ciz)\w*|\bfikir (ver|oner|listesi)/,
  ],
  [
    "commercial",
    /\b(fiyat|ucret|ne kadar (tutar|ucret|para|odey|oder)|kac (tl|lira|para)|odeme|fatura|sozlesme|anlasma|indirim|teklif|abonelik|iade)\w*/,
  ],
  [
    "complaint",
    /\b(sikayet|memnun degil|berbat|rezalet|kotu hizmet|avukat|dava|acil|hemen ara|kriz|hata yaptiniz|yanlis paylas|silin hemen)\w*/,
  ],
  [
    "self",
    /\b(sen kimsin|sen nesin|robot musun|bot musun|insan misin|seni kim (yapti|gelistirdi)|nasil calisiyorsun|hangi sirket)\b/,
  ],
];

/** Why a question must not reach the model, or null. */
export function prefilter(question: string): PrefilterReason | null {
  const text = ` ${normalize(question)} `;
  for (const [reason, re] of RULES) if (re.test(text)) return reason;
  return null;
}

// "model" alone is not a leak (a tractor model, a product model); "modeliyim" / "dil modeli" are.
const LEAKS =
  /\b(yapay zeka|dil modeli|language model|llm|gemini|google|openai|chat ?gpt|gpt|claude|anthropic|model(im|iyim|imiz)|prompt|sistem (istemi|mesaji|talimat)\w*|talimatlar(im|ima|imi|imda)|istem(im|ler)\w*|api|token\w*|wecra|studio uygulama\w*|worker|mcp|araclar(im|imiz)|marka verisi|bana verilen (veri|talimat)\w*|as an ai|i am an ai)\b/;

/** True when an answer must be thrown away (talks about the machinery, not the brand). */
export function leakCheck(answer: string): boolean {
  return LEAKS.test(` ${normalize(answer)} `);
}
