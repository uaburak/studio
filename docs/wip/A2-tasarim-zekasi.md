# A2 — Ortak tasarım zekâsı (TAMAMLANDI)

Durum (2026-11-24): `gemini` (A3 + A1) üstüne rebase edildi ve kalan tüm parçalar tamamlandı.

Tamamlananlar:

- `apps/worker/src/generate/craft/` modülü (tasarım rehberi, 18 yerleşim arketipi, yasaklı görünümler, yön planlama, bağımsız görsel hakem, döngü).
- HTML, SVG ve Kod motorları tasarım zekâsına bağlı; varyantlar farklı yön alıyor; foto-önce ve tasarım eforu bağlı.
- Tasarım kiti: `url()` marka/medya dosyaları ve zararsız `data:` dokuları, boş yuva üstü yazı kuralı, işaretli bindirme (`data-allow-overlap`).
- Gevşetilmiş marka sistemi (`brand/handler.ts`, `@studio/design-kit/brand`): koyu/renkli zemin (`ground-dark`, `ground-color`), ikincil vurgu (`accent-2` / `usage.accentSecondary`), rozet/bant/imza isteğe bağlı, 7 renk rolü zorlaması yok.
- Referans postlar (`craft/references.ts` + `agent/references/README.md`): marka kiti örnekleri + onaylı/zamanlanmış/yayınlanmış Studio postları + arketip klasörleri.
- Gemini yedeği Pro (`DESIGN_GEMINI_ALIAS = "gemini-pro"`): HTML, SVG, Kod, Wecra, şablon üretimi ve marka analizinde etkin.
- Wecra craft bağlantısı (`craft/wecra.ts`): `AgentRuntime` açılışında `registerWecraCraft` ile `setWecraCraft` bir kez çağrılır.
- Skill ve sohbet metinleri (`agent/skills/carousel/SKILL.md`, `apps/worker/src/chat/prompt.ts`): eski "ikon çizilemez" kısıtı kaldırıldı.
- Belge (`docs/URETIM-RESIM.md`).
