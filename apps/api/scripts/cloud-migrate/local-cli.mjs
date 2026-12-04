#!/usr/bin/env node
// Cloud → Mac data migration (D1 + R2), the reverse of migrate:cloud. Entry point:
//   pnpm --filter @studio/api migrate:local -- <plan|export|apply|verify> [seçenekler]
// See apps/api/README.md → "Veriyi Mac'e geri alma". The cloud is only read; the Mac's live
// folder is written only with `apply --apply --target live` (after a backup).
import { pathToFileURL } from "node:url";
import {
  defaultLocalOptions,
  localApplyCommand,
  localExportCommand,
  localPlanCommand,
  localVerifyCommand,
} from "./local-commands.mjs";
import { MigrationError, parseCommandLine } from "./util.mjs";

const HELP = `Studio buluttan Mac'e geri alma aracı (D1 + R2). Bulut yalnızca okunur.

Kullanım: pnpm --filter @studio/api migrate:local -- <komut> [seçenekler]

Komutlar:
  plan     Özet: tablo başına alınacak satır, alınmayanlar, medya toplamı, kasa denetimi.
  export   Bulut kopyası (D1, tablo tablo sayfalı) + medya dosyaları --out klasörüne. Mac'e dokunmaz.
  apply    Hedefe yazar. Varsayılan KURU; --apply ile çalışır. Varsayılan hedef prova klasörü.
  verify   Hedef ↔ bulut: tablo satır sayıları ve satır özetleri, medya sayısı/boyutu, kasa denetimi.

Seçenekler:
  --out <klasör>             Çalışma klasörü (varsayılan ~/Studio-yerele-alma)
  --target scratch|live      scratch: prova klasörü (varsayılan); live: Mac'in canlı klasörü
  --target-dir <klasör>      Prova klasörü (varsayılan <out>/prova)
  --source <klasör>          Studio klasörü (varsayılan ~/Library/Application Support/Studio):
                             canlı hedef, medya önbelleği ve kasa anahtarı buradan
  --apply                    apply'ı gerçekten çalıştır (live için önce otomatik yedek alınır)
  --limit <n>                Medyadan yalnızca n nesnelik örneklem (prova için)
  --only d1|r2               Yalnızca D1 ya da R2
  --skip-thumbnails          Küçük resimleri (thumbs/) alma (S3 listelemesinde)
  --r2-mode auto|wrangler|s3 Medya yöntemi (auto: R2_* ortam değişkenleri varsa S3, yoksa wrangler)
  --concurrency <n>          Buluttan aynı anda indirme (varsayılan 4)
  --no-media-cache           Mac'in medya önbelleğini kaynak olarak kullanma
  --vault-keychain           Kasa anahtarını Anahtar Zinciri'nden aç (macOS izin sorabilir)
  --config <dosya>           Bulut wrangler yapılandırması (varsayılan wrangler.cloud.jsonc)
  --local-config <dosya>     Mac wrangler yapılandırması (varsayılan wrangler.jsonc)
  --database <ad>            Bulut D1 adı · --bucket <ad>  Bulut R2 kovası
`;

const FLAGS = {
  "--apply": "apply",
  "--skip-thumbnails": "skipThumbnails",
  "--no-media-cache": "noMediaCache",
  "--vault-keychain": "vaultKeychain",
};

const VALUES = {
  "--out": ["out", "path"],
  "--target": ["target", ["scratch", "live"]],
  "--target-dir": ["targetDir", "path"],
  "--source": ["source", "path"],
  "--limit": ["limit", "int"],
  "--only": ["only", ["d1", "r2"]],
  "--r2-mode": ["r2Mode", ["auto", "wrangler", "s3"]],
  "--concurrency": ["concurrency", "int"],
  "--config": ["config", "path"],
  "--local-config": ["localConfig", "path"],
  "--database": ["database", "text"],
  "--bucket": ["bucket", "text"],
};

export function parseLocalArgs(argv) {
  const parsed = parseCommandLine(argv, {
    flags: FLAGS,
    values: VALUES,
    defaults: defaultLocalOptions(),
  });
  if (parsed.options.target === "live" && parsed.options.targetDir) {
    throw new MigrationError("--target live ile --target-dir birlikte kullanılamaz.");
  }
  return parsed;
}

const COMMANDS = {
  plan: localPlanCommand,
  export: localExportCommand,
  apply: localApplyCommand,
  verify: localVerifyCommand,
};

export async function main(argv, ctx = { log: (line) => console.log(line) }) {
  const { command, options } = parseLocalArgs(argv);
  if (command === "help") {
    ctx.log(HELP);
    return 0;
  }
  const run = COMMANDS[command];
  if (!run)
    throw new MigrationError(`Bilinmeyen komut: ${command} (plan | export | apply | verify)`);
  const result = await run(options, ctx);
  return result && result.ok === false ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      if (error instanceof MigrationError) console.error(`\nDURDU: ${error.message}`);
      else console.error(error);
      process.exit(1);
    },
  );
}
