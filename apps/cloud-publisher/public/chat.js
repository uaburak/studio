// Faz 5: müşteri sohbeti (yalnızca bilgi) ve yönetimde sohbet ayarı / konuşmalar.
// Model yanıtları da dahil her metin textContent ile yazılır.

import { api, extensions, fill, h, message } from "./app.js";
import { formatDateTime } from "./lib/model.js";

function contactCard(contact) {
  return h(
    "div",
    { class: "contact-card", role: "note" },
    h("p", {}, h("strong", {}, `Lütfen ${contact.name} ile iletişime geçin`)),
    h("p", { class: "muted small" }, contact.phone),
    h(
      "div",
      { class: "row" },
      h("a", { class: "button", href: contact.call }, "Ara"),
      h(
        "a",
        {
          class: "button secondary",
          href: contact.whatsapp,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        "WhatsApp",
      ),
    ),
  );
}

function bubble(m, contact) {
  return h(
    "div",
    { class: `bubble ${m.role === "user" ? "mine" : "theirs"}` },
    h("p", { class: "caption" }, m.text),
    h("span", { class: "muted small" }, formatDateTime(m.createdAt)),
    m.role === "assistant" && m.escalate && contact ? contactCard(contact) : null,
  );
}

async function chatView(_session, brandId, brandView) {
  await brandView(async () => {
    const id = encodeURIComponent(brandId);
    const data = await api("GET", `/brands/${id}/chat`);
    const list = h("div", { class: "chat-list", "aria-live": "polite" });
    const draw = (messages) => {
      fill(
        list,
        messages.length === 0
          ? h(
              "p",
              { class: "muted center pad" },
              "Planlarınız ve paylaşımlarınız hakkında soru sorabilirsiniz. Örneğin: “Bu hafta neler paylaşılacak?”",
            )
          : messages.map((m) => bubble(m, data.contact)),
      );
      // Scroll only this page vertically (scrollIntoView may also move an embedding frame).
      requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
    };
    const messages = [...data.messages];
    draw(messages);

    const text = h("textarea", {
      rows: 2,
      maxlength: 1000,
      placeholder: "Sorunuzu yazın",
      "aria-label": "Sorunuz",
      required: true,
    });
    const send = h("button", { type: "submit" }, "Gönder");
    const error = h("p", { class: "error", role: "alert" });
    const form = h(
      "form",
      {
        class: "chat-composer",
        onsubmit: async (event) => {
          event.preventDefault();
          const question = text.value.trim();
          if (!question) return;
          error.textContent = "";
          send.disabled = true;
          messages.push({
            id: "pending",
            role: "user",
            text: question,
            escalate: false,
            createdAt: new Date().toISOString(),
          });
          draw(messages);
          const typing = h("p", { class: "muted small" }, "Yanıt hazırlanıyor…");
          list.append(typing);
          text.value = "";
          try {
            const res = await api("POST", `/brands/${id}/chat`, { text: question });
            messages.push(res.message);
          } catch (err) {
            error.textContent = message(err);
            text.value = question;
            messages.pop();
          } finally {
            send.disabled = false;
            draw(messages);
          }
        },
      },
      text,
      h("div", { class: "row spread" }, h("span", { class: "muted small" }, data.notice), send),
      error,
    );
    return [
      h(
        "p",
        { class: "muted small chat-note" },
        "Bu sohbet yalnızca bilgi verir; içerik hazırlamaz. Değişiklik için postun altındaki “Revize iste”yi kullanın.",
      ),
      list,
      form,
    ];
  });
}

async function chatAdminCard() {
  const card = h("div", { class: "card" }, h("h2", {}, "Müşteri sohbeti"));
  const status = h("p", { class: "muted small" });
  const model = h("input", { placeholder: "ör. gemini-…-flash", "aria-label": "Model" });
  const key = h("input", {
    type: "password",
    autocomplete: "off",
    placeholder: "Yeni anahtar (boş bırakılırsa değişmez)",
    "aria-label": "Gemini API anahtarı",
  });
  const error = h("p", { class: "error", role: "alert" });
  const chats = h("div");

  const refresh = async () => {
    try {
      const c = await api("GET", "/admin/chat-config");
      status.textContent = c.hasKey
        ? `Anahtar kayıtlı · model: ${c.model ?? "seçilmedi"}${c.updatedAt ? ` · ${formatDateTime(c.updatedAt)}` : ""}`
        : "Anahtar yok: sohbet yalnızca iletişim kartını gösterir. Mac'te Ayarlar → Yapay zekâ'daki anahtar birkaç dakika içinde buraya gelir.";
      model.value = c.model ?? "";
      const { chats: list } = await api("GET", "/admin/chats");
      fill(
        chats,
        list.length === 0
          ? h("p", { class: "muted" }, "Henüz konuşma yok.")
          : h(
              "ul",
              { class: "list" },
              list.map((ch) => {
                const body = h("div");
                return h(
                  "li",
                  {},
                  h(
                    "details",
                    {
                      ontoggle: async (event) => {
                        if (!event.target.open || body.childElementCount) return;
                        try {
                          const { messages } = await api("GET", `/admin/chats/${ch.id}`);
                          fill(
                            body,
                            messages.map((m) =>
                              h(
                                "div",
                                { class: `bubble ${m.role === "user" ? "mine" : "theirs"}` },
                                h("p", { class: "caption" }, m.text),
                                h(
                                  "span",
                                  { class: "muted small" },
                                  formatDateTime(m.createdAt),
                                  m.blocked ? ` · modele gitmedi (${m.blocked})` : "",
                                  m.escalate ? " · iletişim kartı" : "",
                                ),
                              ),
                            ),
                          );
                        } catch (err) {
                          fill(body, h("p", { class: "error" }, message(err)));
                        }
                      },
                    },
                    h(
                      "summary",
                      {},
                      h("strong", {}, `${ch.brand.name} · ${ch.customer.name}`),
                      h(
                        "span",
                        { class: "muted small" },
                        ` ${ch.questions} soru · ${ch.escalations} yönlendirme · ${formatDateTime(ch.updatedAt)}`,
                      ),
                    ),
                    body,
                  ),
                );
              }),
            ),
      );
    } catch (err) {
      error.textContent = message(err);
    }
  };

  const form = h(
    "form",
    {
      class: "composer",
      onsubmit: async (event) => {
        event.preventDefault();
        error.textContent = "";
        const body = {};
        if (model.value.trim()) body.model = model.value.trim();
        if (key.value.trim()) body.geminiApiKey = key.value.trim();
        try {
          await api("PUT", "/admin/chat-config", body);
          key.value = "";
          await refresh();
        } catch (err) {
          error.textContent = message(err);
        }
      },
    },
    h("label", {}, "Model", model),
    h("label", {}, "Gemini API anahtarı", key),
    h("button", { type: "submit", class: "small" }, "Kaydet"),
  );
  card.append(status, form, error, h("h2", { class: "spaced" }, "Konuşmalar"), chats);
  await refresh();
  return card;
}

extensions.tabs.push({ id: "sohbet", label: "Sohbet", view: chatView });
extensions.admin.push(chatAdminCard);
