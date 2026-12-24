"use client";

import { readStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { useCallback, useEffect, useState } from "react";

export function useTheme() {
  const [dark, setDark] = useState(true);
  const toggle = useCallback(() => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    writeStoredValue(localStorage, "theme", next ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const saved = readStoredValue(localStorage, "theme");
      const next = saved !== "light";
      document.documentElement.classList.toggle("dark", next);
      setDark(next);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  return { dark, toggle };
}
