// A plan item's template (N9): "Şablonsuz" (designed anew) or one of the brand's templates of
// the item's type; the post is then made from it (its layout, fields filled from the brief).

import type { ContentType } from "@studio/contract";
import { Select } from "../../components/ui/select.tsx";
import { useTemplateList } from "./templates-data.ts";

export function TemplateSelect({
  brandId,
  contentType,
  value,
  onChange,
  className,
}: {
  brandId: string;
  contentType: ContentType;
  value: string | null;
  onChange(templateId: string | null): void;
  className?: string;
}) {
  const templates = useTemplateList(brandId);
  const fitting = (templates.data ?? []).filter((t) => t.contentType === contentType);
  if (fitting.length === 0 && !value) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-footnote text-fg-2">Şablon</span>
      <Select
        label="Şablon"
        value={value ?? ""}
        onChange={(id) => onChange(id || null)}
        className={className}
        options={[
          { value: "", label: "Şablonsuz (yeni tasarım)" },
          ...fitting.map((t) => ({ value: t.id, label: t.name })),
          ...(value && !fitting.some((t) => t.id === value)
            ? [{ value, label: "Bu türde olmayan şablon" }]
            : []),
        ]}
      />
    </div>
  );
}
