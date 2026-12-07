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
  "--mesh-opacity-dark": number;
}

/** The app's values (styles/app.css :root). */
const APP_VALUES: MeshValues = {
  "--mesh-base-1": "#f3d9c4",
  "--mesh-base-2": "#d9d2f1",
  "--mesh-base-3": "#c8e6df",
  "--mesh-c1": "#f7b99a",
  "--mesh-c2": "#b9a6f2",
  "--mesh-c3": "#94dcc8",
  "--mesh-c4": "#9fc4f5",
  "--mesh-blur": 22,
  "--mesh-size": 85,
  "--mesh-pace": 1,
  "--mesh-orbit": 28,
  "--mesh-opacity": 1,
  "--mesh-opacity-dark": 0.9,
};

const PRESETS: Record<string, Partial<MeshValues>> = {
  Pastel: APP_VALUES,
  "Gün batımı": {
    "--mesh-base-1": "#fbd3b0",
    "--mesh-base-2": "#f6b6c4",
    "--mesh-base-3": "#d8c3f0",
    "--mesh-c1": "#ff9f7a",
    "--mesh-c2": "#f78fb3",
    "--mesh-c3": "#ffc477",
    "--mesh-c4": "#b79cf2",
  },
  Deniz: {
    "--mesh-base-1": "#cfe8f3",
    "--mesh-base-2": "#c9d9f6",
    "--mesh-base-3": "#cdeee2",
    "--mesh-c1": "#8fd3e8",
    "--mesh-c2": "#9fb5f5",
    "--mesh-c3": "#86e0c0",
    "--mesh-c4": "#b4a4f0",
  },
  Turuncu: {
    "--mesh-base-1": "#fde1cc",
    "--mesh-base-2": "#fbd0b3",
    "--mesh-base-3": "#f6e3d3",
    "--mesh-c1": "#ff9a5c",
    "--mesh-c2": "#ffbf8a",
    "--mesh-c3": "#f7c6a5",
    "--mesh-c4": "#ffd9b8",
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

function rootBlock(values: MeshValues): string {
  const lines = (Object.keys(values) as (keyof MeshValues)[]).map(
    (key) => `  ${key}: ${cssValue(key, values[key])};`,
  );
  return `:root {\n${lines.join("\n")}\n}`;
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
  const [values, setValues] = useState<MeshValues>(APP_VALUES);
  const [theme, setTheme] = useState<"dark" | "light">(
    document.documentElement.dataset.theme === "light" ? "light" : "dark",
  );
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
    setValues((v) => ({ ...v, [key]: value }));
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
          onChange={(t) => setTheme(t as "dark" | "light")}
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
                onClick={() => setValues((v) => ({ ...v, ...preset }))}
              >
                {name}
              </Button>
            ))}
          </div>
        </Group>
        <Group title="Lekeler">
          {(["--mesh-c1", "--mesh-c2", "--mesh-c3", "--mesh-c4"] as const).map((key, i) => (
            <ColorRow
              key={key}
              label={`Leke ${i + 1}`}
              value={values[key]}
              onChange={(c) => set(key, c)}
            />
          ))}
        </Group>
        <Group title="Zemin">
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
            label="Yoğunluk · açık"
            min={0.2}
            max={1}
            step={0.05}
            value={values["--mesh-opacity"]}
            onChange={(n) => set("--mesh-opacity", n)}
          />
          <Slider
            label="Yoğunluk · koyu"
            min={0.2}
            max={1}
            step={0.05}
            value={values["--mesh-opacity-dark"]}
            onChange={(n) => set("--mesh-opacity-dark", n)}
          />
        </Group>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              void navigator.clipboard.writeText(rootBlock(values));
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Kopyalandı" : "Değerleri kopyala"}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setValues(APP_VALUES)}>
            Uygulamadaki hâli
          </Button>
        </div>
        <pre className="selectable overflow-x-auto rounded-[8px] bg-control p-2.5 font-mono text-[11px] leading-relaxed text-fg-2">
          {rootBlock(values)}
        </pre>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col gap-6 overflow-y-auto p-6">
        <Group title="Büyük önizleme">
          <div className="flex flex-wrap gap-4">
            <div className="relative h-[300px] w-[225px] overflow-hidden rounded-[14px]">
              <MeshGradient seed={0} />
              <span className="absolute inset-0 flex items-center justify-center text-body font-medium text-black/65">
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
              <span className="absolute inset-0 flex items-center justify-center text-body font-medium text-black/65">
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
