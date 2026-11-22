// Müşteri paneli — Faz 1 iskeleti: giriş, davet kabulü, boş ana sayfa, admin kullanıcı yönetimi.
// Bağımlılık yok. Kullanıcı verisi DOM'a yalnızca textContent ile girer (innerHTML yok).

const root = document.getElementById("root");
let config = { turnstileSiteKey: null };

// --- küçük yardımcılar -------------------------------------------------------------------

function h(tag, attrs = {}, ...children) {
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

function show(...nodes) {
  root.replaceChildren(...nodes);
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function api(method, path, body) {
  const res = await fetch(`/portal/api${path}`, {
    method,
    credentials: "same-origin",
    headers: {
      "x-portal-request": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = data.error ?? {};
    throw new ApiError(res.status, error.code ?? "error", error.message ?? "Bir sorun oluştu.");
  }
  return data;
}

function go(path) {
  history.pushState(null, "", path);
  route();
}

const message = (err) => (err instanceof ApiError ? err.message : "Bağlantı kurulamadı.");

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

/** Renders the widget into `slot`; returns a getter for the current token. */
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

// --- görünümler --------------------------------------------------------------------------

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

  const form = h(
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
  );

  show(
    h("h1", {}, "Müşteri Paneli"),
    h("p", { class: "muted" }, "Planlarınızı ve paylaşımlarınızı buradan takip edebilirsiniz."),
    form,
    h(
      "p",
      { class: "muted center" },
      "Hesabınız yoksa ya da şifrenizi unuttuysanız Burak ile iletişime geçin.",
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
      h("h1", {}, "Davet"),
      h(
        "div",
        { class: "card" },
        h("p", {}, message(err)),
        h("p", { class: "muted" }, "Yeni bir bağlantı için Burak ile iletişime geçin."),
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
  );
}

async function homeView() {
  let me;
  try {
    me = await api("GET", "/me");
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return go("/");
    return show(h("p", { class: "error center" }, message(err)));
  }

  const logout = async (all) => {
    await api("POST", all ? "/auth/logout-all" : "/auth/logout").catch(() => {});
    go("/");
  };

  const nodes = [
    h(
      "div",
      { class: "row spread" },
      h(
        "div",
        {},
        h("h1", {}, `Merhaba, ${me.user.name}`),
        h("p", { class: "muted" }, me.user.email),
      ),
      h("button", { class: "secondary small", onclick: () => logout(false) }, "Çıkış"),
    ),
  ];

  if (me.user.role === "customer") {
    nodes.push(
      h(
        "div",
        { class: "card" },
        h("h2", {}, "Markalarınız"),
        me.brands.length
          ? h(
              "ul",
              { class: "list" },
              me.brands.map((b) => h("li", {}, b.name)),
            )
          : h("p", { class: "muted" }, "Hesabınıza henüz bir marka bağlanmadı."),
        h("p", { class: "muted" }, "Planlarınız ve postlarınız yakında burada görünecek."),
      ),
    );
  } else {
    nodes.push(await adminSection(me.user));
  }

  nodes.push(
    h(
      "p",
      { class: "center" },
      h(
        "button",
        { class: "secondary small", onclick: () => logout(true) },
        "Tüm cihazlarda çıkış yap",
      ),
    ),
  );
  show(...nodes);
}

const STATUS = { active: "Etkin", invited: "Davet bekliyor", disabled: "Devre dışı" };

async function adminSection(self) {
  const card = h("div", { class: "card" }, h("h2", {}, "Kullanıcılar"));
  const list = h("ul", { class: "list" });
  const linkOut = h("div");
  const error = h("p", { class: "error", role: "alert" });

  const showLink = (who, invite) => {
    const expires = new Date(invite.expiresAt).toLocaleString("tr-TR");
    linkOut.replaceChildren(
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
    const { users } = await api("GET", "/admin/users");
    list.replaceChildren(
      ...users.map((u) =>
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
              h("div", { class: "muted" }, u.email),
            ),
            h("span", { class: "tag" }, STATUS[u.status] ?? u.status),
          ),
          u.id === self.id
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

  await refresh().catch((err) => {
    error.textContent = message(err);
  });
  card.append(list, error, linkOut);
  return h("div", {}, card, create);
}

// --- yönlendirme ---------------------------------------------------------------------------

async function route() {
  const path = location.pathname;
  if (path === "/app/davet") return inviteView();
  if (path.startsWith("/app")) return homeView();
  // "/" ve bilinmeyenler: oturum varsa ana sayfa, yoksa giriş.
  try {
    await api("GET", "/me");
    history.replaceState(null, "", "/app");
    return homeView();
  } catch {
    return loginView();
  }
}

window.addEventListener("popstate", route);

try {
  config = await api("GET", "/config");
} catch {
  // Yapılandırma alınamazsa giriş yine denenebilir; sunucu Turnstile'ı kendisi denetler.
}
route();
