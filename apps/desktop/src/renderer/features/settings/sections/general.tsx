// Ayarlar → Genel (the output folder), Görünüm (theme, name), Bildirimler and Hakkında (version,
// data folder, the setup guide, the app tour, keyboard shortcuts).
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { Appearance } from "../../../../shared/ipc.ts";
import { Button, SegmentedControl, Switch, TextField } from "../../../components/ui/controls.tsx";
import { bridge } from "../../../lib/bridge.ts";
import { isWeb } from "../../../lib/platform.ts";
import { useOwnerIdentity } from "../../../state/owner-name.ts";
import { useSettings } from "../../../state/studio.tsx";
import { isOwner } from "../../access/access.ts";
import { useAccess } from "../../access/use-access.tsx";
import { systemBridge } from "../../accounts/use-accounts.ts";
import { displayPath } from "../../onboarding/model.ts";
import { useOutputFolder } from "../../onboarding/output-folder.tsx";
import { reopenOnboarding } from "../../onboarding/store.ts";
import { startTour } from "../../onboarding/tour.tsx";
import { updateDetail, updatesBridge, useUpdates } from "../../updates/use-updates.ts";
import { ITEMS } from "../catalog.ts";
import { Pane, Row } from "../parts.tsx";
import { closeSettings, useSettingsSheet } from "../store.ts";

/**
 * Ayarlar → Genel: the output folder (main/output-folder.ts checks and saves it; the writer that
 * fills it reads `settings.outputFolder`). "Değiştir…" opens the folder picker.
 */
export function GeneralSection() {
  const folder = useOutputFolder();
  const chosen = folder.path.trim() !== "";
  const lines = [
    chosen
      ? displayPath(folder.path)
      : "Seçilmedi: onaylanan içerikler kaydedilemez. Bir klasör seç.",
    ITEMS.outputFolder.detail,
  ];
  if (!folder.available) lines.push("Klasör yalnızca Studio uygulamasında seçilir.");
  if (folder.error) lines.push(folder.error);
  return (
    <Pane title="Genel">
      <Row
        item={ITEMS.outputFolder}
        detail={lines.join("\n")}
        detailTone={folder.error ? "danger" : chosen ? "default" : "accent"}
      >
        <Button
          disabled={!folder.available || !chosen || folder.busy !== null}
          onClick={() => void folder.reveal()}
        >
          Finder'da göster
        </Button>
        <Button
          variant={chosen ? "secondary" : "primary"}
          disabled={!folder.available || folder.busy !== null}
          onClick={() => void folder.choose()}
        >
          {chosen ? "Değiştir…" : "Klasör seç…"}
        </Button>
      </Row>
    </Pane>
  );
}

export const OWNER_NAME_DETAIL_WITHOUT_GOOGLE =
  "Kenar çubuğunda ve selamlamada görünür. Boş bırakırsan Claude hesabındaki adın kullanılır.";

export function AppearanceSection() {
  const { settings, update } = useSettings();
  const owner = useOwnerIdentity();
  const [name, setName] = useState(settings.ownerName);
  useEffect(() => setName(settings.ownerName), [settings.ownerName]);
  const save = () => {
    const trimmed = name.trim();
    setName(trimmed);
    if (trimmed !== settings.ownerName) update({ ownerName: trimmed });
  };
  return (
    <Pane title="Görünüm">
      <Row item={ITEMS.theme}>
        <SegmentedControl<Appearance>
          label={ITEMS.theme.title}
          value={settings.appearance}
          onChange={(appearance) => update({ appearance })}
          options={[
            { value: "system", label: "Sistem" },
            { value: "light", label: "Açık" },
            { value: "dark", label: "Koyu" },
          ]}
        />
      </Row>
      <Row
        item={ITEMS.ownerName}
        // Where there is no Google account (cloud mode, the web app): the Claude account's name.
        detail={owner.googleMode ? undefined : OWNER_NAME_DETAIL_WITHOUT_GOOGLE}
      >
        <TextField
          className="w-[220px]"
          aria-label={ITEMS.ownerName.title}
          placeholder={owner.fallback || "Adın"}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
          }}
        />
      </Row>
    </Pane>
  );
}

export function NotificationsSection() {
  const { settings, update } = useSettings();
  return (
    <Pane title="Bildirimler">
      <Row item={ITEMS.notifications} tag="Bu Mac">
        <Switch
          label={ITEMS.notifications.title}
          checked={settings.notificationsEnabled}
          onChange={(on) => update({ notificationsEnabled: on })}
        />
      </Row>
    </Pane>
  );
}

export const SHORTCUTS: { title: string; rows: [string, string][] }[] = [
  {
    title: "Genel",
    rows: [
      ["⌘N", "Yeni sohbet"],
      ["⌘K", "Ara: sohbetler"],
      ["⌘,", "Ayarlar"],
      ["⇧⌘/", "Klavye kısayolları"],
    ],
  },
  {
    title: "Gezinme",
    rows: [
      ["⌘[  ·  ⌘]", "Geri  ·  İleri"],
      ["⌘\\", "Kenar çubuğu"],
      ["⌥⌘I", "Sağ panel: Ayrıntılar, işler, takvim, medya, marka, iPhone"],
      ["⇧⌘P", "Profil"],
      ["⇧⌘K", "Takvim"],
      ["⇧⌘M", "Medya"],
    ],
  },
  {
    title: "Marka",
    rows: [
      ["⇧⌘N", "Yeni marka"],
      ["⇧⌘B", "Marka ayarları"],
    ],
  },
  {
    title: "Post",
    rows: [
      ["␣", "Hızlı bakış"],
      ["⌘↩", "Onayla"],
      ["⌘Z  ·  ⇧⌘Z", "Geri al  ·  Yinele"],
      ["← →", "Slaytlar"],
    ],
  },
  {
    title: "Sohbet",
    rows: [
      ["↩  ·  ⇧↩", "Gönder  ·  Yeni satır"],
      ["@", "Görsel takma adı öner"],
      ["⌘V", "Görseli yapıştır (eklenir)"],
    ],
  },
  {
    title: "Ayarlar",
    rows: [
      ["⌘F", "Ayarlarda ara"],
      ["esc", "Aramayı temizle, sonra kapat"],
    ],
  },
];

export function AboutSection() {
  const system = systemBridge();
  const info = useQuery({
    queryKey: ["system-info"],
    queryFn: () => system?.info() ?? Promise.resolve(null),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const shortcutsRequested = useSettingsSheet((s) => s.shortcutsRequested);
  const packaging = bridge().packaging ?? null;
  const runtime = useQuery({
    queryKey: ["runtime-info", "about"],
    queryFn: () => packaging?.runtime() ?? Promise.resolve(null),
    enabled: packaging !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [shortcuts, setShortcuts] = useState(false);
  // Yardım → Klavye kısayolları (also while Hakkında is already open).
  useEffect(() => {
    if (!shortcutsRequested) return;
    setShortcuts(true);
    useSettingsSheet.setState({ shortcutsRequested: false });
  }, [shortcutsRequested]);
  // The web app (lib/platform.ts): no data folder and no Mac first-run guide.
  const web = isWeb();
  // The setup guide is the owner's (app-shell renders it for the owner only).
  const owner = isOwner(useAccess());
  const version = info.data
    ? `${info.data.version} · Electron ${info.data.electron.split(".")[0]}`
    : system
      ? "—"
      : web
        ? "Studio web"
        : "Tarayıcı önizlemesi";
  const updates = useUpdates();
  const updateLine = updateDetail(updates);
  const build = runtime.data
    ? `${runtime.data.mode === "packaged" ? "Kurulu Studio" : "Geliştirme kopyası (depodan)"} · ${updateLine ?? runtime.data.updates.note}`
    : (updateLine ?? undefined);
  const updating = updates?.state.kind === "checking" || updates?.state.kind === "downloading";
  return (
    <Pane title="Hakkında">
      <Row item={ITEMS.version} detail={build}>
        <span className="selectable text-body text-fg-2 tabular-nums">{version}</span>
        {updates?.enabled &&
          (updates.state.kind === "ready" ? (
            <Button variant="primary" onClick={() => void updatesBridge()?.restart()}>
              Yeniden başlat ve güncelle
            </Button>
          ) : (
            <Button disabled={updating} onClick={() => void updatesBridge()?.check()}>
              Güncellemeleri denetle
            </Button>
          ))}
      </Row>
      {!web && (
        <Row
          item={ITEMS.dataFolder}
          detail={`${ITEMS.dataFolder.detail}${info.data ? ` ${info.data.stateDir}` : ""}`}
        >
          <Button disabled={!system} onClick={() => void system?.reveal("data")}>
            Göster
          </Button>
        </Row>
      )}
      {!web && owner && (
        <Row item={ITEMS.onboarding}>
          <Button
            onClick={() => {
              closeSettings();
              reopenOnboarding();
            }}
          >
            Kurulumu yeniden göster
          </Button>
        </Row>
      )}
      {!web && (
        <Row item={ITEMS.tour}>
          <Button
            onClick={() => {
              closeSettings();
              startTour();
            }}
          >
            Turu başlat
          </Button>
        </Row>
      )}
      <Row
        item={ITEMS.shortcuts}
        footer={
          shortcuts ? (
            <div className="grid grid-cols-2 gap-x-8 gap-y-4">
              {SHORTCUTS.map((group) => (
                <div key={group.title}>
                  <div className="mb-1.5 text-footnote font-medium text-fg-3">{group.title}</div>
                  {group.rows.map(([keys, what]) => (
                    <div key={keys} className="flex gap-3 py-0.5 text-body">
                      <span className="w-[92px] shrink-0 text-fg-2 tabular-nums">{keys}</span>
                      <span className="min-w-0 text-fg">{what}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : undefined
        }
      >
        <Button onClick={() => setShortcuts((s) => !s)}>{shortcuts ? "Gizle" : "Göster"}</Button>
      </Row>
    </Pane>
  );
}
