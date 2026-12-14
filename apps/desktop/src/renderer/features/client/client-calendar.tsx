// The customer's Takvim: what is scheduled and published for their brand (only posts the agency
// sent them), day by day (`/api/client/calendar`, 30 days back to 60 ahead by default). A post
// opens its "Gönderi" page (approve / revise / comment), like on the Profil.
import { useQuery } from "@tanstack/react-query";
import { cn, Spinner } from "../../components/ui/controls.tsx";
import { PlatformIcon } from "../../components/ui/icons.tsx";
import { describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { calendarDays, clientTime } from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";
import { ClientPostPage } from "./client-post-page.tsx";
import { useOpenedPost } from "./client-profile.tsx";

export function ClientCalendar() {
  const { api, brandId } = useClient();
  const [opened, open, close] = useOpenedPost();
  const calendar = useQuery({
    queryKey: clientKeys.calendar(brandId),
    queryFn: () => api.calendar(brandId ? { brandId } : {}),
    enabled: brandId !== null,
    staleTime: 60_000,
  });
  const days = calendarDays(calendar.data?.items ?? []);
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {opened && <ClientPostPage id={opened} onBack={close} />}
      <div className={cn("scroll-area min-h-0 flex-1", opened && "hidden")}>
        <div className="mx-auto w-full max-w-[760px] px-6 pt-6 pb-12">
          <header className="pb-5">
            <h1 className="text-title font-semibold text-fg">Takvim</h1>
            <p className="text-body text-fg-2">Zamanlanan ve yayımlanan postların.</p>
          </header>
          {calendar.isLoading ? (
            <p className="flex items-center gap-2 text-body text-fg-2">
              <Spinner /> Yükleniyor…
            </p>
          ) : calendar.isError ? (
            <p role="alert" className="text-body text-danger">
              {describeError(calendar.error)}
            </p>
          ) : days.length === 0 ? (
            <p className="text-body text-fg-2">Bu aralıkta zamanlanmış post yok.</p>
          ) : (
            <ol aria-label="Takvim" className="flex flex-col gap-5">
              {days.map((day) => (
                <li key={day.key}>
                  <h2
                    className={cn(
                      "mb-1.5 text-footnote font-medium",
                      day.key === today ? "text-accent-text" : "text-fg-3",
                    )}
                  >
                    {day.key === today ? `Bugün · ${day.label}` : day.label}
                  </h2>
                  <ul className="flex flex-col">
                    {day.items.map((item) => (
                      <li key={`${item.contentId}-${item.platform}-${item.scheduledAt}`}>
                        <button
                          type="button"
                          onClick={() => open(item.contentId)}
                          className="flex w-full items-center gap-3 rounded-[10px] px-2 py-1.5 text-left hover:bg-control"
                        >
                          <span className="size-11 shrink-0 overflow-hidden rounded-[6px] bg-field">
                            {item.coverAssetId && (
                              <img
                                src={thumbUrl(item.coverAssetId, 44)}
                                alt=""
                                className="size-full object-cover"
                              />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-body text-fg">
                              {item.title ?? "Post"}
                            </span>
                            <span className="flex items-center gap-1.5 text-footnote text-fg-2">
                              <PlatformIcon platform={item.platform} size={12} />
                              {`${clientTime(item.scheduledAt)} · ${item.status === "published" ? "Yayında" : "Zamanlandı"}`}
                            </span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
}
