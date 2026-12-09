// Kimlik → "Değişkenler": the profile's design values as Wecra's Local variables window shows
// its own (panels/variables/LocalVariables.tsx): groups with their counts on the left ("Tümü",
// then the group tree), and a table on the right — a name column with the type's glyph, a value
// column edited in place (a swatch and its code, a text, a number), group header rows written as
// breadcrumbs ("Renkler / Vurgu"), 40 px rows parted by hairlines. One mode, so one value column.
import { useEffect, useState } from "react";
import { cn } from "../../components/ui/controls.tsx";
import { colorGroups, normalizedHex, type TokenRow } from "./brand-model.ts";

interface VariableGroup {
  /** "Renkler/Vurgu": the path, also the key. */
  path: string;
  parent: string | null;
  leaf: string;
  rows: TokenRow[];
}

/** The rows as the table's groups, in order: colours by what they are for, then the rest. */
export function variableGroups(rows: readonly TokenRow[]): VariableGroup[] {
  const groups: VariableGroup[] = [];
  const colors = rows.filter((r) => r.kind === "color");
  for (const group of colorGroups(colors)) {
    groups.push({
      path: `Renkler/${group.title}`,
      parent: "Renkler",
      leaf: group.title,
      rows: group.rows,
    });
  }
  for (const title of ["Yazı tipleri", "Boşluk", "Köşeler"] as const) {
    const own = rows.filter((r) => r.kind !== "color" && r.group === title);
    if (own.length > 0) groups.push({ path: title, parent: null, leaf: title, rows: own });
  }
  return groups;
}

/** The type's glyph before a variable's name: a colour drop, "T" for text, "#" for a number. */
function Glyph({ kind }: { kind: TokenRow["kind"] }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center text-footnote font-semibold text-fg-3"
    >
      {kind === "color" ? (
        <span className="size-2.5 rounded-full shadow-[inset_0_0_0_1.5px_currentColor]" />
      ) : kind === "text" ? (
        "T"
      ) : (
        "#"
      )}
    </span>
  );
}

const CELL = "flex h-10 min-w-0 items-center border-b border-hairline";
const VALUE_INPUT =
  "selectable h-7 min-w-0 rounded-[6px] bg-transparent px-2 text-body text-fg outline-none placeholder:text-fg-3 hover:bg-field focus:bg-field focus:shadow-[inset_0_0_0_1px_var(--accent-default)] disabled:hover:bg-transparent";

function ValueCell({
  row,
  editable,
  onSet,
}: {
  row: TokenRow;
  editable: boolean;
  onSet(row: TokenRow, value: string): string | null;
}) {
  const [text, setText] = useState(row.value);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    setText(row.value);
    setProblem(null);
  }, [row.value]);
  const commit = () => {
    if (text === row.value) return;
    setProblem(onSet(row, text));
  };
  if (row.kind === "color") {
    const hex = normalizedHex(row.value);
    return (
      <div className={cn(CELL, "gap-1.5 px-3")} title={row.note ?? undefined}>
        {editable ? (
          <label
            className="relative size-4 shrink-0 overflow-hidden rounded-[4px] shadow-[inset_0_0_0_1px_var(--border-default)]"
            style={{ background: hex ?? "transparent" }}
            title="Renk seç"
          >
            <input
              type="color"
              aria-label={`${row.label} rengini seç`}
              value={hex?.toLowerCase() ?? "#000000"}
              onChange={(e) => onSet(row, e.target.value)}
              className="absolute inset-0 cursor-default opacity-0"
            />
          </label>
        ) : (
          <span
            className="size-4 shrink-0 rounded-[4px] shadow-[inset_0_0_0_1px_var(--border-default)]"
            style={{ background: hex ?? "transparent" }}
          />
        )}
        <input
          aria-label={`${row.label} renk kodu`}
          className={cn(VALUE_INPUT, "w-[110px] font-mono", !normalizedHex(text) && "text-danger")}
          value={text.replace(/^#/, "")}
          disabled={!editable}
          spellCheck={false}
          onChange={(e) => {
            setText(e.target.value);
            if (normalizedHex(e.target.value)) onSet(row, e.target.value);
          }}
          onBlur={() => setText(row.value)}
        />
        {row.note && <span className="min-w-0 truncate text-footnote text-fg-3">{row.note}</span>}
      </div>
    );
  }
  return (
    <div className={cn(CELL, "gap-1.5 px-3")} title={problem ?? undefined}>
      <input
        aria-label={row.label}
        className={cn(
          VALUE_INPUT,
          row.kind === "number" ? "w-[110px] tabular-nums" : "flex-1",
          problem && "text-danger",
        )}
        value={text}
        disabled={!editable}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
      {row.note && <span className="shrink-0 text-footnote text-fg-3">{row.note}</span>}
    </div>
  );
}

/** A variable's name, typed in place (kebab-case is the caller's rule: it gets what was typed). */
function NameInput({
  row,
  onRename,
}: {
  row: TokenRow;
  onRename(row: TokenRow, name: string): void;
}) {
  const [text, setText] = useState(row.label);
  useEffect(() => setText(row.label), [row.label]);
  return (
    <input
      aria-label="Değişken adı"
      className={cn(VALUE_INPUT, "flex-1")}
      value={text}
      spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        onRename(row, e.target.value);
      }}
    />
  );
}

export function VariablesTable({
  rows,
  editable,
  onSet,
  onRename,
  onRemove,
  onCreate,
}: {
  rows: TokenRow[];
  editable: boolean;
  onSet(row: TokenRow, value: string): string | null;
  /** Given: names are edited in place. */
  onRename?: (row: TokenRow, name: string) => void;
  /** Given: a row shows "×" on hover. */
  onRemove?: (row: TokenRow) => void;
  /** Given: "+ Değişken oluştur" under the table. */
  onCreate?: () => void;
}) {
  const groups = variableGroups(rows);
  /** null: "Tümü"; a parent ("Renkler") shows its groups; else one group's path. */
  const [shown, setShown] = useState<string | null>(null);
  const parents = [...new Set(groups.flatMap((g) => (g.parent ? [g.parent] : [])))];
  const visible =
    shown === null ? groups : groups.filter((g) => g.path === shown || g.parent === shown);
  const count = (list: VariableGroup[]) => list.reduce((n, g) => n + g.rows.length, 0);

  const side = (key: string | null, label: string, n: number, indent = false) => (
    <button
      key={key ?? "all"}
      type="button"
      aria-pressed={shown === key}
      onClick={() => setShown(key)}
      className={cn(
        "flex h-7 w-full items-center gap-2 rounded-[6px] pr-2 text-left text-body text-fg hover:bg-control",
        indent ? "pl-5" : "pl-2",
        shown === key && "bg-[var(--fill-selected)] font-semibold hover:bg-[var(--fill-selected)]",
      )}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="text-footnote font-normal text-fg-3 tabular-nums">{n}</span>
    </button>
  );

  return (
    <div className="grid grid-cols-[200px_minmax(0,1fr)] overflow-hidden rounded-[12px] shadow-[inset_0_0_0_1px_var(--border-hairline)]">
      <nav aria-label="Gruplar" className="flex flex-col gap-0.5 border-r border-hairline p-2">
        <span className="flex h-8 items-center px-2 text-footnote font-semibold text-fg-2">
          Gruplar
        </span>
        {side(null, "Tümü", count(groups))}
        {parents.map((parent) => [
          side(parent, parent, count(groups.filter((g) => g.parent === parent))),
          ...groups
            .filter((g) => g.parent === parent)
            .map((g) => side(g.path, g.leaf, g.rows.length, true)),
        ])}
        {groups.filter((g) => !g.parent).map((g) => side(g.path, g.leaf, g.rows.length))}
      </nav>
      <div className="grid min-w-0 grid-cols-[minmax(160px,280px)_minmax(0,1fr)]">
        <div className="flex h-8 items-center border-r border-b border-hairline px-4 text-footnote font-semibold text-fg">
          Ad
        </div>
        <div className="flex h-8 items-center border-b border-hairline px-4 text-footnote font-semibold text-fg">
          Değer
        </div>
        {visible.map((group) => (
          <div key={group.path} className="contents">
            <div className="col-span-2 flex h-10 items-end border-b border-hairline px-4 pb-2 text-footnote">
              {group.parent && <span className="text-fg-2">{group.parent} /&nbsp;</span>}
              <span className="font-semibold text-fg">{group.leaf}</span>
            </div>
            {group.rows.map((row) => (
              <div key={row.path.join(".")} className="contents">
                <div className={cn(CELL, "group/var gap-2 border-r pr-2 pl-3")}>
                  <Glyph kind={row.kind} />
                  {onRename ? (
                    <NameInput row={row} onRename={onRename} />
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-body text-fg">{row.label}</span>
                  )}
                  {onRemove && (
                    <button
                      type="button"
                      aria-label={`${row.label} değişkenini sil`}
                      title="Sil"
                      onClick={() => onRemove(row)}
                      className="flex size-5 shrink-0 items-center justify-center rounded-[5px] text-fg-3 opacity-0 hover:bg-control hover:text-fg focus-visible:opacity-100 group-hover/var:opacity-100"
                    >
                      ×
                    </button>
                  )}
                </div>
                <ValueCell row={row} editable={editable} onSet={onSet} />
              </div>
            ))}
          </div>
        ))}
        {visible.length === 0 && (
          <p className="col-span-2 border-b border-hairline px-4 py-3 text-body text-fg-3">
            Değişken yok.
          </p>
        )}
        {onCreate && (
          <button
            type="button"
            onClick={onCreate}
            className="col-span-2 flex h-10 items-center gap-2 px-4 text-left text-body text-fg-2 hover:bg-field hover:text-fg"
          >
            <span aria-hidden="true">+</span> Değişken oluştur
          </button>
        )}
      </div>
    </div>
  );
}
