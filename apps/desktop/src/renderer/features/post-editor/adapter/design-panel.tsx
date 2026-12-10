// The right panel's Tasarım for an EditableDocument (every engine but Wecra): Wecra's own Design
// panel as the Wecra engine shows it — Wecra's components (PanelSection, PropertyGrid,
// NumericInput, ColorInput, Select, SegmentedControl …), its sections in its order and wording
// (Position, Layout, Appearance, Typography, Fill, Stroke, Effects), in its place and look
// (wecra.css `.wecra-design`) — with only the properties the engine supports for the selected
// layer (`supports`). The brand's colours come as one-click swatches under a colour, its fonts
// first in the font list (they write the brand's `var(--color-…)` / `var(--font-…)`, as
// generated designs do); the Mac's installed families follow. A scrub or a drag of a field
// writes its value when it ends (one undo step), a typed value at once.

import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import {
  Button,
  type ChangeInfo,
  ColorInput,
  Icon,
  IconButton,
  MenuButton,
  NumericInput,
  PanelSection,
  PropertyGrid,
  PropertyRow,
  parseCssColor,
  rgbToHex,
  SegmentedControl,
  Select,
  Slider,
  TextInput,
  ToggleIconButton,
} from "@/ds";
import designStyles from "@/editor/panels/design/Design.module.css";
import panelStyles from "@/editor/panels/Panels.module.css";
import { t, useT } from "@/i18n";
import { useInstalledFonts } from "../../../lib/fonts.ts";
import { familyValue } from "../html/style.ts";
import { WecraRegion } from "../wecra/host.tsx";
import { LAYER_ICON } from "./layers-panel.tsx";
import type {
  EditableDocument,
  LayerNode,
  PropertyKey,
  PropertyValues,
  ShadowValue,
} from "./types.ts";

export interface BrandPicks {
  colors: readonly { token: string; value: string }[];
  fonts: readonly { role: string; family: string }[];
}

/** CSS blend modes in Wecra's menu order and names. */
const BLEND: { value: string; label: string }[] = [
  { value: "normal", label: "Normal" },
  { value: "darken", label: "Darken" },
  { value: "multiply", label: "Multiply" },
  { value: "color-burn", label: "Color burn" },
  { value: "lighten", label: "Lighten" },
  { value: "screen", label: "Screen" },
  { value: "color-dodge", label: "Color dodge" },
  { value: "overlay", label: "Overlay" },
  { value: "soft-light", label: "Soft light" },
  { value: "hard-light", label: "Hard light" },
  { value: "difference", label: "Difference" },
  { value: "exclusion", label: "Exclusion" },
  { value: "hue", label: "Hue" },
  { value: "saturation", label: "Saturation" },
  { value: "color", label: "Color" },
  { value: "luminosity", label: "Luminosity" },
];

/** Font weights as Wecra's font style list names them. */
const WEIGHTS: [number, string][] = [
  [100, "Thin"],
  [200, "Extra Light"],
  [300, "Light"],
  [400, "Regular"],
  [500, "Medium"],
  [600, "Semi Bold"],
  [700, "Bold"],
  [800, "Extra Bold"],
  [900, "Black"],
];

const CASES = [
  { value: "none", label: "As typed" },
  { value: "uppercase", label: "Uppercase" },
  { value: "lowercase", label: "Lowercase" },
  { value: "capitalize", label: "Title case" },
];

const STROKES = [
  { value: "solid", label: "Solid" },
  { value: "dashed", label: "Dashed" },
  { value: "dotted", label: "Dotted" },
];

/** An image's fit, in Wecra's image scale modes. */
const FITS = [
  { value: "cover", label: "Fill" },
  { value: "contain", label: "Fit" },
  { value: "fill", label: "Stretch" },
  { value: "none", label: "Asıl boyut" },
];

const NEW_SHADOW: ShadowValue = { x: 0, y: 4, blur: 4, spread: 0, color: "#00000040" };

/** A CSS colour as ColorInput's "#rrggbb" and 0–100 opacity (null: not one colour). */
function hexOf(css: string | null | undefined): { hex: string; opacity: number } | null {
  if (!css) return null;
  const c = parseCssColor(css);
  return c ? { hex: rgbToHex(c), opacity: Math.round(c.a * 100) } : null;
}

/** "#rrggbb" with an opacity (0–100) as "#rrggbbaa" (plain "#rrggbb" at 100). */
function withAlpha(hex: string, opacity: number): string {
  if (opacity >= 100) return hex;
  const a = Math.round((Math.max(0, opacity) / 100) * 255)
    .toString(16)
    .padStart(2, "0");
  return `${hex}${a}`;
}

/** Writes a field's value once it is final (a typed value, a step; a scrub's or drag's end). */
const final =
  <T,>(write: (v: T) => void) =>
  (v: T, info: ChangeInfo) => {
    if (info.final) write(v);
  };

/** The brand's colours as one-click picks (they write `var(--color-<token>)`). */
function BrandSwatches({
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
    <fieldset className="studio-brand-swatches" aria-label="Marka renkleri">
      {colors.map((c) => (
        <button
          key={c.token}
          type="button"
          title={`${c.token} · ${c.value}`}
          aria-label={`Marka rengi ${c.token}`}
          aria-pressed={active === c.token}
          onClick={() => onPick(`var(--color-${c.token})`)}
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
  useT();
  const snap = useSyncExternalStore(doc.subscribe, doc.getSnapshot);
  const key = snap.selection[0] ?? null;
  const layer = key ? doc.layer(key) : null;
  return (
    <WecraRegion
      name="document-design"
      data-panel="right"
      data-document-design=""
      className={`${panelStyles.rightBody ?? ""} wecra-design scroll-area min-h-0 flex-1`}
    >
      {header}
      {layer ? (
        <LayerPanel
          key={layer.key}
          doc={doc}
          layer={layer}
          selection={snap.selection}
          revision={snap.revision}
          readOnly={readOnly}
          brand={brand}
          onPickImage={onPickImage}
        />
      ) : (
        <PanelSection title={t("Design")}>
          <p className="studio-design-hint">
            Tuvalde ya da Katmanlar'da bir katman seç. Metne çift tıklayıp yazabilir, sürükleyip
            taşıyabilir, köşelerinden boyutlandırabilirsin.
          </p>
        </PanelSection>
      )}
    </WecraRegion>
  );
}

function LayerPanel({
  doc,
  layer,
  selection,
  revision,
  readOnly,
  brand,
  onPickImage,
}: {
  doc: EditableDocument;
  layer: LayerNode;
  selection: readonly string[];
  revision: number;
  readOnly: boolean;
  brand: BrandPicks;
  onPickImage?: (key: string) => void;
}) {
  const { values: v, tokens } = useMemo(() => doc.read(layer.key), [doc, layer.key, revision]);
  const has = (p: PropertyKey) => doc.supports(p, layer);
  const set = (values: PropertyValues, label?: string) => doc.set(selection, values, label);
  const installed = useInstalledFonts();
  const [cssOpen, setCssOpen] = useState(false);
  const [blurOpen, setBlurOpen] = useState(false);

  const fontOptions = useMemo(() => {
    const out: { value: string; label: string }[] = brand.fonts.map((f) => ({
      value: `var(--font-${f.role})`,
      label: `${f.family} · ${f.role}`,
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

  const text = layer.kind === "text";
  const picture = layer.kind === "image" || layer.kind === "slot" || layer.kind === "logo";
  const kinds = new Set(selection.map((k) => doc.layer(k)?.kind));
  const blend = v.blendMode ?? "normal";
  const brandColor = (token: string | undefined) =>
    token ? (brand.colors.find((c) => c.token === token)?.value ?? null) : null;

  // A colour row: the brand token's name (and its colour) when it is one, else its hex.
  const colorRow = (
    label: string,
    value: string | null | undefined,
    token: string | undefined,
    write: (css: string) => void,
  ) => {
    const tokenColor = brandColor(token);
    const parsed = hexOf(tokenColor ?? value);
    return (
      <ColorInput
        label={label}
        color={tokenColor ?? parsed?.hex ?? "#000000"}
        opacity={parsed?.opacity ?? 100}
        {...(token ? { valueLabel: token } : {})}
        disabled={readOnly}
        onColor={final((hex: string) => write(withAlpha(hex, parsed?.opacity ?? 100)))}
        onOpacity={final((o: number) => write(withAlpha(parsed?.hex ?? "#000000", o)))}
      />
    );
  };

  return (
    <fieldset disabled={readOnly} className="studio-design-fields" aria-label={t("Design")}>
      {/* The selection's kind, as Wecra's panel header names it. */}
      <PanelSection title={kinds.size > 1 ? t("Mixed") : t(LAYER_ICON[layer.kind].label)} empty />

      <PanelSection title={t("Position")}>
        <PropertyGrid>
          <PropertyRow label={t("Position")}>
            <NumericInput
              label={t("X-position")}
              prefix="X"
              prefixTone="primary"
              value={v.x ?? null}
              onChange={final((x: number) => set({ x }, "Taşı"))}
            />
            <NumericInput
              label={t("Y-position")}
              prefix="Y"
              prefixTone="primary"
              value={v.y ?? null}
              onChange={final((y: number) => set({ y }, "Taşı"))}
            />
          </PropertyRow>
          {has("rotation") && (
            <PropertyRow label={t("Rotation")}>
              <NumericInput
                label={t("Rotation")}
                prefix="24.rotation"
                unit="°"
                min={-360}
                max={360}
                bigStep={15}
                value={v.rotation ?? 0}
                onChange={final((rotation: number) => set({ rotation }, "Döndür"))}
              />
            </PropertyRow>
          )}
        </PropertyGrid>
      </PanelSection>

      <PanelSection title={t("Layout")}>
        <PropertyGrid>
          <PropertyRow label={t("Dimensions")}>
            <NumericInput
              label={t("Width")}
              prefix="W"
              min={1}
              disabled={!has("width")}
              value={v.width ?? null}
              onChange={final((width: number) => set({ width }, "Boyutlandır"))}
            />
            <NumericInput
              label={t("Height")}
              prefix="H"
              min={1}
              disabled={text || !has("height")}
              value={v.height ?? null}
              onChange={final((height: number) => set({ height }, "Boyutlandır"))}
            />
          </PropertyRow>
        </PropertyGrid>
      </PanelSection>

      <PanelSection
        title={t("Appearance")}
        actions={
          <>
            <IconButton
              icon={layer.hidden ? "24.hidden.small" : "24.eye.small"}
              label={layer.hidden ? t("Show") : t("Hide")}
              shortcut="⇧⌘H"
              tone="secondary"
              disabled={readOnly}
              onClick={() => doc.setHidden(layer.key, !layer.hidden)}
            />
            {has("blendMode") && (
              <MenuButton
                label={t("Apply blend mode")}
                tooltip
                disabled={readOnly}
                entries={BLEND.map((b) => ({
                  id: b.value,
                  label: t(b.label),
                  checked: b.value === blend,
                }))}
                onSelect={(blendMode) => set({ blendMode }, "Karışım modu")}
                className={designStyles.iconMenu}
                align="end"
              >
                <Icon
                  name={blend !== "normal" ? "24.blendmode.active.small" : "24.blendmode.small"}
                />
              </MenuButton>
            )}
          </>
        }
      >
        <PropertyGrid>
          {has("blendMode") && blend !== "normal" && (
            <PropertyRow
              label={t("Blend mode")}
              span={2}
              action={
                <IconButton
                  icon="24.minus.small"
                  label={t("Remove blend mode")}
                  tone="secondary"
                  onClick={() => set({ blendMode: "normal" }, "Karışım modu")}
                />
              }
            >
              <Select
                label={t("Blend mode")}
                value={blend}
                options={BLEND.map((b) => ({ value: b.value, label: t(b.label) }))}
                onChange={(blendMode) => set({ blendMode }, "Karışım modu")}
              />
            </PropertyRow>
          )}
          <PropertyRow labels={[t("Opacity"), t("Corner radius")]}>
            <NumericInput
              label={t("Opacity")}
              prefix="24.opacity"
              unit="%"
              precision={0}
              min={0}
              max={100}
              value={v.opacity ?? 100}
              onChange={final((opacity: number) => set({ opacity }, "Opaklık"))}
            />
            <NumericInput
              label={t("Corner radius")}
              prefix="24.corners"
              min={0}
              disabled={!has("radius")}
              value={has("radius") ? (v.radius ?? 0) : null}
              onChange={final((radius: number) => set({ radius }, "Köşe"))}
            />
          </PropertyRow>
        </PropertyGrid>
      </PanelSection>

      {text && (
        <PanelSection title={t("Typography")}>
          <PropertyGrid>
            <PropertyRow span={2}>
              <Select
                label={t("Font family")}
                variant="outlined"
                value={v.fontFamily ?? ""}
                options={fontOptions}
                onChange={(f) =>
                  set({ fontFamily: f.startsWith("var(") ? f : familyValue(f) }, "Yazı tipi")
                }
              />
            </PropertyRow>
            <PropertyRow>
              <Select
                label={t("Font style")}
                variant="outlined"
                value={String(v.fontWeight ?? 400)}
                options={WEIGHTS.map(([value, label]) => ({
                  value: String(value),
                  label: v.italic ? `${label} Italic` : label,
                }))}
                onChange={(w) => set({ fontWeight: Number(w) }, "Kalınlık")}
              />
              <NumericInput
                label={t("Font size")}
                variant="outlined"
                min={1}
                max={1000}
                value={v.fontSize ?? null}
                onChange={final((fontSize: number) => set({ fontSize }, "Yazı boyutu"))}
              />
            </PropertyRow>
            <PropertyRow labels={[t("Line height"), t("Letter spacing")]}>
              <NumericInput
                label={t("Line height")}
                prefix="24.text.line-height"
                unit="%"
                placeholder={t("Auto")}
                value={v.lineHeight ?? null}
                onChange={final((lineHeight: number) => set({ lineHeight }, "Satır yüksekliği"))}
                onClear={() => set({ lineHeight: null }, "Satır yüksekliği")}
              />
              <NumericInput
                label={t("Letter spacing")}
                prefix="24.text.letter-spacing"
                unit="%"
                step={0.5}
                value={v.letterSpacing ?? 0}
                onChange={final((letterSpacing: number) => set({ letterSpacing }, "Harf aralığı"))}
              />
            </PropertyRow>
            <PropertyRow
              label={t("Alignment")}
              action={
                <ToggleIconButton
                  icon="24.text.italic"
                  label={t("Italic")}
                  tone="secondary"
                  pressed={v.italic === true}
                  onPressedChange={(italic) => set({ italic }, "İtalik")}
                />
              }
            >
              <SegmentedControl
                label={t("Text align horizontal")}
                fullWidth
                value={v.textAlign ?? "left"}
                options={[
                  { value: "left", icon: "24.text.align-left", tooltip: t("Align left") },
                  { value: "center", icon: "24.text.align-center", tooltip: t("Align center") },
                  { value: "right", icon: "24.text.align-right", tooltip: t("Align right") },
                  {
                    value: "justify",
                    icon: "24.text.align-justified",
                    tooltip: t("Justify"),
                  },
                ]}
                onChange={(textAlign) => set({ textAlign }, "Hizalama")}
              />
              <Select
                label={t("Case")}
                value={v.textTransform ?? "none"}
                options={CASES.map((c) => ({ value: c.value, label: t(c.label) }))}
                onChange={(textTransform) => set({ textTransform }, "Harf biçimi")}
              />
            </PropertyRow>
          </PropertyGrid>
        </PanelSection>
      )}

      {has("fill") && (
        <PanelSection
          title={t("Fill")}
          empty={!v.fill && !v.fillCss}
          actions={
            !v.fill && !v.fillCss ? (
              <IconButton
                icon="24.plus.small"
                label={t("Add fill")}
                tone="secondary"
                onClick={() => set({ fill: text ? "#000000" : "#D9D9D9" }, "Dolgu")}
              />
            ) : undefined
          }
        >
          {(v.fill || v.fillCss) && (
            <PropertyGrid>
              <PropertyRow
                span={2}
                action={
                  text ? undefined : (
                    <IconButton
                      icon="24.minus.small"
                      label={t("Remove fill")}
                      tone="secondary"
                      onClick={() => set({ fill: null, fillCss: null }, "Dolgu")}
                    />
                  )
                }
              >
                {v.fillCss && !v.fill ? (
                  <ColorInput
                    label={t("Fill")}
                    color={v.fillCss}
                    opacity={100}
                    valueLabel={t("Linear")}
                    onColor={() => {}}
                    onSwatchClick={() => setCssOpen(true)}
                  />
                ) : (
                  colorRow(t("Fill"), v.fill, tokens.fill, (fill) =>
                    set({ fill }, text ? "Metin rengi" : "Dolgu"),
                  )
                )}
              </PropertyRow>
              {has("fillCss") && (cssOpen || v.fillCss) && (
                <PropertyRow span={2} label="CSS">
                  <TextInput
                    label="Arka plan CSS"
                    value={v.fillCss ?? ""}
                    placeholder="linear-gradient(180deg, var(--color-green), var(--color-ink))"
                    onCommit={(fillCss) => set({ fillCss }, "Arka plan")}
                  />
                </PropertyRow>
              )}
            </PropertyGrid>
          )}
          <BrandSwatches
            colors={brand.colors}
            active={tokens.fill}
            onPick={(fill) => set({ fill }, "Marka rengi")}
          />
          {has("fillCss") && !cssOpen && !v.fillCss && (
            <div className="studio-design-more">
              <Button variant="ghost" onClick={() => setCssOpen(true)}>
                {t("Linear")}…
              </Button>
            </div>
          )}
        </PanelSection>
      )}

      {has("strokeWidth") && (
        <PanelSection
          title={t("Stroke")}
          empty={!v.strokeWidth}
          actions={
            !v.strokeWidth ? (
              <IconButton
                icon="24.plus.small"
                label={t("Add stroke")}
                tone="secondary"
                onClick={() =>
                  set({ strokeWidth: 1, strokeStyle: "solid", strokeColor: "#000000" }, "Kenarlık")
                }
              />
            ) : undefined
          }
        >
          {!!v.strokeWidth && (
            <>
              <PropertyGrid>
                <PropertyRow
                  span={2}
                  action={
                    <IconButton
                      icon="24.minus.small"
                      label={t("Remove stroke")}
                      tone="secondary"
                      onClick={() => set({ strokeWidth: 0, strokeStyle: "none" }, "Kenarlık")}
                    />
                  }
                >
                  {colorRow(t("Stroke"), v.strokeColor, tokens.strokeColor, (strokeColor) =>
                    set({ strokeColor }, "Kenarlık"),
                  )}
                </PropertyRow>
                <PropertyRow labels={[t("Style"), t("Weight")]}>
                  <Select
                    label={t("Stroke style")}
                    value={v.strokeStyle && v.strokeStyle !== "none" ? v.strokeStyle : "solid"}
                    options={STROKES.map((s) => ({ value: s.value, label: t(s.label) }))}
                    onChange={(strokeStyle) => set({ strokeStyle }, "Kenarlık")}
                  />
                  <NumericInput
                    label={t("Stroke weight")}
                    prefix="24.stroke-weight"
                    min={0}
                    value={v.strokeWidth ?? 0}
                    onChange={final((strokeWidth: number) => set({ strokeWidth }, "Kenarlık"))}
                  />
                </PropertyRow>
              </PropertyGrid>
              <BrandSwatches
                colors={brand.colors}
                active={tokens.strokeColor}
                onPick={(strokeColor) => set({ strokeColor }, "Kenarlık")}
              />
            </>
          )}
        </PanelSection>
      )}

      <PanelSection
        title={t("Effects")}
        empty={!v.shadow && !v.blur && !v.backdropBlur && !blurOpen}
        actions={
          <MenuButton
            label={t("Add effect")}
            tooltip
            disabled={readOnly}
            entries={[
              { id: "shadow", label: t("Drop shadow"), disabled: !!v.shadow },
              { id: "blur", label: t("Layer blur"), disabled: !!v.blur },
              ...(has("backdropBlur")
                ? [{ id: "backdrop", label: t("Background blur"), disabled: !!v.backdropBlur }]
                : []),
            ]}
            onSelect={(id) => {
              if (id === "shadow") set({ shadow: NEW_SHADOW }, "Gölge");
              else if (id === "blur") set({ blur: 4 }, "Bulanıklık");
              else if (id === "backdrop") set({ backdropBlur: 4 }, "Arka plan bulanıklığı");
              setBlurOpen(true);
            }}
            className={designStyles.iconMenu}
            align="end"
          >
            <Icon name="24.plus.small" />
          </MenuButton>
        }
      >
        <PropertyGrid>
          {v.shadow && (
            <ShadowRows
              shadow={v.shadow}
              text={text}
              onChange={(shadow) => set({ shadow }, "Gölge")}
            />
          )}
          {!!v.blur && (
            <PropertyRow
              label={t("Layer blur")}
              action={
                <IconButton
                  icon="24.minus.small"
                  label={t("Remove effect")}
                  tone="secondary"
                  onClick={() => set({ blur: 0 }, "Bulanıklık")}
                />
              }
            >
              <NumericInput
                label={t("Layer blur")}
                prefix="24.effects.small"
                min={0}
                value={v.blur ?? 0}
                onChange={final((blur: number) => set({ blur }, "Bulanıklık"))}
              />
            </PropertyRow>
          )}
          {has("backdropBlur") && !!v.backdropBlur && (
            <PropertyRow
              label={t("Background blur")}
              action={
                <IconButton
                  icon="24.minus.small"
                  label={t("Remove effect")}
                  tone="secondary"
                  onClick={() => set({ backdropBlur: 0 }, "Arka plan bulanıklığı")}
                />
              }
            >
              <NumericInput
                label={t("Background blur")}
                prefix="24.effects.small"
                min={0}
                value={v.backdropBlur ?? 0}
                onChange={final((backdropBlur: number) =>
                  set({ backdropBlur }, "Arka plan bulanıklığı"),
                )}
              />
            </PropertyRow>
          )}
        </PropertyGrid>
      </PanelSection>

      {picture && (
        <PanelSection title={layer.kind === "slot" ? t("Slot") : t("Image")}>
          <PropertyGrid>
            {has("objectFit") && (
              <PropertyRow span={2}>
                <Select
                  label={t("Image scale mode")}
                  value={v.objectFit ?? "fill"}
                  options={FITS.map((f) => ({ value: f.value, label: t(f.label) }))}
                  onChange={(objectFit) => set({ objectFit }, "Yerleşim")}
                />
              </PropertyRow>
            )}
            {has("brightness") &&
              (
                [
                  ["brightness", "Brightness", 0, 200],
                  ["contrast", "Contrast", 0, 200],
                  ["saturate", "Saturation", 0, 200],
                  ["grayscale", "Grayscale", 0, 100],
                ] as const
              ).map(([prop, label, min, max]) => (
                <PropertyRow key={prop} label={t(label)} span={2}>
                  <Slider
                    label={t(label)}
                    min={min}
                    max={max}
                    value={v[prop] ?? (prop === "grayscale" ? 0 : 100)}
                    onChange={final((n: number) => set({ [prop]: n } as PropertyValues, t(label)))}
                  />
                </PropertyRow>
              ))}
          </PropertyGrid>
          <div className="studio-design-more">
            {layer.kind !== "logo" && onPickImage && (
              <Button
                variant="secondary"
                disabled={readOnly}
                onClick={() => onPickImage(layer.key)}
              >
                {layer.kind === "slot" ? "Görsel seç" : "Görseli değiştir"}
              </Button>
            )}
            {layer.kind === "slot" && layer.filled && (
              <Button variant="ghost" disabled={readOnly} onClick={() => doc.clearSlot(layer.key)}>
                Kaldır
              </Button>
            )}
            {layer.kind === "slot" && !layer.filled && (
              <span className="studio-design-hint">Boş · Medya'dan sürükleyip bırakabilirsin.</span>
            )}
          </div>
        </PanelSection>
      )}
    </fieldset>
  );
}

/** A drop shadow (a text's: no spread) in Wecra's effect rows: X / Y, blur / spread, colour. */
function ShadowRows({
  shadow,
  text,
  onChange,
}: {
  shadow: ShadowValue;
  text: boolean;
  /** null: the shadow removed. */
  onChange(shadow: ShadowValue | null): void;
}) {
  const color = hexOf(shadow.color);
  return (
    <>
      <PropertyRow
        span={2}
        action={
          <IconButton
            icon="24.minus.small"
            label={t("Remove effect")}
            tone="secondary"
            onClick={() => onChange(null)}
          />
        }
      >
        <Select
          label={t("Effect type")}
          value="shadow"
          prefix="24.effect.drop.shadow.small"
          options={[{ value: "shadow", label: t("Drop shadow") }]}
          onChange={() => {}}
        />
      </PropertyRow>
      <PropertyRow labels={[t("Position"), t("Position")]}>
        <NumericInput
          label="X"
          prefix="X"
          value={shadow.x}
          onChange={final((x: number) => onChange({ ...shadow, x }))}
        />
        <NumericInput
          label="Y"
          prefix="Y"
          value={shadow.y}
          onChange={final((y: number) => onChange({ ...shadow, y }))}
        />
      </PropertyRow>
      <PropertyRow labels={[t("Blur"), text ? undefined : t("Spread")]}>
        <NumericInput
          label={t("Blur")}
          prefix="24.effects.small"
          min={0}
          value={shadow.blur}
          onChange={final((blur: number) => onChange({ ...shadow, blur }))}
        />
        {text ? (
          <span />
        ) : (
          <NumericInput
            label={t("Spread")}
            prefix="24.corners"
            value={shadow.spread}
            onChange={final((spread: number) => onChange({ ...shadow, spread }))}
          />
        )}
      </PropertyRow>
      <PropertyRow span={2}>
        <ColorInput
          label={t("Color")}
          color={color?.hex ?? "#000000"}
          opacity={color?.opacity ?? 25}
          onColor={final((hex: string) =>
            onChange({ ...shadow, color: withAlpha(hex, color?.opacity ?? 25) }),
          )}
          onOpacity={final((o: number) =>
            onChange({ ...shadow, color: withAlpha(color?.hex ?? "#000000", o) }),
          )}
        />
      </PropertyRow>
    </>
  );
}
