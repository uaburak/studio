// The chat lab (dev only, ?demo=chat-lab; 2026-12-07, Burak: "tarayıcıda canlı canlı hızlıca
// düzenleyelim, sonra uygulamaya aktarırız"): the production tile's mesh gradient with live
// controls (they set the CSS variables of styles/app.css on this page only), the board's tiles in
// every phase.
// "Değerleri kopyala" gives the tuned :root block to paste into styles/app.css.
import type { PlanItem } from "@studio/contract";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { type BoardPhase, type BoardTile, TileView } from "../../components/chat/plan-board.tsx";
import { Button, SegmentedControl } from "../../components/ui/controls.tsx";
import { MeshGradient } from "../../components/ui/mesh-gradient.tsx";
import { registerLocalAssetUrls } from "../../lib/api.ts";
import { DemoChat } from "../chat-demo/demo-chat.tsx";
import { DEMO_SCRIPT, demoImageUrls } from "../chat-demo/script.ts";

type Theme = "light" | "dark";

interface MeshValues {
  "--mesh-base-1": string;
  "--mesh-base-2": string;
  "--mesh-base-3": string;
  "--mesh-c1": string;
  "--mesh-c2": string;
  "--mesh-c3": string;
  "--mesh-c4": string;
  "--mesh-blur": number;
  "--mesh-size": number;
  "--mesh-pace": number;
  "--mesh-orbit": number;
  "--mesh-opacity": number;
  "--mesh-noise": number;
}

const MOTION = {
  "--mesh-blur": 29,
  "--mesh-size": 101,
  "--mesh-pace": 0.5,
  "--mesh-orbit": 24,
  "--mesh-opacity": 0.5,
  "--mesh-noise": 0.85,
} as const;

type Colors = Pick<
  MeshValues,
  | "--mesh-base-1"
  | "--mesh-base-2"
  | "--mesh-base-3"
  | "--mesh-c1"
  | "--mesh-c2"
  | "--mesh-c3"
  | "--mesh-c4"
>;

/** One hue in close tones (Burak: "bu kadar renk istemiyorum"), light and dark. */
function tones(light: string[], dark: string[]): Record<Theme, Colors> {
  const colors = (t: string[]): Colors => ({
    "--mesh-base-1": t[0] ?? "",
    "--mesh-base-2": t[1] ?? "",
    "--mesh-base-3": t[2] ?? "",
    "--mesh-c1": t[3] ?? "",
    "--mesh-c2": t[4] ?? "",
    "--mesh-c3": t[5] ?? "",
    "--mesh-c4": t[6] ?? "",
  });
  return { light: colors(light), dark: colors(dark) };
}

/** Palettes, each one hue family in a light and a dark version. The first is the app's
 * (Burak tuned it in this lab, 2026-12-07). */
const TURUNCU = tones(
  ["#fbeee4", "#f8e3d4", "#fdf3eb", "#f6c3a0", "#f0a774", "#f9d8c0", "#f3b68c"],
  ["#2a1b12", "#331f13", "#22160f", "#8a4a22", "#b45f2a", "#663619", "#9c5426"],
);
const PRESETS: Record<string, Record<Theme, Colors>> = {
  Turuncu: TURUNCU,
  Mor: tones(
    ["#ece7f8", "#e2dbf5", "#efeaf9", "#c4b5f2", "#a993e8", "#dcd2f8", "#b6a5ee"],
    ["#1c1930", "#221d3b", "#181628", "#4a3f8f", "#6553b8", "#352d68", "#5a4aa6"],
  ),
  Mavi: tones(
    ["#e6edf8", "#dbe5f5", "#edf2fa", "#b3c8ef", "#93afe6", "#d0dcf6", "#a5bdeb"],
    ["#141b2e", "#18213a", "#111726", "#2f4a8a", "#3d5fb3", "#243866", "#3654a0"],
  ),
  Gri: tones(
    ["#eeeeef", "#e6e6e8", "#f2f2f3", "#cfcfd4", "#b9b9c0", "#dedee2", "#c5c5cb"],
    ["#1b1b1e", "#212124", "#171719", "#45454c", "#5a5a63", "#36363b", "#505058"],
  ),
};

/** The app's values (styles/app.css: light on :root, dark on the dark theme). */
const APP_VALUES: Record<Theme, MeshValues> = {
  light: { ...TURUNCU.light, ...MOTION },
  dark: { ...TURUNCU.dark, ...MOTION },
};

const UNIT: Partial<Record<keyof MeshValues, string>> = {
  "--mesh-blur": "px",
  "--mesh-size": "%",
  "--mesh-orbit": "%",
};

function cssValue(key: keyof MeshValues, value: string | number): string {
  return `${value}${UNIT[key] ?? ""}`;
}

function cssBlock(selector: string, values: MeshValues): string {
  const lines = (Object.keys(values) as (keyof MeshValues)[]).map(
    (key) => `  ${key}: ${cssValue(key, values[key])};`,
  );
  return `${selector} {\n${lines.join("\n")}\n}`;
}

/** Both themes' blocks, as styles/app.css holds them. */
function rootBlocks(sets: Record<Theme, MeshValues>): string {
  return `${cssBlock(":root", sets.light)}\n${cssBlock(':root[data-theme="dark"]', sets.dark)}`;
}

const PHASES: BoardPhase[] = ["waiting", "designing", "picture", "placing", "ready", "stuck"];

function sampleTile(phase: BoardPhase, index: number): BoardTile {
  const item = {
    id: `lab-${phase}`,
    title: [
      "Kahvaltı sofrası",
      "Zeytin hasadı",
      "Stoller N-HIB",
      "Harvest More",
      "Algrow NT",
      "Cellerate",
    ][index],
    date: `2026-12-${String(3 + index * 3).padStart(2, "0")}`,
    contentId: null,
  } as unknown as PlanItem;
  return { item, phase, detail: phase === "stuck" ? "Tasarım ajanı yanıt vermedi" : null };
}

// The demo pictures resolve locally before the first paint (tiles ask for them at once).
registerLocalAssetUrls(demoImageUrls());

const noViewer = { register: () => {}, open: () => false };

export function ChatLab() {
  const [sets, setSets] = useState<Record<Theme, MeshValues>>(APP_VALUES);
  const [theme, setTheme] = useState<Theme>(
    document.documentElement.dataset.theme === "light" ? "light" : "dark",
  );
  const values = sets[theme];
  const [copied, setCopied] = useState(false);
  const [withPicture, setWithPicture] = useState(true);
  const [part, setPart] = useState<"gradient" | "chat">("chat");
  const picture = DEMO_SCRIPT.images[0]?.id ?? null;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    const root = document.documentElement;
    for (const key of Object.keys(values) as (keyof MeshValues)[])
      root.style.setProperty(key, cssValue(key, values[key]));
  }, [values]);

  const set = <K extends keyof MeshValues>(key: K, value: MeshValues[K]) =>
    setSets((all) => ({ ...all, [theme]: { ...all[theme], [key]: value } }));
  const tiles = useMemo(() => PHASES.map(sampleTile), []);

  return (
    <div className="flex h-screen min-h-0 bg-page text-fg">
      <aside className="flex w-[260px] shrink-0 flex-col gap-4 overflow-y-auto border-r border-hairline p-4">
        <div>
          <h1 className="text-heading font-semibold">Sohbet laboratuvarı</h1>
          <p className="mt-1 text-footnote text-fg-3">
            Ayarlar yalnız bu sayfada; beğenince değerleri kopyala.
          </p>
        </div>
        <SegmentedControl<string>
          label="Tema"
          value={theme}
          onChange={(t) => setTheme(t as Theme)}
          options={[
            { value: "dark", label: "Koyu" },
            { value: "light", label: "Açık" },
          ]}
        />
        <SegmentedControl<string>
          label="Bölüm"
          value={part}
          onChange={(p) => setPart(p as "gradient" | "chat")}
          options={[
            { value: "chat", label: "Sohbet" },
            { value: "gradient", label: "Gradient" },
          ]}
        />
        <Group title="Hazır paletler">
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(PRESETS).map(([name, preset]) => (
              <Button
                key={name}
                size="sm"
                variant="secondary"
                onClick={() =>
                  setSets((all) => ({
                    light: { ...all.light, ...preset.light },
                    dark: { ...all.dark, ...preset.dark },
                  }))
                }
              >
                {name}
              </Button>
            ))}
          </div>
        </Group>
        <Group title={`Lekeler · ${theme === "dark" ? "koyu" : "açık"} tema`}>
          {(["--mesh-c1", "--mesh-c2", "--mesh-c3", "--mesh-c4"] as const).map((key, i) => (
            <ColorRow
              key={key}
              label={`Leke ${i + 1}`}
              value={values[key]}
              onChange={(c) => set(key, c)}
            />
          ))}
        </Group>
        <Group title={`Zemin · ${theme === "dark" ? "koyu" : "açık"} tema`}>
          {(["--mesh-base-1", "--mesh-base-2", "--mesh-base-3"] as const).map((key, i) => (
            <ColorRow
              key={key}
              label={`Zemin ${i + 1}`}
              value={values[key]}
              onChange={(c) => set(key, c)}
            />
          ))}
        </Group>
        <Group title="Hareket ve doku">
          <Slider
            label="Bulanıklık"
            unit="px"
            min={0}
            max={60}
            step={1}
            value={values["--mesh-blur"]}
            onChange={(n) => set("--mesh-blur", n)}
          />
          <Slider
            label="Leke boyu"
            unit="%"
            min={40}
            max={150}
            step={1}
            value={values["--mesh-size"]}
            onChange={(n) => set("--mesh-size", n)}
          />
          <Slider
            label="Dönüş çapı"
            unit="%"
            min={0}
            max={60}
            step={1}
            value={values["--mesh-orbit"]}
            onChange={(n) => set("--mesh-orbit", n)}
          />
          <Slider
            label="Yavaşlık"
            unit="×"
            min={0.2}
            max={3}
            step={0.1}
            value={values["--mesh-pace"]}
            onChange={(n) => set("--mesh-pace", n)}
          />
          <Slider
            label="Yoğunluk"
            min={0.2}
            max={1}
            step={0.05}
            value={values["--mesh-opacity"]}
            onChange={(n) => set("--mesh-opacity", n)}
          />
          <Slider
            label="Noise"
            min={0}
            max={1}
            step={0.05}
            value={values["--mesh-noise"]}
            onChange={(n) => set("--mesh-noise", n)}
          />
        </Group>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              void navigator.clipboard.writeText(rootBlocks(sets));
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Kopyalandı" : "Değerleri kopyala"}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setSets(APP_VALUES)}>
            Uygulamadaki hâli
          </Button>
        </div>
        <pre className="selectable overflow-x-auto rounded-[8px] bg-control p-2.5 font-mono text-[11px] leading-relaxed text-fg-2">
          {rootBlocks(sets)}
        </pre>
      </aside>

      {part === "chat" ? (
        <main className="flex min-w-0 flex-1 flex-col">
          {/* Waits at step 0: Bir adım moves it on (Burak: "/demo'yu durdur"). */}
          <DemoChat autoplay={false} />
        </main>
      ) : (
        <main className="flex min-w-0 flex-1 flex-col gap-6 overflow-y-auto p-6">
          <Group title="Büyük önizleme">
            <div className="flex flex-wrap gap-4">
              <div className="relative h-[300px] w-[225px] overflow-hidden rounded-[14px]">
                <MeshGradient seed={0} />
                <span className="absolute inset-0 flex items-center justify-center text-body font-medium text-(--mesh-text)">
                  Tasarlanıyor
                </span>
              </div>
              <div className="relative h-[300px] w-[225px] overflow-hidden rounded-[14px]">
                <MeshGradient seed={3} />
                {withPicture && picture && (
                  <img
                    src={demoImageUrls()[picture]}
                    alt=""
                    className="relative size-full object-cover opacity-35 mix-blend-luminosity"
                  />
                )}
                <span className="absolute inset-0 flex items-center justify-center text-body font-medium text-(--mesh-text)">
                  Görsel üretiliyor
                </span>
              </div>
            </div>
            <label className="mt-2 flex items-center gap-2 text-footnote text-fg-2">
              <input
                type="checkbox"
                checked={withPicture}
                onChange={(e) => setWithPicture(e.target.checked)}
              />
              İkinci kartta tasarım taslağı görünsün
            </label>
          </Group>
          <Group title="Pano kartları · her aşama (uygulamadaki bileşen)">
            <ul className="grid max-w-[720px] grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2">
              {tiles.map((tile, i) => (
                <TileView
                  key={tile.item.id}
                  tile={tile}
                  picture={tile.phase === "picture" || tile.phase === "ready" ? picture : null}
                  view={noViewer}
                  seed={i}
                />
              ))}
            </ul>
          </Group>
        </main>
      )}
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-caption font-medium text-fg-3 uppercase">{title}</h2>
      {children}
    </section>
  );
}

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange(v: string): void;
}) {
  return (
    <label className="flex items-center justify-between gap-2 text-footnote text-fg-2">
      {label}
      <span className="flex items-center gap-2">
        <span className="font-mono text-[11px] text-fg-3">{value}</span>
        <input
          type="color"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="h-6 w-9 cursor-pointer rounded border border-hairline bg-transparent"
        />
      </span>
    </label>
  );
}

function Slider({
  label,
  unit = "",
  min,
  max,
  step,
  value,
  onChange,
}: {
  label: string;
  unit?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange(n: number): void;
}) {
  return (
    <label className="flex flex-col gap-1 text-footnote text-fg-2">
      <span className="flex justify-between">
        {label}
        <span className="tabular-nums text-fg-3">
          {value}
          {unit}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="accent-[var(--accent)]"
      />
    </label>
  );
}
