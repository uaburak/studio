// Müşteri paneli: giriş, davet, marka görünümleri (Planlar, Postlar, Profil), yönetim.
// Bağımlılık yok. Kullanıcı ya da Mac'ten gelen metin DOM'a yalnızca textContent ile girer.

import {
  brandPath,
  contentTypeLabel,
  dayKey,
  formatDateTime,
  formatDay,
  formatPeriod,
  groupByDay,
  monthGrid,
  monthTitle,
  parseRoute,
  platformsLabel,
  postPath,
  postStatusLabel,
  postWhen,
  profileCounts,
  profileGrid,
  shiftMonth,
} from "./lib/model.js";

const root = document.getElementById("root");
let config = { turnstileSiteKey: null };
/** Oturumdaki kullanıcı ve görebildiği markalar (bir kez okunur, girişte yenilenir). */
let session = null;
/** Sayfaların kendi ek bölümleri (Faz 4: yorumlar, Faz 5: sohbet) buraya takılır. */
export const extensions = { postDetail: [], tabs: [], admin: [] };

// --- küçük yardımcılar -------------------------------------------------------------------

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** replaceChildren that, like h(), skips null / false / undefined (the DOM would print "null"). */
export function fill(el, ...children) {
  el.replaceChildren(
    ...children.flat().filter((c) => c !== null && c !== undefined && c !== false),
  );
}

function show(...nodes) {
  fill(root, ...nodes);
  window.scrollTo(0, 0);
}

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/portal/api${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        "x-portal-request": "1",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError(0, "network", "Bağlantı kurulamadı. İnternetinizi kontrol edin.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = data.error ?? {};
    throw new ApiError(res.status, error.code ?? "error", error.message ?? "Bir sorun oluştu.");
  }
  return data;
}

export function go(path) {
  history.pushState(null, "", path);
  route();
}

export const message = (err) => (err instanceof ApiError ? err.message : "Bir sorun oluştu.");

function link(path, attrs, ...children) {
  return h(
    "a",
    {
      href: path,
      ...attrs,
      onclick: (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        go(path);
      },
    },
    ...children,
  );
}

const loading = () => h("p", { class: "muted center pad" }, "Yükleniyor…");

function errorBox(err, retry) {
  return h(
    "div",
    { class: "card center" },
    h("p", {}, message(err)),
    retry ? h("button", { class: "secondary small", onclick: retry }, "Tekrar dene") : null,
  );
}

const empty = (text) => h("p", { class: "muted center pad" }, text);

// --- Turnstile ---------------------------------------------------------------------------

let turnstileReady = null;

function loadTurnstile() {
  if (!config.turnstileSiteKey) return Promise.resolve(null);
  turnstileReady ??= new Promise((resolve, reject) => {
    const script = h("script", {
      src: "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
      async: true,
    });
    script.addEventListener("load", () => resolve(window.turnstile));
    script.addEventListener("error", reject);
    document.head.append(script);
  });
  return turnstileReady;
}

function turnstileField(slot) {
  let token;
  let widgetId;
  loadTurnstile()
    .then((ts) => {
      if (!ts) return;
      widgetId = ts.render(slot, {
        sitekey: config.turnstileSiteKey,
        language: "tr",
        callback: (t) => {
          token = t;
        },
        "expired-callback": () => {
          token = undefined;
        },
      });
    })
    .catch(() => {
      slot.textContent = "Doğrulama yüklenemedi. Sayfayı yenileyin.";
    });
  return {
    get: () => token,
    reset: () => {
      token = undefined;
      if (widgetId !== undefined) window.turnstile?.reset(widgetId);
    },
  };
}

// --- giriş ve davet ----------------------------------------------------------------------

function loginView() {
  const email = h("input", {
    type: "email",
    name: "email",
    autocomplete: "username",
    required: true,
  });
  const password = h("input", {
    type: "password",
    name: "password",
    autocomplete: "current-password",
    required: true,
  });
  const slot = h("div", { class: "turnstile" });
  const error = h("p", { class: "error", role: "alert" });
  const submit = h("button", { type: "submit", class: "block" }, "Giriş yap");
  const turnstile = turnstileField(slot);

  show(
    h(
      "div",
      { class: "page" },
      h("h1", {}, "Müşteri Paneli"),
      h("p", { class: "muted" }, "Planlarınızı ve paylaşımlarınızı buradan takip edebilirsiniz."),
      h(
        "form",
        {
          class: "card",
          onsubmit: async (event) => {
            event.preventDefault();
            error.textContent = "";
            submit.disabled = true;
            try {
              await api("POST", "/auth/login", {
                email: email.value,
                password: password.value,
                turnstileToken: turnstile.get(),
              });
              session = null;
              go("/app");
            } catch (err) {
              error.textContent = message(err);
              turnstile.reset();
            } finally {
              submit.disabled = false;
            }
          },
        },
        h("label", {}, "E-posta", email),
        h("label", {}, "Şifre", password),
        slot,
        submit,
        error,
      ),
      h(
        "p",
        { class: "muted center" },
        "Hesabınız yoksa ya da şifrenizi unuttuysanız Burak ile iletişime geçin.",
      ),
    ),
  );
}

async function inviteView() {
  const token = location.hash.slice(1);
  // Token'ı adres çubuğundan ve geçmişten kaldır (ekran görüntüsü / paylaşım sızıntısı).
  history.replaceState(null, "", "/app/davet");
  let invite;
  try {
    invite = await api("POST", "/invites/inspect", { token });
  } catch (err) {
    show(
      h(
        "div",
        { class: "page" },
        h("h1", {}, "Davet"),
        h(
          "div",
          { class: "card" },
          h("p", {}, message(err)),
          h("p", { class: "muted" }, "Yeni bir bağlantı için Burak ile iletişime geçin."),
        ),
      ),
    );
    return;
  }

  const password = h("input", {
    type: "password",
    autocomplete: "new-password",
    minlength: 10,
    required: true,
  });
  const again = h("input", {
    type: "password",
    autocomplete: "new-password",
    minlength: 10,
    required: true,
  });
  const slot = h("div", { class: "turnstile" });
  const error = h("p", { class: "error", role: "alert" });
  const submit = h("button", { type: "submit", class: "block" }, "Şifremi belirle");
  const turnstile = turnstileField(slot);

  show(
    h(
      "div",
      { class: "page" },
      h("h1", {}, `Hoş geldiniz, ${invite.name}`),
      h("p", { class: "muted" }, `${invite.email} için bir şifre belirleyin (en az 10 karakter).`),
      h(
        "form",
        {
          class: "card",
          onsubmit: async (event) => {
            event.preventDefault();
            error.textContent = "";
            if (password.value !== again.value) {
              error.textContent = "Şifreler aynı değil.";
              return;
            }
            submit.disabled = true;
            try {
              await api("POST", "/invites/accept", {
                token,
                password: password.value,
                turnstileToken: turnstile.get(),
              });
              session = null;
              go("/app");
            } catch (err) {
              error.textContent = message(err);
              turnstile.reset();
            } finally {
              submit.disabled = false;
            }
          },
        },
        h("label", {}, "Şifre", password),
        h("label", {}, "Şifre (tekrar)", again),
        slot,
        submit,
        error,
      ),
    ),
  );
}

// --- oturum ve kabuk ---------------------------------------------------------------------

/** Oturumu okur; yoksa giriş ekranına gönderir ve null döner. */
async function requireSession() {
  if (session) return session;
  try {
    const me = await api("GET", "/me");
    const { brands } = await api("GET", "/brands");
    session = { user: me.user, brands };
    return session;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      history.replaceState(null, "", "/");
      loginView();
      return null;
    }
    show(h("div", { class: "page" }, errorBox(err, route)));
    return null;
  }
}

async function logout(all) {
  await api("POST", all ? "/auth/logout-all" : "/auth/logout").catch(() => {});
  session = null;
  go("/");
}

const TABS = [
  { id: "postlar", label: "Postlar" },
  { id: "takvim", label: "Takvim" },
  { id: "planlar", label: "Planlar" },
  { id: "profil", label: "Profil" },
];

/** Marka sayfalarının ortak kabuğu: başlık, marka seçici, alt sekmeler. */
function brandShell(s, brandId, active, ...content) {
  const brand = s.brands.find((b) => b.id === brandId);
  const tabs = [...TABS, ...extensions.tabs];
  const picker =
    s.brands.length > 1
      ? h(
          "select",
          {
            class: "brand-picker",
            "aria-label": "Marka",
            onchange: (event) => go(brandPath(event.target.value, active)),
          },
          s.brands.map((b) => h("option", { value: b.id, selected: b.id === brandId }, b.name)),
        )
      : h("strong", { class: "brand-name" }, brand?.name ?? "");
  return h(
    "div",
    { class: "shell" },
    h(
      "header",
      { class: "topbar" },
      picker,
      h(
        "div",
        { class: "row" },
        s.user.role === "admin" ? link("/app/yonetim", { class: "chip" }, "Yönetim") : null,
        h(
          "details",
          { class: "menu" },
          h("summary", { "aria-label": "Hesap" }, s.user.name),
          h(
            "div",
            { class: "menu-body" },
            h("p", { class: "muted small" }, s.user.email),
            h("button", { class: "secondary small", onclick: () => logout(false) }, "Çıkış"),
            h(
              "button",
              { class: "secondary small", onclick: () => logout(true) },
              "Tüm cihazlarda çıkış",
            ),
          ),
        ),
      ),
    ),
    h("main", { class: "page" }, ...content),
    h(
      "nav",
      { class: "tabbar", "aria-label": "Bölümler" },
      tabs.map((t) =>
        link(
          brandPath(brandId, t.id),
          {
            class: t.id === active ? "tab active" : "tab",
            "aria-current": t.id === active ? "page" : null,
          },
          t.label,
        ),
      ),
    ),
  );
}

/** Marka görünümü: kabuğu hemen çizer, içeriği yükler. */
async function brandView(s, brandId, active, load) {
  const body = h("div", {}, loading());
  show(brandShell(s, brandId, active, body));
  const render = async () => {
    fill(body, loading());
    try {
      fill(body, ...[await load()].flat());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        session = null;
        return go("/");
      }
      fill(body, errorBox(err, render));
    }
  };
  await render();
}

// --- postlar ------------------------------------------------------------------------------

function statusChip(status) {
  return h("span", { class: `status status-${status}` }, postStatusLabel(status));
}

function postMeta(post) {
  const when = postWhen(post);
  return h(
    "p",
    { class: "muted small" },
    [
      contentTypeLabel(post.type),
      platformsLabel(post.platforms),
      when ? formatDateTime(when) : "Tarih yok",
    ]
      .filter(Boolean)
      .join(" · "),
  );
}

function gallery(media, title) {
  if (media.length === 0) return h("div", { class: "media-missing" }, "Görsel yok");
  return h(
    "div",
    { class: "gallery", tabindex: 0, "aria-label": `${title}: ${media.length} görsel` },
    media.map((m, i) =>
      h("img", {
        src: m.url,
        width: m.width,
        height: m.height,
        alt: `${title} (${i + 1}/${media.length})`,
        loading: "lazy",
        decoding: "async",
      }),
    ),
  );
}

function postCard(brandId, post) {
  return h(
    "article",
    { class: "card post" },
    h(
      "div",
      { class: "row spread" },
      link(postPath(brandId, post.id), { class: "post-title" }, post.title || "Başlıksız"),
      statusChip(post.status),
    ),
    postMeta(post),
    gallery(post.media, post.title),
    post.caption ? h("p", { class: "caption clamp" }, post.caption) : null,
    link(postPath(brandId, post.id), { class: "small" }, "Ayrıntı"),
  );
}

async function postsView(s, brandId) {
  await brandView(s, brandId, "postlar", async () => {
    const { posts } = await api("GET", `/brands/${encodeURIComponent(brandId)}/posts`);
    if (posts.length === 0) {
      return empty("Henüz paylaşılacak bir post yok. Hazırlananlar burada görünecek.");
    }
    return posts.map((p) => postCard(brandId, p));
  });
}

async function calendarView(s, brandId) {
  const now = dayKey(new Date().toISOString());
  let year = Number(now.slice(0, 4));
  let month = Number(now.slice(5, 7));
  let selected = now;
  await brandView(s, brandId, "takvim", async () => {
    const { posts } = await api("GET", `/brands/${encodeURIComponent(brandId)}/posts`);
    const byDay = groupByDay(posts);
    const holder = h("div");
    const draw = () => {
      const dayPosts = byDay.get(selected) ?? [];
      fill(
        holder,
        h(
          "div",
          { class: "row spread calendar-head" },
          h(
            "button",
            { class: "secondary small", "aria-label": "Önceki ay", onclick: () => move(-1) },
            "‹",
          ),
          h("strong", {}, monthTitle(year, month)),
          h(
            "button",
            { class: "secondary small", "aria-label": "Sonraki ay", onclick: () => move(1) },
            "›",
          ),
        ),
        h(
          "div",
          { class: "calendar", role: "grid" },
          ["Pt", "Sa", "Ça", "Pe", "Cu", "Ct", "Pz"].map((d) => h("span", { class: "weekday" }, d)),
          monthGrid(year, month)
            .flat()
            .map((cell) => {
              const count = byDay.get(cell.day)?.length ?? 0;
              const classes = ["day"];
              if (!cell.inMonth) classes.push("other");
              if (cell.day === now) classes.push("today");
              if (cell.day === selected) classes.push("selected");
              return h(
                "button",
                {
                  class: classes.join(" "),
                  "aria-label": `${formatDay(cell.day)}${count ? `, ${count} post` : ""}`,
                  onclick: () => {
                    selected = cell.day;
                    draw();
                  },
                },
                String(cell.date),
                count ? h("span", { class: "dot" }, count > 1 ? String(count) : "") : null,
              );
            }),
        ),
        h("h2", { class: "day-title" }, formatDay(selected)),
        dayPosts.length
          ? dayPosts.map((p) => postCard(brandId, p))
          : empty("Bu gün için post yok."),
      );
    };
    const move = (delta) => {
      ({ year, month } = shiftMonth(year, month, delta));
      draw();
    };
    draw();
    return holder;
  });
}

async function postView(s, brandId, postId) {
  await brandView(s, brandId, "postlar", async () => {
    const { post } = await api(
      "GET",
      `/brands/${encodeURIComponent(brandId)}/posts/${encodeURIComponent(postId)}`,
    );
    const sections = [];
    for (const extend of extensions.postDetail) sections.push(await extend({ brandId, post }));
    return [
      link(brandPath(brandId, "postlar"), { class: "small back" }, "‹ Postlar"),
      h(
        "article",
        { class: "card post" },
        h(
          "div",
          { class: "row spread" },
          h("h1", { class: "post-title" }, post.title || "Başlıksız"),
          statusChip(post.status),
        ),
        postMeta(post),
        gallery(post.media, post.title),
        post.caption ? h("p", { class: "caption" }, post.caption) : null,
        post.permalink
          ? h(
              "a",
              { href: post.permalink, target: "_blank", rel: "noopener noreferrer" },
              "Yayındaki postu aç",
            )
          : null,
      ),
      ...sections,
    ];
  });
}

// --- planlar ------------------------------------------------------------------------------

async function plansView(s, brandId) {
  await brandView(s, brandId, "planlar", async () => {
    const { plans } = await api("GET", `/brands/${encodeURIComponent(brandId)}/plans`);
    if (plans.length === 0) return empty("Henüz onaylanmış bir plan yok.");
    return plans.map((plan, index) =>
      h(
        "details",
        { class: "card plan", open: index === 0 },
        h(
          "summary",
          {},
          h("strong", {}, plan.title || "Plan"),
          h(
            "span",
            { class: "muted small" },
            ` ${formatPeriod(plan.periodStart, plan.periodEnd)} · ${plan.items.length} içerik`,
          ),
        ),
        plan.items.length
          ? h(
              "ol",
              { class: "list plan-items" },
              plan.items.map((item) =>
                h(
                  "li",
                  {},
                  h(
                    "div",
                    { class: "row spread" },
                    h("strong", {}, item.title),
                    h(
                      "span",
                      { class: "muted small" },
                      item.date ? formatDay(item.date) : "Tarih yok",
                    ),
                  ),
                  h(
                    "p",
                    { class: "muted small" },
                    `${contentTypeLabel(item.contentType)} · ${platformsLabel(item.platforms)}`,
                  ),
                  item.summary ? h("p", { class: "small" }, item.summary) : null,
                  item.postId
                    ? link(postPath(brandId, item.postId), { class: "small" }, "Postu gör")
                    : null,
                ),
              ),
            )
          : empty("Bu planda içerik yok."),
      ),
    );
  });
}

// --- profil -------------------------------------------------------------------------------

async function profileView(s, brandId) {
  await brandView(s, brandId, "profil", async () => {
    const id = encodeURIComponent(brandId);
    const [{ brand }, { posts }] = await Promise.all([
      api("GET", `/brands/${id}`),
      api("GET", `/brands/${id}/posts`),
    ]);
    const counts = profileCounts(posts);
    const grid = profileGrid(posts);
    return [
      h(
        "section",
        { class: "profile-head" },
        brand.logoUrl
          ? h("img", { class: "avatar", src: brand.logoUrl, alt: `${brand.name} logosu` })
          : h(
              "div",
              { class: "avatar placeholder", "aria-hidden": "true" },
              brand.name.slice(0, 1),
            ),
        h(
          "div",
          {},
          h("h1", {}, brand.name),
          h(
            "div",
            { class: "row counts" },
            h("span", {}, h("strong", {}, String(counts.published)), " yayında"),
            h("span", {}, h("strong", {}, String(counts.planned)), " planlı"),
            h("span", {}, h("strong", {}, String(counts.waiting)), " onay bekliyor"),
          ),
        ),
      ),
      grid.length
        ? h(
            "div",
            { class: "grid" },
            grid.map((p, index) =>
              link(
                postPath(brandId, p.id),
                { class: "cell", "aria-label": `${p.title} (${postStatusLabel(p.status)})` },
                p.media[0]
                  ? h("img", {
                      src: p.media[0].url,
                      alt: "",
                      // The first screenful loads at once; the rest as the customer scrolls.
                      loading: index < 9 ? "eager" : "lazy",
                      decoding: "async",
                    })
                  : h("span", { class: "cell-empty" }, p.title),
                p.status === "scheduled" ? h("span", { class: "badge" }, "Planlı") : null,
                p.media.length > 1
                  ? h("span", { class: "multi", "aria-hidden": "true" }, "▣")
                  : null,
              ),
            ),
          )
        : empty("Yayınlanmış ya da planlanmış post yok."),
    ];
  });
}

// --- ana sayfa ve yönetim ----------------------------------------------------------------

async function homeView() {
  const s = await requireSession();
  if (!s) return;
  if (s.brands.length > 0 && s.user.role === "customer") {
    history.replaceState(null, "", brandPath(s.brands[0].id));
    return route();
  }
  if (s.user.role === "admin") {
    history.replaceState(null, "", "/app/yonetim");
    return route();
  }
  show(
    h(
      "div",
      { class: "page" },
      h("h1", {}, `Merhaba, ${s.user.name}`),
      h(
        "div",
        { class: "card" },
        h("p", {}, "Hesabınıza henüz bir marka bağlanmadı."),
        h(
          "p",
          { class: "muted" },
          "Bağlantı yapıldığında planlarınız ve postlarınız burada görünecek.",
        ),
      ),
      h(
        "p",
        { class: "center" },
        h("button", { class: "secondary small", onclick: () => logout(false) }, "Çıkış"),
      ),
    ),
  );
}

const USER_STATUS = { active: "Etkin", invited: "Davet bekliyor", disabled: "Devre dışı" };

async function adminView() {
  const s = await requireSession();
  if (!s) return;
  if (s.user.role !== "admin") return go("/app");
  const error = h("p", { class: "error", role: "alert" });
  const linkOut = h("div");
  const usersCard = h("div", { class: "card" }, h("h2", {}, "Kullanıcılar"), loading());
  const brandsCard = h("div", { class: "card" }, h("h2", {}, "Markalar ve müşteriler"), loading());

  const showLink = (who, invite) => {
    const expires = new Date(invite.expiresAt).toLocaleString("tr-TR");
    fill(
      linkOut,
      h(
        "div",
        { class: "card" },
        h("p", {}, `${who} için davet bağlantısı (${expires} tarihine kadar, tek kullanımlık):`),
        h("div", { class: "link-box" }, invite.url),
        h(
          "button",
          {
            class: "small",
            onclick: () => navigator.clipboard?.writeText(invite.url).catch(() => {}),
          },
          "Kopyala",
        ),
      ),
    );
  };

  const act = async (fn) => {
    error.textContent = "";
    try {
      await fn();
      await refresh();
    } catch (err) {
      error.textContent = message(err);
    }
  };

  async function refresh() {
    const [{ users }, { brands }] = await Promise.all([
      api("GET", "/admin/users"),
      api("GET", "/admin/brands"),
    ]);
    const customers = users.filter((u) => u.role === "customer" && u.status !== "disabled");
    fill(
      usersCard,
      h("h2", {}, "Kullanıcılar"),
      h(
        "ul",
        { class: "list" },
        users.map((u) =>
          h(
            "li",
            {},
            h(
              "div",
              { class: "row spread" },
              h(
                "div",
                {},
                h("strong", {}, u.name),
                " ",
                h("span", { class: "tag" }, u.role === "admin" ? "admin" : "müşteri"),
                h("div", { class: "muted small" }, u.email),
              ),
              h("span", { class: "tag" }, USER_STATUS[u.status] ?? u.status),
            ),
            u.id === s.user.id
              ? null
              : h(
                  "div",
                  { class: "row actions" },
                  u.status !== "disabled"
                    ? h(
                        "button",
                        {
                          class: "secondary small",
                          onclick: () =>
                            act(async () => {
                              const { invite } = await api("POST", `/admin/users/${u.id}/invite`);
                              showLink(u.name, invite);
                            }),
                        },
                        u.status === "invited"
                          ? "Yeni davet bağlantısı"
                          : "Şifre yenileme bağlantısı",
                      )
                    : null,
                  h(
                    "button",
                    {
                      class: "secondary small",
                      onclick: () =>
                        act(() =>
                          api(
                            "POST",
                            `/admin/users/${u.id}/${u.status === "disabled" ? "enable" : "disable"}`,
                          ),
                        ),
                    },
                    u.status === "disabled" ? "Etkinleştir" : "Devre dışı bırak",
                  ),
                ),
          ),
        ),
      ),
    );
    fill(
      brandsCard,
      h("h2", {}, "Markalar ve müşteriler"),
      brands.length === 0
        ? h(
            "p",
            { class: "muted" },
            "Mac henüz bir marka göndermedi. Bulut yayıncı ayarlıysa markalar birkaç dakika içinde gelir.",
          )
        : h(
            "ul",
            { class: "list" },
            brands.map((b) => {
              const linked = new Set(b.customers.map((c) => c.id));
              const candidates = customers.filter((c) => !linked.has(c.id));
              const select = h(
                "select",
                { "aria-label": `${b.name} için müşteri` },
                h("option", { value: "" }, "Müşteri seçin"),
                candidates.map((c) => h("option", { value: c.id }, `${c.name} (${c.email})`)),
              );
              return h(
                "li",
                {},
                h(
                  "div",
                  { class: "row spread" },
                  link(brandPath(b.id), {}, h("strong", {}, b.name)),
                  h(
                    "span",
                    { class: "muted small" },
                    b.customers.length ? `${b.customers.length} müşteri` : "Bağlı müşteri yok",
                  ),
                ),
                b.customers.length
                  ? h(
                      "ul",
                      { class: "list nested" },
                      b.customers.map((c) =>
                        h(
                          "li",
                          { class: "row spread" },
                          h("span", {}, c.name, h("span", { class: "muted small" }, ` ${c.email}`)),
                          h(
                            "button",
                            {
                              class: "secondary small",
                              onclick: () => {
                                const last = b.customers.length === 1;
                                const note = last
                                  ? " Bu markanın son müşterisi: buluttaki planları ve postları silinir (Mac'teki veriler kalır)."
                                  : "";
                                if (!confirm(`${c.name} bu markayı artık görmesin mi?${note}`))
                                  return;
                                act(() =>
                                  api(
                                    "DELETE",
                                    `/admin/users/${c.id}/brands/${encodeURIComponent(b.id)}`,
                                  ),
                                );
                              },
                            },
                            "Kaldır",
                          ),
                        ),
                      ),
                    )
                  : null,
                candidates.length
                  ? h(
                      "div",
                      { class: "row actions" },
                      select,
                      h(
                        "button",
                        {
                          class: "small",
                          onclick: () => {
                            if (!select.value) return;
                            act(() =>
                              api(
                                "PUT",
                                `/admin/users/${select.value}/brands/${encodeURIComponent(b.id)}`,
                              ),
                            );
                          },
                        },
                        "Bağla",
                      ),
                    )
                  : null,
              );
            }),
          ),
    );
  }

  const name = h("input", { required: true, maxlength: 120 });
  const email = h("input", { type: "email", required: true });
  const role = h(
    "select",
    {},
    h("option", { value: "customer" }, "Müşteri"),
    h("option", { value: "admin" }, "Admin"),
  );
  const create = h(
    "form",
    {
      class: "card",
      onsubmit: (event) => {
        event.preventDefault();
        act(async () => {
          const res = await api("POST", "/admin/users", {
            name: name.value,
            email: email.value,
            role: role.value,
          });
          showLink(res.user.name, res.invite);
          name.value = "";
          email.value = "";
        });
      },
    },
    h("h2", {}, "Kullanıcı ekle"),
    h("label", {}, "Ad", name),
    h("label", {}, "E-posta", email),
    h("label", {}, "Rol", role),
    h("button", { type: "submit", class: "block" }, "Ekle ve davet bağlantısı üret"),
  );

  const adminExtras = [];
  for (const extend of extensions.admin) adminExtras.push(await extend());

  show(
    h(
      "div",
      { class: "page" },
      h(
        "div",
        { class: "row spread" },
        h("div", {}, h("h1", {}, "Yönetim"), h("p", { class: "muted small" }, s.user.email)),
        h("button", { class: "secondary small", onclick: () => logout(false) }, "Çıkış"),
      ),
      error,
      linkOut,
      ...adminExtras,
      brandsCard,
      usersCard,
      create,
      h(
        "p",
        { class: "center" },
        h(
          "button",
          { class: "secondary small", onclick: () => logout(true) },
          "Tüm cihazlarda çıkış yap",
        ),
      ),
    ),
  );
  await refresh().catch((err) => {
    error.textContent = message(err);
  });
}

// --- yönlendirme ---------------------------------------------------------------------------

export async function route() {
  const r = parseRoute(location.pathname);
  if (!r) return go("/app");
  if (r.name === "invite") return inviteView();
  if (r.name === "home") return homeView();
  if (r.name === "admin") return adminView();

  const s = await requireSession();
  if (!s) return;
  // Admin her markayı görür; müşteri yalnızca kendininkileri (sunucu da 404 ile korur).
  if (!s.brands.some((b) => b.id === r.brandId)) {
    show(
      h(
        "div",
        { class: "page" },
        h(
          "div",
          { class: "card center" },
          h("p", {}, "Bu sayfa bulunamadı."),
          link("/app", {}, "Ana sayfa"),
        ),
      ),
    );
    return;
  }
  if (r.name === "post") return postView(s, r.brandId, r.postId);
  if (r.name === "planlar") return plansView(s, r.brandId);
  if (r.name === "takvim") return calendarView(s, r.brandId);
  if (r.name === "profil") return profileView(s, r.brandId);
  const extra = extensions.tabs.find((t) => t.id === r.name);
  if (extra) return extra.view(s, r.brandId, (load) => brandView(s, r.brandId, r.name, load));
  return postsView(s, r.brandId);
}

window.addEventListener("popstate", route);

export async function start() {
  try {
    config = await api("GET", "/config");
  } catch {
    // Yapılandırma alınamazsa giriş yine denenebilir; sunucu Turnstile'ı kendisi denetler.
  }
  await route();
}
