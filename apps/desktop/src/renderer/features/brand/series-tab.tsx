// Marka → Seri (Faz S, docs/PLAN-2026-11-25-seri-instagram.md): what Studio learned from the
// brand's posts — the next post's place (ground, family, phone frame), the rhythm it found, the
// style families with their example posts — and the owner's corrections: a family switched off,
// the rhythm off or the owner's own ground loop. Edited here on the Mac; the iPhone reads it.

import type { Brand, SeriesFamily, SeriesGround, SeriesSettings } from "@studio/contract";
import { useEffect, useState } from "react";
import { Button, cn, SegmentedControl, Spinner, Switch } from "../../components/ui/controls.tsx";
import { describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { DetailPanel, DetailRow } from "./detail-slot.tsx";
import { useSeriesActions, useSeriesProfile } from "./series-data.ts";
import {
  addCustomGround,
  confidenceText,
  GROUND_OPTIONS,
  GROUND_SWATCH,
  groundLabel,
  recentPosts,
  removeCustomGround,
  setRhythmMode,
  slotSentence,
  toggleFamily,
  type VoiceView,
  voiceView,
} from "./series-model.ts";

const RHYTHM_OPTIONS: { value: SeriesSettings["rhythm"]; label: string }[] = [
  { value: "auto", label: "Öğrenilen" },
  { value: "custom", label: "Elle" },
  { value: "off", label: "Kapalı" },
];

function Swatch({ ground, size = 14 }: { ground: SeriesGround | null; size?: number }) {
  return (
    <span
      aria-hidden
      className="inline-block shrink-0 rounded-full shadow-[inset_0_0_0_1px_var(--border-hairline)]"
      style={{
        width: size,
        height: size,
        background: ground ? GROUND_SWATCH[ground] : "transparent",
      }}
    />
  );
}

export function SeriesTab({
  brand,
  part,
}: {
  brand: Pick<Brand, "id">;
  /**
   * What Studio learned from the brand's posts, where it belongs: "design" (the next post, the
   * order of grounds, the kinds of post) in Tasarım, "voice" (how captions are written) in Yazım.
   * Neither: all of it.
   */
  part?: "design" | "voice";
}) {
  const design = part !== "voice";
  const voice = part !== "design";
  const query = useSeriesProfile(brand.id);
  const actions = useSeriesActions(brand.id);
  const [settings, setSettings] = useState<SeriesSettings | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "queued" | { error: string }>("idle");

  useEffect(() => {
    if (query.data && settings === null) setSettings(query.data.settings);
  }, [query.data, settings]);

  const save = async (next: SeriesSettings) => {
    setSettings(next);
    setState("saving");
    try {
      await actions.putSettings(next);
      setState("idle");
    } catch (error) {
      setState({ error: describeError(error) });
    }
  };
  const refresh = async () => {
    try {
      await actions.refresh();
      setState("queued");
    } catch (error) {
      setState({ error: describeError(error) });
    }
  };

  const data = query.data;
  const profile = data?.profile ?? null;
  /** The part open in the right panel: "next", "rhythm", "voice" or "family:<id>". */
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (part: string) => setOpen(open === part ? null : part);
  const brandVoice = profile ? voiceView(profile, settings ?? data?.settings ?? DEFAULTS) : null;
  const openFamily =
    (open?.startsWith("family:") && profile?.families.find((f) => `family:${f.id}` === open)) ||
    null;

  return (
    <div className="flex flex-col gap-3 pt-1">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-heading font-semibold text-fg">
            {part === "voice" ? "Postlardan öğrenilen ton" : "Postlardan öğrenilen düzen"}
          </h2>
          <p className="text-body text-fg-2">
            {part === "voice"
              ? "Studio, onaylı ve yayımlanmış postların açıklamalarından markanın nasıl yazdığını öğrenir; yeni açıklamalar bu tonda yazılır."
              : "Studio, onaylı ve yayımlanmış postlara sırasıyla bakar: hangi tarzlar var, zeminler nasıl sıralanıyor. Yeni postlar bu sırayı sürdürür."}
          </p>
        </div>
        {state === "saving" && (
          <span className="flex items-center gap-1.5 text-footnote text-fg-3">
            <Spinner size={11} /> Kaydediliyor
          </span>
        )}
        {state === "queued" && (
          <span className="text-footnote text-fg-3">Yeniden hesaplanıyor…</span>
        )}
        {typeof state === "object" && (
          <span className="text-footnote text-danger" role="alert">
            {state.error}
          </span>
        )}
        <Button size="sm" onClick={refresh}>
          Yeniden hesapla
        </Button>
      </div>

      {query.isPending && !query.error ? (
        <p className="flex items-center gap-2 text-body text-fg-3">
          <Spinner size={12} /> Yükleniyor…
        </p>
      ) : query.error ? (
        <p className="text-body text-danger" role="alert">
          Yüklenemedi: {describeError(query.error)}
        </p>
      ) : !profile ? (
        <div className="flex flex-col items-start gap-2 rounded-[12px] bg-field p-5 text-body text-fg-2">
          <p>Henüz öğrenilen bir şey yok.</p>
          <p className="text-footnote text-fg-3">
            Bir post onaylanınca ya da zamanlanınca kendiliğinden hesaplanır; şimdi hesaplatmak için
            “Yeniden hesapla”.
          </p>
        </div>
      ) : (
        <div className="flex flex-col">
          {design && (
            <DetailRow
              label="Sıradaki post"
              value={slotSentence(data?.next ?? null)}
              selected={open === "next"}
              onClick={() => toggle("next")}
            />
          )}
          {design && (
            <DetailRow
              label="Zemin sırası"
              detail="Açık ve koyu zeminlerin postlar arasındaki sırası."
              selected={open === "rhythm"}
              onClick={() => toggle("rhythm")}
              trailing={
                settings && (
                  <SegmentedControl<SeriesSettings["rhythm"]>
                    label="Ritim"
                    value={settings.rhythm}
                    onChange={(mode) => save(setRhythmMode(settings, mode, profile))}
                    options={RHYTHM_OPTIONS}
                  />
                )
              }
            />
          )}
          {voice && (
            <DetailRow
              label="Öğrenilen ton"
              value={
                brandVoice ? `${brandVoice.captioned} açıklamadan öğrenildi` : "Henüz öğrenilmedi"
              }
              selected={open === "voice"}
              onClick={() => toggle("voice")}
            />
          )}
          {design && profile.families.length > 0 && (
            <h3 className="pt-5 pb-1 text-body font-medium text-fg-2">
              Post tarzları (kapalı olan yeni postlarda kullanılmaz)
            </h3>
          )}
          {(design ? profile.families : []).map((f) => (
            <DetailRow
              key={f.id}
              label={f.name}
              value={`${f.count} post · %${Math.round(f.share * 100)}`}
              selected={open === `family:${f.id}`}
              onClick={() => toggle(`family:${f.id}`)}
              trailing={
                <Switch
                  checked={!settings?.disabledFamilies.includes(f.id)}
                  onChange={() => settings && save(toggleFamily(settings, f.id))}
                  label={`${f.name} kullanılsın`}
                />
              }
            />
          ))}
          {open && (
            <DetailPanel
              title={
                open === "next"
                  ? "Sıradaki post"
                  : open === "rhythm"
                    ? "Zemin sırası"
                    : open === "voice"
                      ? "Öğrenilen ton"
                      : (openFamily?.name ?? "Aile")
              }
              onClose={() => setOpen(null)}
            >
              {open === "next" && (
                <section aria-label="Sıradaki post" className="flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Swatch ground={data?.next?.ground?.value ?? null} size={18} />
                    <span className="text-body-lg font-medium text-fg">
                      {slotSentence(data?.next ?? null)}
                    </span>
                  </div>
                  {data?.next?.previous && (
                    <span className="text-footnote text-fg-2">
                      Önceki: “{data.next.previous.title}” ({groundLabel(data.next.previous.ground)}{" "}
                      zemin)
                    </span>
                  )}
                  {data?.next?.ground && (
                    <span className="text-footnote text-fg-3">{data.next.ground.reason}</span>
                  )}
                  {data?.next?.family && (
                    <span className="text-footnote text-fg-3">{data.next.family.reason}</span>
                  )}
                  <span className="text-caption text-fg-3">
                    Plandan gelen postlar kendi tarihlerine göre yerleşir; aynı anda üretilenler
                    ardışık sıralanır.
                  </span>
                </section>
              )}
              {open === "rhythm" && (
                <section aria-label="Ritim" className="flex flex-col gap-3">
                  {profile.rhythm.length === 0 ? (
                    <p className="text-body text-fg-3">
                      Güvenilir bir desen bulunamadı (en az 7 postluk ve %85 tutarlı bir sıra
                      gerekir).
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-1.5">
                      {profile.rhythm.map((r) => (
                        <li
                          key={r.id}
                          className={cn(
                            "flex items-center gap-2 text-body text-fg",
                            settings?.rhythm === "off" &&
                              r.kind !== "category" &&
                              "text-fg-3 line-through",
                          )}
                        >
                          {r.attribute === "ground" && r.kind !== "category" && (
                            <span className="flex gap-0.5">
                              {r.sequence.map((g, i) => (
                                <Swatch key={`${g}-${i}`} ground={g as SeriesGround} />
                              ))}
                            </span>
                          )}
                          <span className="min-w-0 flex-1">{r.text}</span>
                          <span className="text-footnote text-fg-3 tabular-nums">
                            {confidenceText(r.confidence)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {settings?.rhythm === "custom" && (
                    <div className="flex flex-wrap items-center gap-2 rounded-[12px] p-3 shadow-[inset_0_0_0_1px_var(--border-hairline)]">
                      <span className="text-footnote text-fg-2">Zemin sırası:</span>
                      {settings.customGrounds.map((g, i) => (
                        <button
                          key={`${g}-${i}`}
                          type="button"
                          aria-label={`${groundLabel(g)} adımını çıkar`}
                          onClick={() => save(removeCustomGround(settings, i))}
                          className="flex h-7 items-center gap-1.5 rounded-full bg-control px-3 text-footnote text-fg hover:bg-control-hover"
                        >
                          <Swatch ground={g} /> {groundLabel(g)}
                        </button>
                      ))}
                      {settings.customGrounds.length < 4 &&
                        GROUND_OPTIONS.map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => save(addCustomGround(settings, g))}
                            className="flex h-7 items-center rounded-full px-2 text-footnote text-fg-3 hover:text-fg"
                          >
                            + {groundLabel(g)}
                          </button>
                        ))}
                    </div>
                  )}
                  <ol aria-label="Son postlar" className="flex flex-wrap gap-1.5">
                    {recentPosts(profile).map((p) => (
                      <li
                        key={p.contentId}
                        title={`${p.title} · ${groundLabel(p.ground)} zemin${p.device?.present ? " · telefon çerçeveli" : ""}`}
                        className="flex items-center gap-1 rounded-full bg-field px-2 py-1 text-caption text-fg-2"
                      >
                        <Swatch ground={p.ground} size={10} />
                        {p.device?.present ? "📱" : ""}
                        <span className="max-w-[120px] truncate">{p.title}</span>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
              {open === "voice" && <BrandVoice view={brandVoice} />}
              {openFamily && (
                <FamilyCard
                  family={openFamily}
                  voice={voiceView(profile, settings ?? DEFAULTS, openFamily.id)}
                  enabled={!settings?.disabledFamilies.includes(openFamily.id)}
                />
              )}
            </DetailPanel>
          )}
        </div>
      )}
    </div>
  );
}

const DEFAULTS: Pick<SeriesSettings, "disabledFamilies"> = { disabledFamilies: [] };

/** The exemplary captions, folded (they are long). */
function Exemplars({ view, label }: { view: VoiceView; label: string }) {
  if (view.exemplars.length === 0) return null;
  return (
    <details className="text-footnote text-fg-2">
      <summary className="cursor-pointer text-fg-3 hover:text-fg">
        {label} ({view.exemplars.length})
      </summary>
      <ol className="mt-1.5 flex flex-col gap-2">
        {view.exemplars.map((e) => (
          <li
            key={e.contentId}
            className="whitespace-pre-line rounded-[8px] bg-control p-2 text-footnote text-fg"
          >
            {e.caption}
            <span className="mt-1 block text-caption text-fg-3">{e.why}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** I3: how the brand writes its captions (all its published posts). */
function BrandVoice({ view }: { view: VoiceView | null }) {
  return (
    <section aria-label="Açıklama tonu" className="flex flex-col gap-2">
      <div>
        <p className="text-footnote text-fg-3">
          {view
            ? `${view.captioned} açıklamadan öğrenildi. Yeni postların açıklaması, postun düştüğü ailenin (yoksa konusunun) tonunda yazılır.`
            : "Henüz öğrenilmedi: açıklaması olan onaylı ya da yayımlanmış post yok, ya da profil yeniden hesaplanmadı."}
        </p>
      </div>
      {view && (
        <div className="flex flex-col gap-2">
          {view.guidance && <p className="text-body text-fg">{view.guidance}</p>}
          <ul className="flex flex-col gap-0.5 text-footnote text-fg-2">
            {view.lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <Exemplars view={view} label="Örnek açıklamalar" />
        </div>
      )}
    </section>
  );
}

function FamilyCard({
  family,
  voice,
  enabled,
}: {
  family: SeriesFamily;
  voice: VoiceView | null;
  enabled: boolean;
}) {
  return (
    <article aria-label={family.name} className="flex flex-col gap-3">
      <div className="flex gap-1.5">
        {family.examples
          .slice(0, 4)
          .map((e) =>
            e.thumbnailAssetId ? (
              <img
                key={e.contentId}
                src={thumbUrl(e.thumbnailAssetId, 64)}
                alt={e.title}
                title={e.title}
                className="h-[80px] w-[64px] rounded-[6px] object-cover"
              />
            ) : (
              <span
                key={e.contentId}
                title={e.title}
                className="h-[80px] w-[64px] rounded-[6px] bg-control"
              />
            ),
          )}
      </div>
      <ul className="flex flex-col gap-0.5 text-footnote text-fg-2">
        {family.rules.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      <section
        aria-label={`${family.name} açıklama tonu`}
        className="flex flex-col gap-1 border-t border-hairline pt-2"
      >
        <span className="text-caption font-medium text-fg-3">Açıklama tonu</span>
        {voice ? (
          <>
            {voice.guidance && <p className="text-footnote text-fg">{voice.guidance}</p>}
            <ul className="flex flex-col gap-0.5 text-footnote text-fg-2">
              {voice.lines.slice(0, 5).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <Exemplars view={voice} label="Bu ailenin açıklamaları" />
          </>
        ) : (
          <span className="text-footnote text-fg-3">
            Kendi tonu için yeterli açıklama yok; markanın genel tonu kullanılır.
          </span>
        )}
      </section>
      {!enabled && (
        <span className="text-caption text-fg-3">
          Kapalı: yeni postlar bu aileyi kullanmaz, açıklamaları örnek alınmaz.
        </span>
      )}
    </article>
  );
}
