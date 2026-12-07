// The chat lab (dev only, ?demo=chat-lab; 2026-12-07, Burak: "tarayıcıda canlı canlı hızlıca
// düzenleyelim, sonra uygulamaya aktarırız"): the production tile's mesh gradient with live
// controls (they set the CSS variables of styles/app.css on this page only), the board's tiles in
// every phase, and the /demo conversation playing beside them with the real chat components.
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
}

const MOTION = {
  "--mesh-blur": 26,
  "--mesh-size": 78,
  "--mesh-pace": 1,
  "--mesh-orbit": 30,
  "--mesh-opacity": 1,
} as const;

/** The app's values (styles/app.css: light on :root, dark on the dark theme). */
const APP_VALUES: Record<Theme, MeshValues> = {
  light: {
    "--mesh-base-1": "#ffe1cc",
    "--mesh-base-2": "#e3d9ff",
    "--mesh-base-3": "#cdf3ea",
    "--mesh-c1": "#ff9b6b",
    "--mesh-c2": "#a78bfa",
    "--mesh-c3": "#3fd8b4",
    "--mesh-c4": "#6aa8ff",
    ...MOTION,
  },
  dark: {
    "--mesh-base-1": "#2a1830",
    "--mesh-base-2": "#161a36",
    "--mesh-base-3": "#0f2a2a",
    "--mesh-c1": "#c2410c",
    "--mesh-c2": "#7c3aed",
    "--mesh-c3": "#0d9488",
    "--mesh-c4": "#2563eb",
    ...MOTION,
  },
};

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

/** Palettes, each in a light and a dark version (applied to the theme on screen). */
const PRESETS: Record<string, Record<Theme, Colors>> = {
  Studio: { light: APP_VALUES.light, dark: APP_VALUES.dark },
  "Gün batımı": {
    light: {
      "--mesh-base-1": "#ffd6bd",
      "--mesh-base-2": "#ffc9d9",
      "--mesh-base-3": "#e6d4ff",
      "--mesh-c1": "#ff7a45",
      "--mesh-c2": "#f0559b",
      "--mesh-c3": "#ffb020",
      "--mesh-c4": "#9b6bff",
    },
    dark: {
      "--mesh-base-1": "#3a1420",
      "--mesh-base-2": "#2a1236",
      "--mesh-base-3": "#3a2410",
      "--mesh-c1": "#e0481b",
      "--mesh-c2": "#be185d",
      "--mesh-c3": "#d97706",
      "--mesh-c4": "#6d28d9",
    },
  },
  Deniz: {
    light: {
      "--mesh-base-1": "#cdeeff",
      "--mesh-base-2": "#d4dcff",
      "--mesh-base-3": "#c9f5e6",
      "--mesh-c1": "#38bdf8",
      "--mesh-c2": "#6366f1",
      "--mesh-c3": "#2dd4bf",
      "--mesh-c4": "#a78bfa",
    },
    dark: {
      "--mesh-base-1": "#0b2233",
      "--mesh-base-2": "#141a3d",
      "--mesh-base-3": "#06291f",
      "--mesh-c1": "#0369a1",
      "--mesh-c2": "#4338ca",
      "--mesh-c3": "#0f766e",
      "--mesh-c4": "#6d28d9",
    },
  },
  Turuncu: {
    light: {
      "--mesh-base-1": "#ffe0c7",
      "--mesh-base-2": "#ffd1b0",
      "--mesh-base-3": "#fff0dc",
      "--mesh-c1": "#ff7a1a",
      "--mesh-c2": "#ff4d4d",
      "--mesh-c3": "#ffb347",
      "--mesh-c4": "#ff8fab",
    },
    dark: {
      "--mesh-base-1": "#33160a",
      "--mesh-base-2": "#2b0f14",
      "--mesh-base-3": "#33240a",
      "--mesh-c1": "#ea580c",
      "--mesh-c2": "#b91c1c",
      "--mesh-c3": "#b45309",
      "--mesh-c4": "#9d174d",
    },
  },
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
        <Group title="Sohbet demosu (gerçek bileşenler, /demo senaryosu)">
          <div className="flex h-[860px] max-w-[820px] flex-col overflow-hidden rounded-[12px] border border-hairline">
            <DemoChat onExit={() => {}} />
          </div>
        </Group>
      </main>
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
