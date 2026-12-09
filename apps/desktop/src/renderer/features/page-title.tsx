// The top bar's title on the Takvim / Medya / Markalar / Marka profili / Performans / Yorumlar
// pages: the page and its brand.
import { type BrandTab, DEFAULT_BRAND_TAB, type Route, useAppStore } from "../state/app-store.ts";
import { useBrands } from "../state/studio.tsx";
import { useBrandProducts } from "./brand/products-data.ts";
import { usePanelBrand } from "./panel-brand.ts";

type PageRoute = Extract<
  Route,
  { kind: "calendar" | "media" | "brands" | "brand" | "performance" | "comments" }
>;

export function isPageRoute(route: Route): route is PageRoute {
  return (
    route.kind === "calendar" ||
    route.kind === "media" ||
    route.kind === "brands" ||
    route.kind === "brand" ||
    route.kind === "performance" ||
    route.kind === "comments"
  );
}

const TITLES: Record<PageRoute["kind"], string> = {
  calendar: "Takvim",
  media: "Medya",
  brands: "Markalar",
  brand: "Marka profili",
  performance: "Performans",
  comments: "Yorumlar",
};

const TAB_TITLE: Record<BrandTab, string> = {
  general: "Marka",
  writing: "Yazım",
  design: "Tasarım",
  samples: "Örnekler",
  products: "Ürünler",
  rules: "Kurallar",
  days: "Özel günler",
  access: "Erişim",
};

interface Crumb {
  label: string;
  /** Where the crumb goes; the last one (the page shown) goes nowhere. */
  to: Route | null;
}

/** "Markalar / Wecra / Ürünler / Ürün adı": the way to the page shown, each step a way back. */
function brandCrumbs(
  route: Extract<Route, { kind: "brand" }>,
  brandName: string | undefined,
  productName: string | undefined,
): Crumb[] {
  const tab = route.tab ?? DEFAULT_BRAND_TAB;
  const crumbs: Crumb[] = [
    { label: TITLES.brands, to: { kind: "brands" } },
    { label: brandName ?? "Marka", to: { kind: "brand", id: route.id, tab: DEFAULT_BRAND_TAB } },
    { label: TAB_TITLE[tab], to: { kind: "brand", id: route.id, tab } },
  ];
  if (route.product) crumbs.push({ label: productName ?? "Ürün", to: null });
  const last = crumbs[crumbs.length - 1];
  if (last) last.to = null;
  return crumbs;
}

function Breadcrumb({ crumbs }: { crumbs: Crumb[] }) {
  const navigate = useAppStore((s) => s.navigate);
  return (
    <nav
      aria-label="Konum"
      className="no-drag flex min-w-0 items-center gap-1.5 px-2.5 text-body-lg"
    >
      {crumbs.map((crumb, index) => {
        const to = crumb.to;
        return (
          <span key={`${index}:${crumb.label}`} className="flex min-w-0 items-center gap-1.5">
            {index > 0 && (
              <span aria-hidden="true" className="text-fg-3">
                /
              </span>
            )}
            {to ? (
              <button
                type="button"
                onClick={() => navigate(to)}
                className="truncate text-fg-3 hover:text-fg"
              >
                {crumb.label}
              </button>
            ) : (
              <span aria-current="page" className="truncate text-fg">
                {crumb.label}
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}

function BrandTitle({ route }: { route: Extract<Route, { kind: "brand" }> }) {
  const brands = useBrands();
  const products = useBrandProducts(route.product ? route.id : null);
  return (
    <Breadcrumb
      crumbs={brandCrumbs(
        route,
        brands.data?.find((b) => b.id === route.id)?.name,
        products.data?.find((p) => p.id === route.product)?.name,
      )}
    />
  );
}

export function PageTitle({ route }: { route: PageRoute }) {
  const { brand } = usePanelBrand();
  if (route.kind === "brand") return <BrandTitle route={route} />;
  if (route.kind === "brands") return <Breadcrumb crumbs={[{ label: TITLES.brands, to: null }]} />;
  return (
    <span className="flex min-w-0 items-center gap-1.5 px-2.5 text-body-lg text-fg">
      <span className="truncate">{TITLES[route.kind]}</span>
      {brand?.name && <span className="truncate text-fg-2">· {brand.name}</span>}
    </span>
  );
}
