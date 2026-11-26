#!/usr/bin/env node
// Studio → Cloudflare data migration (D1 + R2). Entry point:
//   pnpm --filter @studio/api migrate:cloud -- <plan|export|apply|verify|reset> [seçenekler]
// See apps/api/README.md → "Buluta veri taşıma". The source is only read; the target is touched
// only with --apply.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyCommand,
  defaultOptions,
  exportCommand,
  planCommand,
  resetCommand,
  verifyCommand,
} from "./commands.mjs";
import { MigrationError } from "./util.mjs";

const HELP = `Studio bulut taşıma aracı (D1 + R2). Kaynak yalnızca okunur.

Kullanım: pnpm --filter @studio/api migrate:cloud -- <komut> [seçenekler]

Komutlar:
  plan     Özet: tablo başına satır, boyut, taşınmayanlar, uyarılar. Hiçbir şey yazmaz.
  export   Anlık görüntü + SQL dosyaları + R2 yükleme listesi (--out klasörüne). Hedefe dokunmaz.
  apply    Hedefe yazar. Varsayılan KURU: yalnızca komutları gösterir; --apply ile çalıştırır.
  verify   Kaynak ↔ hedef karşılaştırması (fark tablosu). Hedefi okumak için --apply.
  reset    Taşınanı hedeften siler. Yalnızca --apply --yes-delete-remote-data ile.

Seçenekler:
  --source <klasör>          Studio veri klasörü (varsayılan ~/Library/Application Support/Studio)
  --out <klasör>             Çıktı klasörü (varsayılan ~/Studio-bulut-tasima)
  --config <dosya>           wrangler yapılandırması (varsayılan apps/api/wrangler.cloud.jsonc)
  --database <ad>            D1 adı (varsayılan yapılandırmadan)
  --bucket <ad>              R2 kovası (varsayılan yapılandırmadan)
  --apply                    Hedefe dokunan komutları gerçekten çalıştır
  --rehearse <klasör>        Uzak yerine yerel Miniflare hedefi (prova; --local --persist-to)
  --only d1|r2               Yalnızca D1 ya da R2
  --statement-bytes <n>      Bir SQL ifadesinin en fazla boyutu (varsayılan 90000)
  --chunk-bytes <n>          Bir SQL dosyasının en fazla boyutu (varsayılan 2000000)
  --include-users            Yerel hesapları (users, user_brands, user_invites) da taşı
  --skip-thumbnails          Küçük resimleri (thumbs/) taşıma; bulutta yeniden üretilir
  --allow-active-work        Kuyrukta / çalışan iş varken de export et (bunlar taşınmaz)
  --fix-orphans              Zorunlu bağlantısı kaynakta olmayan (yetim) satırları bırak
  --allow-nonempty-target    Hedefte veri varken de apply et
  --r2-mode auto|wrangler|s3 R2 yöntemi (auto: R2_* ortam değişkenleri varsa S3)
  --concurrency <n>          Aynı anda R2 işlemi (varsayılan 4)
  --yes-delete-remote-data   reset için açık onay
  --d1-file <dosya>          D1 dosyasını elle seç (birden çok varsa)
  --r2-index-file <dosya>    R2 dizin dosyasını elle seç
`;

const FLAGS = {
  "--apply": "apply",
  "--include-users": "includeUsers",
  "--skip-thumbnails": "skipThumbnails",
  "--allow-active-work": "allowActiveWork",
  "--fix-orphans": "fixOrphans",
  "--allow-nonempty-target": "allowNonemptyTarget",
  "--yes-delete-remote-data": "yesDeleteRemoteData",
};

const VALUES = {
  "--source": ["source", "path"],
  "--out": ["out", "path"],
  "--config": ["config", "path"],
  "--database": ["database", "text"],
  "--bucket": ["bucket", "text"],
  "--rehearse": ["rehearseDir", "path"],
  "--only": ["only", ["d1", "r2"]],
  "--statement-bytes": ["statementBytes", "int"],
  "--chunk-bytes": ["chunkBytes", "int"],
  "--r2-mode": ["r2Mode", ["auto", "wrangler", "s3"]],
  "--concurrency": ["concurrency", "int"],
  "--d1-file": ["d1File", "path"],
  "--r2-index-file": ["r2IndexFile", "path"],
};

export function parseArgs(argv) {
  const args = argv.filter((a) => a !== "--");
  const options = defaultOptions();
  let command = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const [name, inline] =
      arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s) : [arg, undefined];
    if (name === "-h" || name === "--help") return { command: "help", options };
    if (FLAGS[name]) {
      options[FLAGS[name]] = true;
    } else if (VALUES[name]) {
      const [key, kind] = VALUES[name];
      const value = inline ?? args[++i];
      if (value === undefined) throw new MigrationError(`${name} bir değer ister.`);
      if (kind === "path") options[key] = resolve(value);
      else if (kind === "int") {
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0)
          throw new MigrationError(`${name}: pozitif tam sayı olmalı.`);
        options[key] = n;
      } else if (Array.isArray(kind)) {
        if (!kind.includes(value)) throw new MigrationError(`${name}: ${kind.join(" | ")} olmalı.`);
        options[key] = value;
      } else options[key] = value;
    } else if (!name.startsWith("-") && !command) {
      command = name;
    } else {
      throw new MigrationError(`Bilinmeyen seçenek: ${arg} (yardım: --help)`);
    }
  }
  return { command: command ?? "help", options };
}

const COMMANDS = {
  plan: planCommand,
  export: exportCommand,
  apply: applyCommand,
  verify: verifyCommand,
  reset: resetCommand,
};

export async function main(argv, ctx = { log: (line) => console.log(line) }) {
  const { command, options } = parseArgs(argv);
  if (command === "help") {
    ctx.log(HELP);
    return 0;
  }
  const run = COMMANDS[command];
  if (!run)
    throw new MigrationError(
      `Bilinmeyen komut: ${command} (plan | export | apply | verify | reset)`,
    );
  const result = await run(options, ctx);
  return result && result.ok === false ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      if (error instanceof MigrationError) {
        console.error(`\nDURDU: ${error.message}`);
      } else {
        console.error(error);
      }
      process.exit(1);
    },
  );
}
