// The demo's conversation, step by step, written for a cast (cast.ts). It follows a real chat of
// today: every turn tells its work in the task list, what it makes shows as frames that turn into
// pictures and covers, a plan becomes its board, pictures arrive in their own messages and get
// their names, and names are tags in both directions.
import {
  type ApprovalRequest,
  type ContentType,
  type JobType,
  type MessagePart,
  type Plan,
  type PlanItem,
  type QuestionPart,
  slugify,
} from "@studio/contract";
import type { CastPicture, CastPost, DemoCast } from "./cast.ts";
import type { DemoImage, DemoPost, DemoScript, DemoStep } from "./script.ts";

const CREATED = "2026-12-10T09:00:00.000Z";
const CONVERSATION = "demo-conversation";

const ratioOf = (p: { width: number; height: number }): string => {
  const r = p.width / p.height;
  if (Math.abs(r - 9 / 16) < 0.04) return "9:16";
  if (Math.abs(r - 1) < 0.04) return "1:1";
  if (Math.abs(r - 16 / 9) < 0.06) return "16:9";
  return "4:5";
};

const TYPE_NAME: Record<ContentType, string> = {
  post: "Post",
  carousel: "Carousel",
  story: "Story",
  reel: "Reels",
};

export function buildScript(cast: DemoCast): DemoScript {
  const brandId = cast.brandId;
  const steps: DemoStep[] = [];
  const add = (...s: DemoStep[]) => {
    steps.push(...s);
  };
  let counter = 0;
  const key = (name: string) => `${name}-${++counter}`;

  // --- the cast as the script's records ----------------------------------------------------------
  const images = new Map<string, DemoImage>();
  const image = (p: CastPicture, title: string): string => {
    if (!images.has(p.assetId))
      images.set(p.assetId, {
        id: p.assetId,
        title: p.tile?.title ?? title,
        from: p.tile?.from ?? "#444444",
        to: p.tile?.to ?? "#222222",
        width: p.width,
        height: p.height,
        filename: `${slugify(p.tile?.title ?? title) || "gorsel"}.png`,
        real: p.tile === null,
      });
    return p.assetId;
  };
  const slugs = new Set<string>([cast.product.slug]);
  const post = (id: string, from: CastPost, ready: boolean, type?: ContentType): DemoPost => {
    const base = slugify(from.title) || "post";
    let slug = base;
    for (let n = 2; slugs.has(slug); n++) slug = `${base}-${n}`;
    slugs.add(slug);
    const first = from.slides[0] as CastPicture;
    return {
      id,
      slug,
      title: from.title,
      type: type ?? from.type,
      status: "draft",
      slides: from.slides.map((s) => image(s, from.title)),
      width: first.width,
      height: first.height,
      ready,
    };
  };
  const pictures = cast.pictures.map((p, i) => ({ ...p, id: image(p, `Görsel ${i + 1}`) }));
  const pic = (i: number) => pictures[i % pictures.length] as (typeof pictures)[number];
  const [c0, c1, c2, c3, c4] = cast.posts as [CastPost, CastPost, CastPost, CastPost, CastPost];
  const made = post("demo-post-1", c0, false);
  const old = post("demo-post-old", c4, true);
  const stories = cast.stories
    .slice(0, 3)
    .map((s, i) => post(`demo-story-${i + 1}`, s, false, "story"));
  const planned = [c1, c2, c3].map((p, i) => post(`demo-plan-post-${i + 1}`, p, false));
  const posts = [made, old, ...stories, ...planned];
  const product = cast.product;
  if (product.imageAssetId && !product.imageAssetId.startsWith("demo-")) {
    images.set(product.imageAssetId, {
      id: product.imageAssetId,
      title: product.label,
      from: "#444444",
      to: "#222222",
      width: 1000,
      height: 1000,
      filename: `${product.slug}.png`,
      real: true,
    });
  }

  // --- picture cards -----------------------------------------------------------------------------
  const clean = {
    passed: true,
    summary: "Temiz: ürün referans fotoğraflarıyla birebir.",
    items: [
      { aspect: "Etiket", ok: true, note: "" },
      { aspect: "Logo", ok: true, note: "" },
      { aspect: "Yerleşim", ok: true, note: "" },
    ],
  };
  const approval = (
    id: string,
    assetIds: string[],
    over: Partial<ApprovalRequest> = {},
  ): ApprovalRequest => ({
    id,
    brandId,
    contentId: null,
    productId: null,
    conversationId: CONVERSATION,
    messageId: null,
    kind: "product_image",
    assetIds,
    checkReport: clean,
    status: "pending",
    slotId: null,
    replacesAssetId: null,
    approvedAssetId: null,
    sourceJobId: null,
    regenerateJobId: null,
    canRegenerate: true,
    decisionNote: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    decidedAt: null,
    ...over,
  });
  const ownCards = [0, 1, 2].map((i) =>
    approval(`demo-approval-own-${i + 1}`, [pic(i).id], { checkReport: pic(i).check ?? clean }),
  );
  /** A post's own picture card (its real candidates), else pictures of the cast. */
  const cardPictures = (from: CastPost, spare: number[], count = 1): string[] => {
    const own = (from.card?.pictures ?? []).map((p) => image(p, from.title));
    const extra = spare.map((i) => pic(i).id).filter((id) => !own.includes(id));
    return [...own, ...extra].slice(0, Math.max(count, Math.min(own.length, count)));
  };
  const postCard = approval("demo-approval-post-1", cardPictures(c0, [3]), {
    contentId: made.id,
    productId: product.id,
    slotId: "hero",
    checkReport: c0.card?.check ?? clean,
  });
  const planCard = approval("demo-approval-plan-1", cardPictures(c1, [4]), {
    contentId: planned[0]?.id ?? null,
    productId: product.id,
    slotId: "hero",
    checkReport: c1.card?.check ?? clean,
  });
  const variantCard = approval("demo-approval-variant", cardPictures(c2, [5, 0], 2), {
    contentId: planned[1]?.id ?? null,
    kind: "variant",
    slotId: "hero",
    checkReport: {
      passed: false,
      summary: "Şu kısımlar hatalı geldi",
      items: [
        { aspect: "Logo", ok: true, note: "" },
        { aspect: "Arka plan", ok: false, note: "1. seçenekte yazı okunmuyor" },
      ],
    },
  });
  // The product's new photo: a picture of the product (the lead post's own), when there is one.
  const upgradeCard = approval("demo-approval-upgrade", cardPictures(c0, [1]), {
    kind: "product_photo_upgrade",
    productId: product.id,
    replacesAssetId: product.imageAssetId,
  });
  const approvals = [...ownCards, postCard, planCard, variantCard, upgradeCard];

  // --- the plan ----------------------------------------------------------------------------------
  const item = (n: number, over: Partial<PlanItem>): PlanItem => ({
    id: `demo-item-${n}`,
    planId: "demo-plan-1",
    position: n - 1,
    date: `2026-12-${String(8 + (n - 1) * 7).padStart(2, "0")}`,
    platforms: ["instagram"],
    contentType: "post",
    title: "",
    brief: "",
    pillar: "Ürün",
    hook: null,
    imageSlot: "ai_generate",
    imageBrief: null,
    productIds: [],
    imageView: null,
    generate: true,
    status: "planned",
    similar: [],
    contentId: null,
    generation: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...over,
  });
  const plan: Plan = {
    id: "demo-plan-1",
    brandId,
    conversationId: CONVERSATION,
    runId: null,
    title: "Aralık içerik planı",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    status: "proposed",
    summary: "Haftada bir paylaşım: üç ürün postu ve elle hazırlanacak bir yılbaşı hikâyesi.",
    revision: 1,
    decidedAt: null,
    rejectionReason: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    items: [
      item(1, {
        title: planned[0]?.title ?? "",
        contentType: planned[0]?.type ?? "post",
        brief: "Ürün ön planda, sade sahne",
        productIds: [product.id],
        imageBrief: "Ürün doğal ışıkta, ön planda",
      }),
      item(2, {
        title: planned[1]?.title ?? "",
        contentType: planned[1]?.type ?? "post",
        platforms: ["instagram", "facebook"],
        brief: "Kullanım alanı anlatımı",
        similar: [
          {
            kind: "post",
            contentId: old.id,
            planItemId: null,
            title: old.title,
            date: "2026-10-12",
            field: "title",
            score: 0.72,
          },
        ],
      } as Partial<PlanItem>),
      item(3, {
        title: planned[2]?.title ?? "",
        contentType: planned[2]?.type ?? "post",
        platforms: ["linkedin"],
        brief: "Kurumsal duyuru",
        pillar: "Kurumsal",
        imageSlot: "none",
      }),
      item(4, {
        title: "Yılbaşı hikâyesi (elle hazırlanacak)",
        contentType: "story",
        brief: "Çekim sonrası elle hazırlanacak",
        pillar: "Özel gün",
        imageSlot: "none",
        generate: false,
        date: "2026-12-31",
      }),
    ],
  };
  const planPosts: Record<string, string> = {};
  planned.forEach((p, i) => {
    planPosts[`demo-item-${i + 1}`] = p.id;
  });

  // --- building blocks ---------------------------------------------------------------------------
  const part = (name: string, value: MessagePart) => {
    const k = key(name);
    add({ do: "part", key: k, part: value });
    return k;
  };
  const say = (text: string, chunks = 5) => add({ do: "stream", key: key("text"), text, chunks });
  const thinking = (seconds: number) => {
    const base = { type: "progress", stepId: "thinking", detail: null, current: null, total: null };
    const k = part("think", { ...base, label: "Düşünüyor…", state: "running" } as MessagePart);
    add({
      do: "set",
      key: k,
      part: { ...base, label: "Düşündü", state: "done", detail: `${seconds} sn` } as MessagePart,
    });
  };
  /** A tool's row: at work, then done (two steps); `quick`: done at once. */
  const tool = (
    name: string,
    working: string,
    done: string,
    summary: string | null = null,
    quick = false,
  ) => {
    const id = key("tool");
    const row = { type: "tool_step", id, name } as const;
    if (quick) {
      part(id, { ...row, label: done, state: "done", summary } as MessagePart);
      return;
    }
    const k = part(id, { ...row, label: working, state: "running", summary: null } as MessagePart);
    add({
      do: "set",
      key: k,
      part: { ...row, label: done, state: "done", summary } as MessagePart,
    });
  };
  const begin = (seconds = 4) => {
    add({ do: "run", status: "running" }, { do: "reply", status: "streaming" });
    thinking(seconds);
  };
  const end = () => add({ do: "reply", status: "complete" }, { do: "run", status: "completed" });
  const consentCard = (id: string, toolName: string, title: string, detail: string) =>
    part("consent", {
      type: "consent",
      consentId: id,
      tool: toolName,
      title,
      detail,
      state: "pending",
      decidedAt: null,
    } as MessagePart);
  const question = (q: Partial<QuestionPart> & Pick<QuestionPart, "questionId" | "prompt">) =>
    part("question", {
      type: "question",
      mode: "single",
      options: [],
      allowText: false,
      answer: null,
      ...q,
    } as MessagePart);
  const option = (
    id: string,
    label: string,
    description: string | null = null,
    recommended = false,
    preview: string | null = null,
  ) => ({ id, label, description, recommended, preview });
  type JobStep = Extract<DemoStep, { do: "job" }>;
  const J = (
    id: string,
    type: JobType,
    status: JobStep["status"],
    over: Partial<JobStep> = {},
  ): JobStep => ({ do: "job", id, type, status, ...over });
  /** Steps that happen in the same moment (a job ends, the next one starts). */
  const batch = (...list: DemoStep[]) => add({ do: "batch", steps: list });
  const ARRIVED =
    "Görsel geldi; kontrol: temiz, ürün referans fotoğraflarıyla birebir. Görsel tasarıma yerleştirildi.";
  /**
   * A post from its design to its checks: Tasarım, then (with a picture card) Görsel and
   * Yerleştirme, then Kontroller. Each stage starts in the moment the one before it ends.
   */
  const makePost = (
    p: DemoPost,
    card: ApprovalRequest | null,
    opts: { design?: string; slow?: boolean; text?: string; started?: boolean } = {},
  ) => {
    const base = { contentId: p.id };
    const design = opts.design ?? `${p.id}-design`;
    const check = `${p.id}-check`;
    const ready: DemoStep = { do: "post", id: p.id, ready: true };
    const checking = J(check, "content.check", "running", {
      ...base,
      message: "Kontroller çalışıyor",
    });
    if (!opts.started)
      add(
        J(design, "content.generate", "running", {
          ...base,
          progress: 0.3,
          message: "Tasarım hazırlanıyor",
        }),
      );
    if (opts.slow)
      add(
        J(design, "content.generate", "running", {
          ...base,
          progress: 0.8,
          message: "Metinler yerleştiriliyor",
        }),
      );
    if (card) {
      const picture = { ...base, picture: "post", aspect: "4:5" } as const;
      batch(
        J(design, "content.generate", "succeeded", base),
        ready,
        J(`${p.id}-image`, "image.generate", "running", {
          ...picture,
          progress: 0.4,
          message: "Ürün sahneye yerleştiriliyor",
        }),
      );
      batch(
        J(`${p.id}-image`, "image.generate", "succeeded", { ...picture, approvalId: card.id }),
        { do: "picture", approvalId: card.id, text: opts.text ?? ARRIVED },
        J(`${p.id}-place`, "canvas.apply", "running", {
          ...base,
          message: "Görsel yerleştiriliyor",
        }),
      );
      batch(J(`${p.id}-place`, "canvas.apply", "succeeded", base), checking);
    } else {
      batch(J(design, "content.generate", "succeeded", base), ready, checking);
    }
    add(J(check, "content.check", "succeeded", base));
  };

  // --- 0 · the connection ------------------------------------------------------------------------
  add(
    { do: "connection", state: "connecting" },
    { do: "connection", state: "live" },
    { do: "presence", online: true },
  );

  // --- 1 · pictures on their own: questions, a paid permission, three frames ----------------------
  add({
    do: "user",
    text: "Merhaba! Yeni dönem için 3 görsel üretir misin? Story'de kullanacağım.",
  });
  begin(6);
  tool(
    "get_planning_context",
    "Özel günler ve geçmiş okunuyor…",
    "Özel günler ve geçmiş okundu",
    "2 özel gün, 33 geçmiş kayıt",
  );
  say("Üretmeden önce birkaç şeyi netleştireyim.");
  question({
    questionId: "q-ton",
    prompt: "Görsellerde hangi hava olsun?",
    allowText: true,
    options: [
      option("sade", "Sade", "Az öğe, bol boşluk"),
      option(
        "sicak",
        "Sıcak",
        "Doğal ışık, yakın plan",
        true,
        "Gün batımı ışığı, yumuşak gölgeler;\nmetin için üstte sakin alan.",
      ),
      option("canli", "Canlı", "Güçlü renkler, hareket"),
    ],
  });
  add({ do: "pick", options: ["sicak"] }, { do: "send" });
  say("Sıcak bir hava seçildi. Birkaç ayrıntı daha:", 4);
  question({
    questionId: "q-platform",
    header: "Platform",
    prompt: "Hangi hesaplarda paylaşılacak?",
    mode: "multiple",
    options: [
      option("ig", "Instagram", "Story ve gönderi", true),
      option("fb", "Facebook", "Aynı içerik"),
      option("li", "LinkedIn", "Kurumsal haberler"),
    ],
  });
  question({
    questionId: "q-bicim",
    header: "Biçim",
    prompt: "Görseller hangi biçimde olsun?",
    allowText: true,
    options: [option("dikey", "Dikey (9:16)", null, true), option("kare", "Kare (1:1)")],
  });
  question({
    questionId: "q-not",
    header: "Not",
    prompt: "Eklemek istediğin bir not var mı?",
    mode: "text",
    allowText: true,
  });
  question({
    questionId: "q-logo",
    header: "Logo",
    prompt: "Görsellerde logo yer alsın mı?",
    options: [option("evet", "Evet", null, true), option("hayir", "Hayır")],
  });
  add(
    { do: "pick", options: ["ig", "fb"] },
    { do: "next" },
    { do: "other", text: "Dikey, üstte başlık için boşluk kalsın" },
    { do: "next" },
    { do: "type", text: "Ürün olmasın, yalnızca sahne" },
    { do: "next" },
    { do: "skip" },
  );
  tool("ask_user", "Cevap bekleniyor…", "Cevap alındı", "Sıcak · Instagram, Facebook", true);
  consentCard(
    "consent-pictures",
    "generate_ai_image",
    "3 AI görsel üreteyim mi? (ücretli)",
    "3 görsel, dikey (9:16), ürünsüz sahne. Kontrol hata bulursa kendiliğinden yeniden denenir.",
  );
  add({ do: "consent", allow: true });
  tool(
    "generate_ai_image",
    "Görseller kuyruğa alınıyor…",
    "Görseller kuyruğa alındı",
    "3 görsel",
    true,
  );
  const own = (i: number) => `demo-job-own-${i + 1}`;
  const ownJob = { picture: "own", aspect: ratioOf(pic(0)) } as const;
  add(
    J(own(0), "image.generate", "queued", ownJob),
    J(own(1), "image.generate", "queued", ownJob),
    J(own(2), "image.generate", "queued", ownJob),
  );
  const waiting = { type: "tool_step", id: "wait-pictures", name: "wait_jobs" } as const;
  const waitKey = part("wait", {
    ...waiting,
    label: "Üretim bekleniyor…",
    state: "running",
    summary: null,
  } as MessagePart);
  const arrived = (i: number): DemoStep[] => [
    J(own(i), "image.generate", "succeeded", { ...ownJob, approvalId: ownCards[i]?.id ?? "" }),
    {
      do: "picture",
      approvalId: ownCards[i]?.id ?? "",
      text: `Görsel geldi (${i + 1}/3); kontrol: temiz.`,
    },
  ];
  add(
    J(own(0), "image.generate", "running", {
      ...ownJob,
      progress: 0.5,
      message: "Görsel üretiliyor",
    }),
    J(own(1), "image.generate", "running", { ...ownJob, progress: 0.2 }),
  );
  batch(...arrived(0));
  batch(...arrived(1), J(own(2), "image.generate", "running", { ...ownJob, progress: 0.3 }));
  batch(...arrived(2));
  add({
    do: "set",
    key: waitKey,
    part: {
      ...waiting,
      label: "Üretim bitti",
      state: "done",
      summary: "3/3 tamamlandı",
    } as MessagePart,
  });
  say(
    "Üç görsel hazır: @gorsel-1, @gorsel-2 ve @gorsel-3. Beğendiklerini **Sakla** ile Medya'ya al, istemediğini **Sil**; adlarını yazarak yeni isteklerde kullanabilirsin.",
    7,
  );
  end();
  add(
    { do: "keep", approvalId: ownCards[1]?.id ?? "", keep: true },
    { do: "keep", approvalId: ownCards[2]?.id ?? "", keep: false },
  );

  // --- 2 · a post: a picture attached, two tags, the stages of its making -------------------------
  add({
    do: "user",
    text: `@gorsel-2 görselini ve @${product.slug} ürününü kullanarak bir post hazırla.`,
    attach: [pic(4).id],
  });
  begin(5);
  tool("view_alias", "Görsele bakılıyor…", "Görsele bakıldı", "@gorsel-2");
  tool("list_products", "Ürünler okunuyor…", "Ürünler listelendi", product.label, true);
  consentCard(
    "consent-post",
    "generate_post",
    "Post için AI görsel de üreteyim mi? (ücretli)",
    `Tasarım hazır olunca ürün görseli üretilir: 1 görsel, ${product.label}. En iyi görsel yuvaya yerleştirilir.`,
  );
  add({ do: "consent", allow: true });
  tool("generate_post", "Post kuyruğa alınıyor…", "Post üretimi kuyruğa alındı", made.title, true);
  add(J(`${made.id}-design`, "content.generate", "queued", { contentId: made.id }));
  part("ref", { type: "content_ref", contentId: made.id, version: null, note: "Üretiliyor" });
  makePost(made, postCard, { slow: true });
  tool("wait_jobs", "Üretim bekleniyor…", "Üretim bitti", "4/4 tamamlandı", true);
  tool("view_post", "Posta bakılıyor…", "Posta bakıldı", `${made.title} · s1`);
  say(
    `Post hazır: @${made.slug} taslak olarak duruyor. Ürün görseli referans fotoğraflarla birebir çıktı ve tasarıma yerleşti; açıp bakabilir, beğenmediğin yeri söyleyebilirsin.`,
    7,
  );
  end();
  add({ do: "approve", id: postCard.id });

  // --- 3 · three variants side by side; one fails and is tried again ------------------------------
  add({ do: "user", text: "Bunun story hâlini de istiyorum, 3 farklı tasarım olsun." });
  begin(3);
  tool(
    "generate_post",
    "Story üretimi kuyruğa alınıyor…",
    "Story üretimi kuyruğa alındı",
    "3 varyant · 3 iş",
    true,
  );
  for (const s of stories)
    add(J(`${s.id}-design`, "content.generate", "queued", { contentId: s.id }));
  for (const s of stories)
    part("ref", { type: "content_ref", contentId: s.id, version: null, note: "Üretiliyor" });
  const [s1, s2, s3] = stories as [DemoPost, DemoPost, DemoPost];
  add(
    J(`${s1.id}-design`, "content.generate", "running", { contentId: s1.id, progress: 0.4 }),
    J(`${s2.id}-design`, "content.generate", "running", { contentId: s2.id, progress: 0.2 }),
  );
  makePost(s1, null, { started: true });
  batch(
    J(`${s2.id}-design`, "content.generate", "failed", {
      contentId: s2.id,
      error: "Tasarım motoru yanıt vermedi.",
    }),
    J(`${s3.id}-design`, "content.generate", "running", { contentId: s3.id, progress: 0.5 }),
  );
  makePost(s3, null, { started: true });
  tool("wait_jobs", "Üretim bekleniyor…", "Üretim bitti", "2/3 tamamlandı", true);
  say(
    "İki story hazır; biri üretilemedi (tasarım motoru yanıt vermedi). Karesindeki **Yeniden dene** ile onu tekrar kuyruğa alabilirsin.",
    6,
  );
  end();
  add({ do: "retryJob", id: `${s2.id}-design` });
  makePost(s2, null, { design: `${s2.id}-design-retry` });

  // --- 4 · a plan: its card, then its board -------------------------------------------------------
  add({ do: "user", text: "Aralık ayının planını çıkar; haftada bir paylaşım yapacağım." });
  begin(4);
  const todo = (id: string, label: string, state: string, over: object = {}) =>
    ({
      type: "progress",
      stepId: id,
      label,
      state,
      detail: null,
      current: null,
      total: null,
      ...over,
    }) as MessagePart;
  const p1 = part("todo", todo("p1", "Marka profilini ve geçen ayın postlarını oku", "done"));
  const p2 = part("todo", todo("p2", "Özel günleri kontrol et", "running"));
  const p3 = part("todo", todo("p3", "Post fikirlerini yaz", "pending"));
  void p1;
  add(
    {
      do: "set",
      key: p2,
      part: todo("p2", "Özel günleri kontrol et", "done", { detail: "Yılbaşı" }),
    },
    {
      do: "set",
      key: p3,
      part: todo("p3", "Post fikirlerini yaz", "running", { current: 2, total: 4 }),
    },
    {
      do: "set",
      key: p3,
      part: todo("p3", "Post fikirlerini yaz", "done", { current: 4, total: 4 }),
    },
    { do: "plan", id: plan.id },
  );
  part("plan", { type: "plan_proposal", planId: plan.id });
  say(
    "Planı hazırladım: **4 kalem**. Biri geçmişteki bir posta benziyor (işaretli), yılbaşı hikâyesi elle hazırlanacak. Onaylarsan üretime alıyorum.",
  );
  end();
  add({ do: "acceptPlan", generate: true });
  const planJob = (i: number) => `demo-job-demo-item-${i + 1}`;
  planned.forEach((p, i) => {
    makePost(p, i === 0 ? planCard : i === 1 ? variantCard : null, {
      design: planJob(i),
      ...(i === 1
        ? { text: "İki seçenek geldi; kontrol: 1. seçenekte yazı okunmuyor. Birini seçip onayla." }
        : {}),
    });
  });
  add({ do: "approve", id: variantCard.id, pick: 2 }, { do: "approve", id: planCard.id });

  // --- 5 · a question about a post (its card comes with the answer), sent while a reply runs ------
  add({ do: "user", text: `@${old.slug} bu neydi? Kısa yaz.` });
  begin(2);
  tool("view_post", "Posta bakılıyor…", "Posta bakıldı", `${old.title} · s1`, true);
  part("ref", { type: "content_ref", contentId: old.id, version: 1, note: null });
  say(
    `Bu, **${old.title}** postu: ${TYPE_NAME[old.type]} biçiminde, şu an taslak. Geçen ay hazırlanmıştı; plandaki ikinci kalem buna benzediği için işaretli.`,
    6,
  );
  // Written while the reply runs: it waits in line, then goes on its own.
  add({
    do: "user",
    text: `İlk postu 15 Aralık 10:00'a zamanla, ${product.label} fotoğrafını da iyileştir.`,
  });
  end();

  // --- 6 · permissions: allowed, denied, expired; a product photo's card ----------------------------
  begin(3);
  const c1k = consentCard(
    "consent-schedule",
    "schedule_content",
    "Postu zamanla",
    `${made.title} · Instagram · 15 Aralık 10:00`,
  );
  void c1k;
  add({ do: "consent", allow: true });
  tool("schedule_content", "Zamanlanıyor…", "Zamanlandı", "15 Aralık 10:00 · Instagram");
  add(
    J("demo-job-upgrade", "image.generate", "running", {
      picture: "upgrade",
      aspect: "1:1",
      progress: 0.5,
      message: "Ürün fotoğrafı iyileştiriliyor",
    }),
    J("demo-job-upgrade", "image.generate", "succeeded", {
      picture: "upgrade",
      aspect: "1:1",
      approvalId: upgradeCard.id,
    }),
  );
  part("upgrade", { type: "approval_request", approvalId: upgradeCard.id });
  add({ do: "approve", id: upgradeCard.id });
  consentCard(
    "consent-tool",
    "install_tool",
    "ffmpeg kurulsun mu?",
    "Reels için gerekli.\nKaynak: evermeet.cx (resmi derleme) · ~29 MB",
  );
  add({ do: "consent", allow: false });
  part("expired", {
    type: "consent",
    consentId: "consent-expired",
    tool: "publish_now",
    title: "Şimdi yayınla",
    detail: `${old.title} · LinkedIn · hemen`,
    state: "expired",
    decidedAt: CREATED,
  } as MessagePart);
  say(
    "Post 15 Aralık 10:00'a zamanlandı ve ürün fotoğrafı güncellendi. Reels için gereken araç kurulmadı; istersen sonra yine sorarım.",
    6,
  );
  end();

  // --- 7 · what goes wrong: a failed reply and "Yeniden dene", a stopped one, the connection --------
  add({ do: "user", text: "Bu postun Reels'ini de üret." });
  add({ do: "system", text: "Claude kullanım limiti doldu · bu yanıt Gemini ile sürüyor" });
  add({ do: "run", status: "running" }, { do: "reply", status: "streaming" });
  const reel = { type: "tool_step", id: "reel-1", name: "generate_reel" } as const;
  const reelKey = part("reel", {
    ...reel,
    label: "Reels oluşturuluyor…",
    state: "running",
    summary: null,
  } as MessagePart);
  add({
    do: "set",
    key: reelKey,
    part: {
      ...reel,
      label: "Reels oluşturulamadı",
      state: "error",
      summary: "Video kaynağı okunamadı",
    } as MessagePart,
  });
  part("error", {
    type: "error",
    message: "Reels oluşturulamadı: video kaynağı okunamadı. Yeniden deneyebilirsin.",
    code: "reel_failed",
    retryable: true,
  } as MessagePart);
  add({ do: "reply", status: "failed" }, { do: "run", status: "failed" }, { do: "retry" });
  add({ do: "run", status: "running" }, { do: "reply", status: "streaming" });
  say(
    "Reels'i yeniden hazırlıyorum. Önce görüntüleri sıralıyorum, sonra müziği ve altyazıyı ekleyeceğim. Bu biraz sürebilir…",
    8,
  );
  add({ do: "stop" });
  add({ do: "user", text: "Dur, Reels'i yarın yaparız." });
  add(
    { do: "connection", state: "waiting" },
    { do: "connection", state: "polling" },
    { do: "connection", state: "live" },
    { do: "presence", online: false },
    { do: "presence", online: true },
    { do: "run", status: "running" },
    { do: "reply", status: "streaming" },
  );
  say("Tamam, Reels'i yarına bıraktım. Görseller, post, story'ler ve plan hazır.", 4);
  end();
  add({ do: "system", text: "Test senaryosu bitti · sohbetin bütün bileşenleri gösterildi" });

  return {
    version: 2,
    stepMs: 2000,
    conversation: { id: CONVERSATION, brandId, title: "Test senaryosu" },
    createdAt: CREATED,
    real: cast.real,
    images: [...images.values()],
    products: [product],
    posts,
    plans: [plan],
    planPosts,
    approvals,
    steps,
  };
}
