// Faz 4: post altında yorumlar ve "Revize iste"; yönetimde gelen kutusu.
// Metinler yalnızca textContent ile yazılır.

import { api, extensions, fill, go, h, message } from "./app.js";
import { formatDateTime, postPath } from "./lib/model.js";

const STATUS = { open: "Yeni", seen: "Görüldü", resolved: "Çözüldü" };

function commentItem(brandId, postId, c, refresh, { reply }) {
  const meta = h(
    "p",
    { class: "muted small" },
    c.author.team ? `${c.author.name} · Ekip` : c.author.name,
    " · ",
    formatDateTime(c.createdAt),
  );
  const tags = [];
  if (c.kind === "revision") tags.push(h("span", { class: "status status-in_review" }, "Revize"));
  if (reply === false && c.status !== "open")
    tags.push(h("span", { class: "tag" }, STATUS[c.status] ?? c.status));
  return h(
    "div",
    { class: "comment" },
    h("div", { class: "row spread" }, meta, h("div", { class: "row" }, ...tags)),
    c.deleted
      ? h("p", { class: "muted small" }, "Bu yorum silindi.")
      : h("p", { class: "caption" }, c.body),
    c.canDelete
      ? h(
          "button",
          {
            class: "secondary small",
            onclick: async (event) => {
              if (!confirm("Bu yorum silinsin mi?")) return;
              event.target.disabled = true;
              try {
                await api(
                  "DELETE",
                  `/brands/${encodeURIComponent(brandId)}/posts/${encodeURIComponent(postId)}/comments/${c.id}`,
                );
                await refresh();
              } catch (err) {
                alert(message(err));
                event.target.disabled = false;
              }
            },
          },
          "Sil",
        )
      : null,
  );
}

function composer(brandId, postId, refresh, { parentId = null, placeholder, allowRevision }) {
  const text = h("textarea", {
    rows: parentId ? 2 : 3,
    maxlength: 2000,
    placeholder,
    "aria-label": placeholder,
    required: true,
  });
  const revision = allowRevision
    ? h("input", { type: "checkbox", "aria-label": "Revize iste" })
    : null;
  const error = h("p", { class: "error", role: "alert" });
  const send = h("button", { type: "submit", class: "small" }, parentId ? "Yanıtla" : "Gönder");
  return h(
    "form",
    {
      class: parentId ? "composer reply" : "composer",
      onsubmit: async (event) => {
        event.preventDefault();
        error.textContent = "";
        send.disabled = true;
        try {
          await api(
            "POST",
            `/brands/${encodeURIComponent(brandId)}/posts/${encodeURIComponent(postId)}/comments`,
            {
              body: text.value,
              kind: revision?.checked ? "revision" : "comment",
              parentId,
            },
          );
          text.value = "";
          if (revision) revision.checked = false;
          await refresh();
        } catch (err) {
          error.textContent = message(err);
        } finally {
          send.disabled = false;
        }
      },
    },
    text,
    h(
      "div",
      { class: "row spread" },
      revision ? h("label", { class: "check" }, revision, " Revize iste") : h("span"),
      send,
    ),
    error,
  );
}

async function commentsSection({ brandId, post }) {
  const box = h("section", { class: "card comments", "aria-label": "Yorumlar" });
  const refresh = async () => {
    let data;
    try {
      data = await api(
        "GET",
        `/brands/${encodeURIComponent(brandId)}/posts/${encodeURIComponent(post.id)}/comments`,
      );
    } catch (err) {
      fill(box, h("h2", {}, "Yorumlar"), h("p", { class: "error" }, message(err)));
      return;
    }
    fill(
      box,
      h("h2", {}, "Yorumlar"),
      h(
        "p",
        { class: "muted small" },
        'Bir değişiklik isterseniz "Revize iste"yi işaretleyin. Yorumlarınız ekibe iletilir; kendi yorumunuzu 10 dakika içinde silebilirsiniz.',
      ),
      data.comments.length === 0 ? h("p", { class: "muted" }, "Henüz yorum yok.") : null,
      ...data.comments.map((c) =>
        h(
          "div",
          { class: "thread" },
          commentItem(brandId, post.id, c, refresh, { reply: false }),
          c.replies.length
            ? h(
                "div",
                { class: "replies" },
                c.replies.map((r) => commentItem(brandId, post.id, r, refresh, { reply: true })),
              )
            : null,
          c.deleted
            ? null
            : h(
                "details",
                { class: "reply-toggle" },
                h("summary", { class: "small" }, "Yanıtla"),
                composer(brandId, post.id, refresh, {
                  parentId: c.id,
                  placeholder: "Yanıtınız",
                  allowRevision: false,
                }),
              ),
        ),
      ),
      composer(brandId, post.id, refresh, {
        placeholder: "Yorum yazın",
        allowRevision: true,
      }),
    );
  };
  await refresh();
  return box;
}

async function inboxCard() {
  const card = h("div", { class: "card" }, h("h2", {}, "Müşteri yorumları"));
  const list = h("div");
  let filter = "open";
  const tabs = h("div", { class: "row actions" });
  const draw = async () => {
    fill(
      tabs,
      ...["open", "seen", "resolved"].map((s) =>
        h(
          "button",
          {
            class: s === filter ? "small" : "secondary small",
            onclick: () => {
              filter = s;
              draw();
            },
          },
          STATUS[s],
        ),
      ),
    );
    fill(list, h("p", { class: "muted" }, "Yükleniyor…"));
    try {
      const { comments } = await api("GET", `/admin/comments?status=${filter}`);
      fill(
        list,
        comments.length === 0
          ? h("p", { class: "muted" }, "Bu listede yorum yok.")
          : h(
              "ul",
              { class: "list" },
              comments.map((c) =>
                h(
                  "li",
                  {},
                  h(
                    "div",
                    { class: "row spread" },
                    h("strong", {}, `${c.brand.name} · ${c.post.title ?? "Post"}`),
                    c.kind === "revision"
                      ? h("span", { class: "status status-in_review" }, "Revize")
                      : null,
                  ),
                  h(
                    "p",
                    { class: "muted small" },
                    `${c.author.name} · ${formatDateTime(c.createdAt)} · ${c.replyCount} yanıt`,
                  ),
                  h("p", { class: "caption clamp" }, c.body),
                  h(
                    "div",
                    { class: "row actions" },
                    h(
                      "button",
                      { class: "small", onclick: () => go(postPath(c.brand.id, c.post.id)) },
                      "Postu aç ve yanıtla",
                    ),
                    ...["seen", "resolved"]
                      .filter((s) => s !== c.status)
                      .map((s) =>
                        h(
                          "button",
                          {
                            class: "secondary small",
                            onclick: async () => {
                              try {
                                await api("POST", `/admin/comments/${c.id}/status`, { status: s });
                                await draw();
                              } catch (err) {
                                alert(message(err));
                              }
                            },
                          },
                          s === "seen" ? "Görüldü" : "Çözüldü",
                        ),
                      ),
                  ),
                ),
              ),
            ),
      );
    } catch (err) {
      fill(list, h("p", { class: "error" }, message(err)));
    }
  };
  card.append(tabs, list);
  await draw();
  return card;
}

extensions.postDetail.push(commentsSection);
extensions.admin.push(inboxCard);
