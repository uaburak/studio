// The right panel's Tasarım for an EditableDocument (every engine but Wecra, whose own Design
// panel is shown): Wecra's sections in Wecra's layout (ui/fields.tsx) — the layer, Konum ve boyut,
// Katman, Metin, Dolgu, Kenarlık, Efektler, Görsel — with only the properties the engine
// supports for the selected layer (`supports`). The brand's colours and fonts come first as
// quick picks (they write the brand's `var(--color-…)` / `var(--font-…)`, as generated designs
// do); the Mac's installed families follow.
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { Button, cn, IconButton } from "../../../components/ui/controls.tsx";
import { useInstalledFonts } from "../../../lib/fonts.ts";
import { familyValue } from "../html/style.ts";
import {
  Body,
  ButtonGroup,
  Chip,
  ColorField,
  NumberField,
  Row,
  Section,
  SelectField,
  Slider,
} from "../ui/fields.tsx";
import {
  IconBringFront,
  IconMinus,
  IconPlus,
  IconSendBack,
  IconTextCenter,
  IconTextLeft,
  IconTextRight,
} from "../ui/glyphs.tsx";
import {
  type EditableDocument,
  LAYER_KIND_LABEL,
  type LayerNode,
  type PropertyKey,
  type PropertyValues,
  type ShadowValue,
} from "./types.ts";

export interface BrandPicks {
  colors: readonly { token: string; value: string }[];
  fonts: readonly { role: string; family: string }[];
}

const BLEND: { value: string; label: string }[] = [
  { value: "normal", label: "Normal" },
  { value: "multiply", label: "Çoğalt" },
  { value: "screen", label: "Ekran" },
  { value: "overlay", label: "Bindirme" },
  { value: "darken", label: "Koyulaştır" },
  { value: "lighten", label: "Açıklaştır" },
  { value: "color-dodge", label: "Renk soldurma" },
  { value: "color-burn", label: "Renk yakma" },
  { value: "hard-light", label: "Sert ışık" },
  { value: "soft-light", label: "Yumuşak ışık" },
  { value: "difference", label: "Fark" },
  { value: "exclusion", label: "Hariç tutma" },
  { value: "hue", label: "Ton" },
  { value: "saturation", label: "Doygunluk" },
  { value: "color", label: "Renk" },
  { value: "luminosity", label: "Parlaklık" },
];

const WEIGHTS = [
  [100, "İnce"],
  [200, "Ekstra ince"],
  [300, "Hafif"],
  [400, "Normal"],
  [500, "Orta"],
  [600, "Yarı kalın"],
  [700, "Kalın"],
  [800, "Ekstra kalın"],
  [900, "Siyah"],
] as const;

const TRANSFORMS = [
  { value: "none", label: "Aa" },
  { value: "uppercase", label: "AA" },
  { value: "lowercase", label: "aa" },
  { value: "capitalize", label: "Aa Aa" },
];

const STROKES = [
  { value: "solid", label: "Düz" },
  { value: "dashed", label: "Kesik" },
  { value: "dotted", label: "Noktalı" },
  { value: "none", label: "Yok" },
];

const FITS = [
  { value: "cover", label: "Doldur" },
  { value: "contain", label: "Sığdır" },
  { value: "fill", label: "Uzat" },
  { value: "none", label: "Asıl boyut" },
];

const NO_SHADOW: ShadowValue = { x: 0, y: 8, blur: 24, spread: 0, color: "rgb(0 0 0 / 0.25)" };

/** The brand's colours as one-click fills (they write `var(--color-<token>)`). */
function Swatches({
  colors,
  active,
  onPick,
}: {
  colors: BrandPicks["colors"];
  active: string | null | undefined;
  onPick(value: string): void;
}) {
  if (!colors.length) return null;
  return (
    <fieldset
      className="m-0 flex flex-wrap gap-1.5 border-0 p-0 pt-1.5 pr-2 pl-4"
      aria-label="Marka renkleri"
    >
      {colors.map((c) => (
        <button
          key={c.token}
          type="button"
          title={`${c.token} · ${c.value}`}
          aria-label={`Marka rengi ${c.token}`}
          aria-pressed={active === c.token}
          onClick={() => onPick(`var(--color-${c.token})`)}
          className={cn(
            "size-5 rounded-full shadow-[inset_0_0_0_1px_rgba(0,0,0,.18)]",
            active === c.token &&
              "ring-2 ring-accent ring-offset-1 ring-offset-[var(--bg-panel,transparent)]",
          )}
          style={{ background: c.value }}
        />
      ))}
    </fieldset>
  );
}

export function DocumentDesignPanel({
  doc,
  readOnly,
  brand,
  onPickImage,
  header,
}: {
  doc: EditableDocument;
  readOnly: boolean;
  brand: BrandPicks;
  /** "Görseli değiştir" / "Görsel seç": the media picker for this layer. */
  onPickImage?: (key: string) => void;
  /** Above the sections (the engine's own notes, the convert action). */
  header?: ReactNode;
}) {
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const key = snap.selection[0] ?? null;
  const layer = key ? doc.layer(key) : null;
  return (
    <div className="scroll-area min-h-0 flex-1" data-document-design="">
      {header}
      {layer ? (
        <LayerPanel
          key={layer.key}
          doc={doc}
          layer={layer}
          count={snap.selection.length}
          revision={snap.revision}
          readOnly={readOnly}
          brand={brand}
          onPickImage={onPickImage}
        />
      ) : (
        <Section title="Tasarım" empty>
          <Body className="pb-3 text-footnote text-fg-3">
            Tuvalde ya da Katmanlar'da bir katman seç. Metne çift tıklayıp yazabilir, sürükleyip
            taşıyabilir, köşelerinden boyutlandırabilirsin.
          </Body>
        </Section>
      )}
    </div>
  );
}

function LayerPanel({
  doc,
  layer,
  count,
  revision,
  readOnly,
  brand,
  onPickImage,
}: {
  doc: EditableDocument;
  layer: LayerNode;
  count: number;
  revision: number;
  readOnly: boolean;
  brand: BrandPicks;
  onPickImage?: (key: string) => void;
}) {
  const { values: v, tokens } = useMemo(() => doc.read(layer.key), [doc, layer.key, revision]);
  const sel = doc.getSnapshot().selection;
  const has = (p: PropertyKey) => doc.supports(p, layer);
  const set = (values: PropertyValues, label?: string) => doc.set(sel, values, label);
  const installed = useInstalledFonts();
  const [cssOpen, setCssOpen] = useState(false);

  const fontOptions = useMemo(() => {
    const out: { value: string; label: string }[] = brand.fonts.map((f) => ({
      value: `var(--font-${f.role})`,
      label: `Marka · ${f.family} (${f.role})`,
    }));
    const seen = new Set(out.map((o) => o.value));
    for (const fam of installed.data?.families ?? []) {
      if (seen.has(fam.family)) continue;
      seen.add(fam.family);
      out.push({ value: fam.family, label: fam.family });
    }
    const current = v.fontFamily ?? "";
    if (current && !seen.has(current)) out.unshift({ value: current, label: current });
    return out;
  }, [brand.fonts, installed.data, v.fontFamily]);

  const textLayer = layer.kind === "text";
  return (
    <fieldset
      disabled={readOnly}
      className="m-0 min-w-0 border-0 p-0"
      aria-label="Katmanın özellikleri"
    >
      <Section
        title={count > 1 ? `${count} katman` : layer.name}
        action={
          <>
            {doc.can?.duplicate !== false && (
              <IconButton
                size={24}
                icon={<IconPlus size={14} />}
                label="Çoğalt (⌘D)"
                disabled={readOnly}
                onClick={() => doc.duplicate(sel)}
              />
            )}
            {doc.can?.remove !== false && (
              <IconButton
                size={24}
                icon={<IconMinus size={14} />}
                label="Sil (⌫)"
                disabled={readOnly}
                onClick={() => doc.remove(sel)}
              />
            )}
          </>
        }
      >
        <Body className="-mt-2 text-footnote text-fg-3">
          {LAYER_KIND_LABEL[layer.kind]}
          {layer.layerId ? ` · ${layer.layerId}` : ""}
          {layer.role ? ` · ${layer.role}` : ""}
        </Body>
      </Section>

      <Section title="Konum ve boyut">
        <Row>
          <NumberField
            label="X"
            prefix="X"
            value={v.x ?? null}
            onCommit={(x) => set({ x }, "Taşı")}
          />
          <NumberField
            label="Y"
            prefix="Y"
            value={v.y ?? null}
            onCommit={(y) => set({ y }, "Taşı")}
          />
        </Row>
        <Row>
          <NumberField
            label="Genişlik"
            prefix="G"
            min={1}
            disabled={!has("width")}
            value={v.width ?? null}
            onCommit={(width) => set({ width }, "Boyutlandır")}
          />
          <NumberField
            label="Yükseklik"
            prefix="Y"
            min={1}
            disabled={textLayer || !has("height")}
            value={v.height ?? null}
            onCommit={(height) => set({ height }, "Boyutlandır")}
          />
        </Row>
        <Row>
          {has("rotation") ? (
            <NumberField
              label="Döndür"
              prefix="°"
              value={v.rotation ?? 0}
              onCommit={(rotation) => set({ rotation }, "Döndür")}
            />
          ) : (
            <span />
          )}
          {has("radius") ? (
            <NumberField
              label="Köşe yarıçapı"
              prefix="◜"
              min={0}
              value={v.radius ?? 0}
              onCommit={(radius) => set({ radius }, "Köşe")}
            />
          ) : (
            <span />
          )}
        </Row>
      </Section>

      <Section title="Katman">
        <Row>
          <NumberField
            label="Opaklık"
            prefix="%"
            min={0}
            max={100}
            value={v.opacity ?? 100}
            onCommit={(opacity) => set({ opacity }, "Opaklık")}
          />
          {has("blendMode") ? (
            <SelectField
              label="Karışım modu"
              value={v.blendMode ?? "normal"}
              options={BLEND}
              onChange={(blendMode) => set({ blendMode }, "Karışım modu")}
            />
          ) : (
            <span />
          )}
        </Row>
        {doc.can?.arrange !== false && (
          <Row span={2}>
            <ButtonGroup label="Sıra">
              <IconButton
                size={24}
                icon={<IconSendBack size={14} />}
                label="En arkaya gönder (⌥⌘[)"
                onClick={() => doc.arrange(sel, "back")}
              />
              <IconButton
                size={24}
                icon={<IconSendBack size={12} />}
                label="Geri gönder (⌘[)"
                onClick={() => doc.arrange(sel, "backward")}
              />
              <IconButton
                size={24}
                icon={<IconBringFront size={12} />}
                label="Öne getir (⌘])"
                onClick={() => doc.arrange(sel, "forward")}
              />
              <IconButton
                size={24}
                icon={<IconBringFront size={14} />}
                label="En öne getir (⌥⌘])"
                onClick={() => doc.arrange(sel, "front")}
              />
            </ButtonGroup>
          </Row>
        )}
      </Section>

      {textLayer && (
        <Section title="Metin">
          <Row span={2}>
            <SelectField
              label="Yazı tipi"
              value={v.fontFamily ?? ""}
              options={fontOptions}
              onChange={(f) =>
                set({ fontFamily: f.startsWith("var(") ? f : familyValue(f) }, "Yazı tipi")
              }
            />
          </Row>
          <Row>
            <SelectField
              label="Kalınlık"
              value={v.fontWeight ?? 400}
              options={WEIGHTS.map(([value, label]) => ({ value, label: `${label} ${value}` }))}
              onChange={(fontWeight) => set({ fontWeight }, "Kalınlık")}
            />
            <NumberField
              label="Boyut"
              prefix="Aa"
              suffix="px"
              min={1}
              value={v.fontSize ?? null}
              onCommit={(fontSize) => set({ fontSize }, "Yazı boyutu")}
            />
          </Row>
          <Row label="Satır yüksekliği · Harf aralığı">
            <NumberField
              label="Satır yüksekliği"
              prefix="↕"
              suffix={v.lineHeight == null ? "otomatik" : "%"}
              value={v.lineHeight ?? null}
              onCommit={(lineHeight) => set({ lineHeight }, "Satır yüksekliği")}
            />
            <NumberField
              label="Harf aralığı"
              prefix="↔"
              suffix="%"
              step={0.5}
              value={v.letterSpacing ?? 0}
              onCommit={(letterSpacing) => set({ letterSpacing }, "Harf aralığı")}
            />
          </Row>
          <Row
            action={
              <IconButton
                size={24}
                icon={<span className="font-serif text-body italic">I</span>}
                label="İtalik"
                selected={v.italic === true}
                onClick={() => set({ italic: !v.italic }, "İtalik")}
              />
            }
          >
            <ButtonGroup label="Hizalama">
              {(
                [
                  ["left", <IconTextLeft key="l" size={14} />, "Sola"],
                  ["center", <IconTextCenter key="c" size={14} />, "Ortala"],
                  ["right", <IconTextRight key="r" size={14} />, "Sağa"],
                ] as const
              ).map(([value, icon, label]) => (
                <IconButton
                  key={value}
                  size={24}
                  icon={icon}
                  label={label}
                  selected={v.textAlign === value}
                  onClick={() => set({ textAlign: value }, "Hizalama")}
                />
              ))}
            </ButtonGroup>
            <SelectField
              label="Büyük / küçük harf"
              value={v.textTransform ?? "none"}
              options={TRANSFORMS}
              onChange={(textTransform) => set({ textTransform }, "Harf biçimi")}
            />
          </Row>
        </Section>
      )}

      {has("fill") && (
        <Section title={textLayer ? "Renk" : "Dolgu"} empty={!v.fill && !v.fillCss}>
          <Row
            span={2}
            action={
              !textLayer && (v.fill || v.fillCss) ? (
                <IconButton
                  size={24}
                  icon={<IconMinus size={14} />}
                  label="Dolguyu kaldır"
                  onClick={() => set({ fill: null }, "Dolgu")}
                />
              ) : undefined
            }
          >
            <ColorField
              label={textLayer ? "Metin rengi" : "Dolgu rengi"}
              value={v.fill ?? null}
              onCommit={(fill) => set({ fill }, textLayer ? "Metin rengi" : "Dolgu")}
            />
          </Row>
          <Swatches
            colors={brand.colors}
            active={tokens.fill}
            onPick={(fill) => set({ fill }, "Marka rengi")}
          />
          {has("fillCss") && (
            <>
              {(cssOpen || v.fillCss) && (
                <Row span={2} label="Arka plan (CSS: gradyan)">
                  <CssField
                    label="Arka plan CSS"
                    value={v.fillCss ?? ""}
                    onCommit={(fillCss) => set({ fillCss }, "Arka plan")}
                  />
                </Row>
              )}
              {!cssOpen && !v.fillCss && (
                <Body className="pt-1.5">
                  <Chip onClick={() => setCssOpen(true)}>Gradyan…</Chip>
                </Body>
              )}
            </>
          )}
        </Section>
      )}

      {has("strokeWidth") && (
        <Section title="Kenarlık" empty={!v.strokeWidth}>
          <Row>
            <ColorField
              label="Kenarlık rengi"
              value={v.strokeColor ?? null}
              onCommit={(strokeColor) => set({ strokeColor }, "Kenarlık")}
            />
            <NumberField
              label="Kenarlık kalınlığı"
              prefix="px"
              min={0}
              value={v.strokeWidth ?? 0}
              onCommit={(strokeWidth) => set({ strokeWidth }, "Kenarlık")}
            />
          </Row>
          <Row>
            <SelectField
              label="Kenarlık stili"
              value={v.strokeStyle ?? "none"}
              options={STROKES}
              onChange={(strokeStyle) => set({ strokeStyle }, "Kenarlık")}
            />
            <span />
          </Row>
          <Swatches
            colors={brand.colors}
            active={tokens.strokeColor}
            onPick={(strokeColor) => set({ strokeColor }, "Kenarlık")}
          />
        </Section>
      )}

      <Section
        title="Efektler"
        action={
          !v.shadow ? (
            <IconButton
              size={24}
              icon={<IconPlus size={14} />}
              label="Gölge ekle"
              onClick={() => set({ shadow: NO_SHADOW }, "Gölge")}
            />
          ) : (
            <IconButton
              size={24}
              icon={<IconMinus size={14} />}
              label="Gölgeyi kaldır"
              onClick={() => set({ shadow: null }, "Gölge")}
            />
          )
        }
      >
        {v.shadow && (
          <>
            <Row label={textLayer ? "Metin gölgesi" : "Gölge"}>
              <NumberField
                label="Gölge X"
                prefix="X"
                value={v.shadow.x}
                onCommit={(x) => set({ shadow: { ...(v.shadow as ShadowValue), x } }, "Gölge")}
              />
              <NumberField
                label="Gölge Y"
                prefix="Y"
                value={v.shadow.y}
                onCommit={(y) => set({ shadow: { ...(v.shadow as ShadowValue), y } }, "Gölge")}
              />
            </Row>
            <Row>
              <NumberField
                label="Gölge bulanıklığı"
                prefix="◌"
                min={0}
                value={v.shadow.blur}
                onCommit={(blur) =>
                  set({ shadow: { ...(v.shadow as ShadowValue), blur } }, "Gölge")
                }
              />
              {!textLayer ? (
                <NumberField
                  label="Gölge yayılımı"
                  prefix="⊕"
                  value={v.shadow.spread}
                  onCommit={(spread) =>
                    set({ shadow: { ...(v.shadow as ShadowValue), spread } }, "Gölge")
                  }
                />
              ) : (
                <span />
              )}
            </Row>
            <Row span={2}>
              <ColorField
                label="Gölge rengi"
                value={v.shadow.color.startsWith("#") ? v.shadow.color : null}
                onCommit={(color) =>
                  set({ shadow: { ...(v.shadow as ShadowValue), color } }, "Gölge")
                }
              />
            </Row>
          </>
        )}
        <Row label="Bulanıklık">
          <NumberField
            label="Katman bulanıklığı"
            prefix="◌"
            suffix="px"
            min={0}
            value={v.blur ?? 0}
            onCommit={(blur) => set({ blur }, "Bulanıklık")}
          />
          {has("backdropBlur") ? (
            <NumberField
              label="Arka plan bulanıklığı"
              prefix="▦"
              suffix="px"
              min={0}
              value={v.backdropBlur ?? 0}
              onCommit={(backdropBlur) => set({ backdropBlur }, "Arka plan bulanıklığı")}
            />
          ) : (
            <span />
          )}
        </Row>
        {has("brightness") && (
          <div className="pt-1">
            {(
              [
                ["brightness", "Parlaklık", 0, 200],
                ["contrast", "Kontrast", 0, 200],
                ["saturate", "Doygunluk", 0, 200],
                ["grayscale", "Gri ton", 0, 100],
              ] as const
            ).map(([prop, label, min, max]) => (
              <Slider
                key={prop}
                label={label}
                min={min}
                max={max}
                value={v[prop] ?? (prop === "grayscale" ? 0 : 100)}
                format={(n) => `${n}%`}
                onPreview={() => {}}
                onCommit={(n) => set({ [prop]: n } as PropertyValues, label)}
              />
            ))}
          </div>
        )}
      </Section>

      {(layer.kind === "image" || layer.kind === "slot" || layer.kind === "logo") && (
        <Section title={layer.kind === "slot" ? "Görsel yuvası" : "Görsel"}>
          <Body className="flex flex-wrap items-center gap-2">
            {layer.kind !== "logo" && onPickImage && (
              <Button
                size="sm"
                variant="secondary"
                disabled={readOnly}
                onClick={() => onPickImage(layer.key)}
              >
                {layer.kind === "slot" ? "Görsel seç" : "Görseli değiştir"}
              </Button>
            )}
            {layer.kind === "slot" && layer.filled && (
              <Button
                size="sm"
                variant="ghost"
                disabled={readOnly}
                onClick={() => doc.clearSlot(layer.key)}
              >
                Kaldır
              </Button>
            )}
            {layer.kind === "slot" && !layer.filled && (
              <span className="text-footnote text-fg-3">
                Boş · Medya'dan sürükleyip bırakabilirsin.
              </span>
            )}
          </Body>
          {has("objectFit") && (
            <Row label="Yerleşim">
              <SelectField
                label="Görsel yerleşimi"
                value={v.objectFit ?? "fill"}
                options={FITS}
                onChange={(objectFit) => set({ objectFit }, "Yerleşim")}
              />
              <span />
            </Row>
          )}
        </Section>
      )}
    </fieldset>
  );
}

/** A CSS value field (a gradient): commits on ↩ / blur. */
function CssField({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: string;
  onCommit(v: string): void;
}) {
  const [text, setText] = useState(value);
  return (
    <input
      aria-label={label}
      value={text}
      placeholder="linear-gradient(180deg, var(--color-green), var(--color-ink))"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
      className="h-7 min-w-0 flex-1 rounded-full bg-field px-3 text-footnote text-fg outline-none focus:ring-2 focus:ring-focus/60"
    />
  );
}
