// A value that follows `value` once it has stayed the same for `ms` (search fields that ask the
// server while the owner types). An emptied value follows at once.
import { useEffect, useState } from "react";

export const SEARCH_DEBOUNCE_MS = 250;

export function useDebounced<T>(value: T, ms = SEARCH_DEBOUNCE_MS): T {
  const [settled, setSettled] = useState(value);
  const empty = typeof value === "string" && value.trim() === "";
  useEffect(() => {
    if (empty) {
      setSettled(value);
      return;
    }
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms, empty]);
  return empty ? value : settled;
}
