// Marka → Erişim → Bütçe: the brand's monthly AI cap (`BrandCapSection`). The brand page has no
// users section: since 2026-12-14 accounts, their brands and their role are given only in
// Ayarlar → Kullanıcılar ve roller (settings/sections/users.tsx).

import { useState } from "react";
import { Button, TextField } from "../../components/ui/controls.tsx";
import { describeError } from "../../lib/api.ts";
import { can } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";
import { DetailRow } from "./detail-slot.tsx";
import { parseCap, spendLine, useBrandSpend, useSetBrandCap } from "./users-data.ts";

// --- the brand's monthly AI cap -----------------------------------------------------------------

/**
 * "Aylık yapay zekâ tavanı" (Genel): the owner sets or removes it; an Admin sees this month's
 * spend and the cap. Hidden for accounts without `brand.spend.read`.
 */
export function BrandCapSection({ brandId }: { brandId: string }) {
  const access = useAccess();
  const readable = can(access, "brand.spend.read");
  const editable = can(access, "brand.spend.cap");
  const spend = useBrandSpend(brandId, readable);
  const setCap = useSetBrandCap(brandId);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!readable) return null;
  const data = spend.data;
  const shown = text ?? (data?.monthlyCapUsd != null ? String(data.monthlyCapUsd) : "");
  const save = async (value: number | null) => {
    setBusy(true);
    setError(null);
    try {
      await setCap(value);
      setText(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const parsed = parseCap(shown);
  return (
    <div data-brand-cap="">
      <DetailRow
        label="Aylık yapay zekâ tavanı"
        detail={
          error ? (
            <span role="alert" className="text-danger">
              {error}
            </span>
          ) : spend.isLoading ? (
            "Yükleniyor…"
          ) : spend.isError ? (
            describeError(spend.error)
          ) : data ? (
            <>
              <span className="block">{spendLine(data)}</span>
              {data.exhausted ? (
                <span className="block text-danger">
                  Tavan doldu: yeni ücretli üretimler ay sonuna kadar yapılmaz.
                </span>
              ) : data.warning ? (
                <span className="block text-warning">Tavanın %80'i aşıldı.</span>
              ) : null}
              {!editable && <span className="block text-fg-3">Tavanı Süper admin belirler.</span>}
            </>
          ) : (
            ""
          )
        }
        trailing={
          editable ? (
            <>
              <TextField
                aria-label="Aylık tavan (USD)"
                className="w-[120px]"
                placeholder="Tavan yok"
                inputMode="decimal"
                value={shown}
                onChange={(e) => setText(e.target.value)}
              />
              <Button
                disabled={busy || parsed === undefined || text === null}
                onClick={() => {
                  if (parsed !== undefined) void save(parsed);
                }}
              >
                Kaydet
              </Button>
              {data?.monthlyCapUsd != null && (
                <Button variant="ghost" disabled={busy} onClick={() => void save(null)}>
                  Kaldır
                </Button>
              )}
            </>
          ) : undefined
        }
      />
    </div>
  );
}
